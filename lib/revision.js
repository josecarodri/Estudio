'use strict';
/*
 * Comprobación de una sesión recién grabada, leyendo los archivos que llegaron de verdad: cuánto duran, si hay voz,
 * si está el pitido y si falta algún rato. La página la enseña al parar («Todo bien, pueden cerrar») y en la prueba
 * de 10 segundos. Solo lee: nunca cambia una grabación.
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const MB = 1024 * 1024;
const redondo = (x) => Math.round(x * 10) / 10;
const reloj = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/** Parte de la energía de `x` (muestras) que está en 1 kHz, de 0 a 1 (Goertzel). */
function tono(x, hz, frecuencia = 1000) {
  const k = 2 * Math.cos((2 * Math.PI * frecuencia) / hz);
  let a = 0; let b = 0; let total = 0;
  for (const v of x) { const c = v + k * a - b; b = a; a = c; total += v * v; }
  return total ? Math.min(1, (2 * (a * a + b * b - k * a * b)) / (x.length * total)) : 0;
}

/**
 * Recorre un WAV de 16 bits mono en ventanas de 100 ms. Devuelve { segundos, voz (s con voz), vozDb, pitido, saturado (s),
 * mudos: [{desde, hasta}] } — `mudos` son los ratos de cero digital de 60 s o más (micro silenciado o sin señal).
 */
async function mirarWav(archivo, { mudoMinimo = 60 } = {}) {
  const fd = await fs.promises.open(archivo, 'r');
  let hz;
  try {
    const cab = Buffer.alloc(44);
    const { bytesRead } = await fd.read(cab, 0, 44, 0);
    if (bytesRead < 44) return { segundos: 0, voz: 0, vozDb: null, pitido: false, saturado: 0, mudos: [] };
    hz = cab.readUInt32LE(24) || 48000;
  } finally { await fd.close(); }
  const tam = Math.round(hz / 10);
  const niveles = [];
  const topes = [];     // ventanas al máximo: el micro satura
  const mudos = [];
  let pitido = false;
  let mudoDesde = null;
  let muestras = 0;
  let resto = Buffer.alloc(0);
  const ventana = (buf, o, n) => {
    const x = new Float64Array(n);
    let sq = 0; let pico = 0;
    for (let i = 0; i < n; i++) {
      const v = buf.readInt16LE(o + i * 2);
      x[i] = v; sq += v * v; if (v > pico) pico = v; else if (-v > pico) pico = -v;
    }
    const t = muestras / hz;
    const db = 10 * Math.log10(sq / n / (32768 * 32768) || 1e-12);
    if (t < 3 && db > -30 && tono(x, hz) > 0.5) pitido = true;
    if (pico <= 3) { if (mudoDesde === null) mudoDesde = t; } else if (mudoDesde !== null) {
      if (t - mudoDesde >= mudoMinimo) mudos.push({ desde: mudoDesde, hasta: t });
      mudoDesde = null;
    }
    niveles.push(db);
    topes.push(pico >= 30900);   // −0,5 dB, como el aviso en vivo
    muestras += n;
  };
  for await (const parte of fs.createReadStream(archivo, { start: 44, highWaterMark: MB })) {
    const buf = resto.length ? Buffer.concat([resto, parte]) : parte;
    let o = 0;
    for (; o + tam * 2 <= buf.length; o += tam * 2) ventana(buf, o, tam);
    resto = Buffer.from(buf.subarray(o));
  }
  if (resto.length >= 2) ventana(resto, 0, resto.length >> 1);
  const segundos = muestras / hz;
  if (mudoDesde !== null && segundos - mudoDesde >= mudoMinimo) mudos.push({ desde: mudoDesde, hasta: segundos });
  // La voz: lo que sale claramente del ruido de fondo, sin contar los pitidos del principio y del final.
  const centro = niveles.slice(20, -20);
  const orden = [...centro].sort((a, b) => a - b);
  const suelo = orden[Math.floor(orden.length * 0.1)] ?? -120;
  const voz = orden.filter((d) => d > Math.max(-55, suelo + 12));
  return { segundos, voz: voz.length / 10, vozDb: voz.length ? Math.round(voz[Math.floor(voz.length * 0.9)]) : null, pitido, saturado: topes.slice(20, -20).filter(Boolean).length / 10, mudos };
}

/** Lee un entero EBML (con o sin la marca de longitud). { valor, largo } o null; valor -1 = tamaño desconocido. */
function vint(buf, o, conMarca) {
  const b = buf[o];
  if (!b) return null;
  const largo = Math.clz32(b) - 23;
  if (o + largo > buf.length) return null;
  let valor = conMarca ? b : b & (0xff >> largo);
  let unos = (b & (0xff >> largo)) === (0xff >> largo);
  for (let i = 1; i < largo; i++) { valor = valor * 256 + buf[o + i]; if (buf[o + i] !== 0xff) unos = false; }
  return { valor: !conMarca && unos ? -1 : valor, largo };
}

/** Hora (s) del último fotograma o bloque de sonido de un trozo final de WebM, o null si no hay ningún Cluster entero. */
function finDeWebm(buf) {
  const marca = Buffer.from([0x1f, 0x43, 0xb6, 0x75]);
  for (let c = buf.lastIndexOf(marca); c >= 0; c = c ? buf.lastIndexOf(marca, c - 1) : -1) {
    const tam = vint(buf, c + 4, false);
    if (!tam) continue;
    let o = c + 4 + tam.largo;
    if (buf[o] === 0xbf && buf[o + 1] === 0x84) o += 6;   // suma de control (la pone ffmpeg, no el navegador)
    if (buf[o] !== 0xe7) continue;   // esos cuatro bytes estaban dentro de la imagen, no eran un Cluster
    let base = null; let ultimo = 0;
    while (o < buf.length) {
      const id = vint(buf, o, true);
      const n = id && vint(buf, o + id.largo, false);
      if (!n || n.valor < 0) break;
      const d = o + id.largo + n.largo;
      if (id.valor === 0xe7 && d + n.valor <= buf.length) base = buf.readUIntBE(d, Math.min(6, n.valor));
      let bloque = id.valor === 0xa3 ? d : null;
      if (id.valor === 0xa0 && buf[d] === 0xa1) { const m = vint(buf, d + 1, false); if (m) bloque = d + 1 + m.largo; }
      if (bloque !== null && bloque + 3 <= buf.length) {
        const pista = vint(buf, bloque, false);
        if (pista && bloque + pista.largo + 2 <= buf.length) ultimo = Math.max(ultimo, buf.readInt16BE(bloque + pista.largo));
      }
      o = d + n.valor;
    }
    if (base !== null) return (base + ultimo) / 1000;
  }
  return null;
}

/** Recorre las cajas MP4 de buf[desde, hasta): fn(tipo, inicio del contenido, fin). */
function cajas(buf, desde, hasta, fn) {
  let o = desde;
  while (o + 8 <= hasta) {
    let tam = buf.readUInt32BE(o);
    let cab = 8;
    if (tam === 1 && o + 16 <= hasta) { tam = Number(buf.readBigUInt64BE(o + 8)); cab = 16; }
    if (tam < cab) return;
    fn(buf.toString('latin1', o + 4, o + 8), o + cab, Math.min(hasta, o + tam));
    o += tam;
  }
}

/** Unidades por segundo de cada pista, de la cabecera (moov) de un MP4: { idPista: escala }. */
function escalasDeMp4(buf) {
  const escalas = {};
  cajas(buf, 0, buf.length, (t, a, b) => t === 'moov' && cajas(buf, a, b, (t2, a2, b2) => {
    if (t2 !== 'trak') return;
    let id; let escala;
    cajas(buf, a2, b2, (t3, a3, b3) => {
      if (t3 === 'tkhd') id = buf.readUInt32BE(a3 + (buf[a3] === 1 ? 20 : 12));
      if (t3 === 'mdia') cajas(buf, a3, b3, (t4, a4) => { if (t4 === 'mdhd') escala = buf.readUInt32BE(a4 + (buf[a4] === 1 ? 20 : 12)); });
    });
    if (id && escala) escalas[id] = escala;
  }));
  return escalas;
}

/** Hora (s) a la que empieza el último fragmento de un MP4 fragmentado, o null. */
function finDeMp4(buf, escalas) {
  for (let c = buf.lastIndexOf('moof', undefined, 'latin1'); c >= 4; c = buf.lastIndexOf('moof', c - 1, 'latin1')) {
    const tam = buf.readUInt32BE(c - 4);
    if (tam < 16 || c - 4 + tam > buf.length) continue;
    let fin = null;
    cajas(buf, c + 4, c - 4 + tam, (t, a, b) => {
      if (t !== 'traf') return;
      let id; let hora;
      cajas(buf, a, b, (t2, a2) => {
        if (t2 === 'tfhd') id = buf.readUInt32BE(a2 + 4);
        if (t2 === 'tfdt') hora = buf[a2] === 1 ? Number(buf.readBigUInt64BE(a2 + 4)) : buf.readUInt32BE(a2 + 4);
      });
      if (escalas[id] && hora !== undefined) fin = Math.max(fin ?? 0, hora / escalas[id]);
    });
    if (fin !== null) return fin;
  }
  return null;
}

/** Duración aproximada (s) de un vídeo del navegador, leyendo solo su final (no lleva índice), o null si no se sabe. */
async function duracionDeVideo(archivo) {
  const fd = await fs.promises.open(archivo, 'r');
  try {
    const { size } = await fd.stat();
    const leer = async (desde, n) => { const b = Buffer.alloc(n); const { bytesRead } = await fd.read(b, 0, n, desde); return b.subarray(0, bytesRead); };
    const webm = /\.webm$/i.test(archivo);
    const escalas = webm ? null : escalasDeMp4(await leer(0, Math.min(size, MB)));
    // Un Cluster puede durar 32 s: a 4K son más de 100 MB. Se empieza por poco y se amplía si hace falta.
    for (let n = 8 * MB; ; n *= 4) {
      const buf = await leer(Math.max(0, size - n), Math.min(size, n));
      const fin = webm ? finDeWebm(buf) : finDeMp4(buf, escalas);
      if (fin !== null || n >= size || n > 256 * MB) return fin;
    }
  } finally { await fd.close(); }
}

/** Los primeros segundos de imagen, con ffmpeg: 'bien', 'negra', 'quieta', 'ilegible', o null si no hay ffmpeg. */
function mirarImagen(archivo) {
  return new Promise((resolve) => {
    execFile('ffmpeg', ['-v', 'error', '-i', archivo, '-t', '8', '-an', '-vf', 'fps=2,scale=64:36,format=gray', '-f', 'rawvideo', '-'],
      { encoding: 'buffer', maxBuffer: 8 * MB, timeout: 60000, windowsHide: true }, (err, salida) => {
        if (err && err.code === 'ENOENT') { resolve(null); return; }
        const tam = 64 * 36;
        const n = salida ? Math.floor(salida.length / tam) : 0;
        if (!n) { resolve('ilegible'); return; }
        let maximo = 0; let cambio = 0;
        for (let i = 0; i < n * tam; i++) {
          if (salida[i] > maximo) maximo = salida[i];
          if (i >= tam) cambio = Math.max(cambio, Math.abs(salida[i] - salida[i - tam]));
        }
        resolve(maximo < 32 ? 'negra' : n > 3 && cambio === 0 ? 'quieta' : 'bien');
      });
  });
}

const NOMBRE = { camara: 'cámara', audio: 'audio', llamada: 'llamada' };

/** Pistas que aún van a llegar: sin cerrar y de una página que sigue conectada. */
function pendientes(s, conectados) {
  return Object.values(s.tracks || {}).filter((t) => !t.complete && conectados.has(t.participant))
    .map((t) => ({ nombre: s.participants[t.participant]?.name || '?', pista: NOMBRE[t.kind] || t.kind }));
}

/**
 * Revisa la sesión entera (`s`: session.json con `dir`). Devuelve { estado: 'bien'|'avisos'|'mal', personas: [{ nombre,
 * problemas: [{ nivel, texto }], pistas: [{ archivo, tipo, segundos, bytes, participante }] }] }.
 */
async function revisar(s) {
  // Quien se cayó y volvió consta dos veces (otra página, el mismo nombre y dispositivo): se mira junto.
  const grupos = new Map();
  for (const [pid, p] of Object.entries(s.participants || {})) {
    const clave = `${p.name}|${p.device || ''}`;
    if (!grupos.has(clave)) grupos.set(clave, { nombre: p.name, pids: [] });
    grupos.get(clave).pids.push(pid);
  }
  const personas = [];
  for (const g of grupos.values()) {
    const problemas = [];
    const mal = (texto) => problemas.push({ nivel: 'mal', texto });
    const aviso = (texto) => problemas.push({ nivel: 'aviso', texto });
    const pistas = [];
    let voz = 0; let vozDb = null; let audioLeido = 0;
    for (const t of Object.values(s.tracks || {}).filter((x) => g.pids.includes(x.participant))) {
      const archivo = path.join(s.dir, t.file);
      const que = NOMBRE[t.kind] || t.kind;
      let bytes = 0;
      try { bytes = fs.statSync(archivo).size; } catch { mal(`falta el archivo de ${que}`); continue; }
      const p = { archivo: t.file, tipo: t.kind, bytes, segundos: null, participante: t.participant, inicio: t.startedAtServer };
      pistas.push(p);
      if (bytes <= (t.format === 'wav' ? 44 : 0)) { mal(`${que}: no llegó nada`); p.segundos = 0; continue; }
      if (!t.complete) aviso(`${que}: la página se cerró antes de terminar de subir; está lo que llegó`);
      const tarde = s.participants[t.participant].tarde || s.participants[t.participant].retomada;
      try {
        if (t.format === 'wav') {
          const w = await mirarWav(archivo);
          p.segundos = w.segundos;
          audioLeido += w.segundos;
          voz += w.voz;
          if (w.vozDb !== null) vozDb = Math.max(vozDb ?? -120, w.vozDb);
          if (w.saturado >= 0.3 && w.saturado > w.segundos * 0.005) aviso('audio: el micro satura (bájale el volumen o aléjate un poco)');
          for (const m of w.mudos) aviso(`audio: ${redondo(m.hasta - m.desde)} s en silencio total desde el ${reloj(m.desde)} (¿micro silenciado?)`);
          if (!tarde && s.beepAt && !w.pitido) aviso('audio: no se oye el pitido del principio');
        } else {
          p.segundos = await duracionDeVideo(archivo);
          if (p.segundos === null) aviso(`${que}: no se pudo comprobar cuánto dura`);
          const imagen = t.kind === 'camara' ? await mirarImagen(archivo) : null;
          if (imagen === 'negra') mal('cámara: la imagen está en negro');
          if (imagen === 'ilegible') mal('cámara: el archivo no se puede abrir');
          if (imagen === 'quieta') aviso('cámara: la imagen no se mueve al principio');
        }
      } catch (err) { mal(`${que}: no se pudo leer (${err.message})`); }
    }
    for (const tipo of ['camara', 'audio']) {
      const de = pistas.filter((p) => p.tipo === tipo);
      if (!de.length) { mal(`no hay archivo de ${NOMBRE[tipo]}`); continue; }
      const tramos = de.filter((p) => p.segundos && Number.isFinite(p.inicio)).sort((a, b) => a.inicio - b.inicio);
      if (!tramos.length) continue;
      // Lo que falta al principio, entre tramos (una caída) y al final. 5 s de margen: las horas son aproximadas.
      let hasta = s.startAt;
      for (const t of tramos) {
        const hueco = (t.inicio - hasta) / 1000;
        if (hueco > 5) aviso(`${NOMBRE[tipo]}: faltan ${Math.round(hueco)} s ${hasta === s.startAt ? 'al principio' : `desde el ${reloj((hasta - s.startAt) / 1000)}`}`);
        hasta = Math.max(hasta, t.inicio + t.segundos * 1000);
      }
      const final = s.stopAt ? (s.stopAt - hasta) / 1000 : 0;
      if (final > 5) mal(`${NOMBRE[tipo]}: faltan los últimos ${Math.round(final)} s`);
    }
    if (audioLeido > 4 && voz < Math.min(1, audioLeido / 20)) mal('audio: no se oye ninguna voz');
    else if (vozDb !== null && vozDb < -32) aviso(`audio: la voz llega baja (${vozDb} dB)`);
    personas.push({ nombre: g.nombre, problemas, pistas: pistas.map(({ inicio, ...p }) => ({ ...p, segundos: p.segundos === null ? null : redondo(p.segundos) })) });
  }
  const niveles = personas.flatMap((p) => p.problemas.map((x) => x.nivel));
  return { estado: niveles.includes('mal') || !personas.length ? 'mal' : niveles.length ? 'avisos' : 'bien', personas };
}

module.exports = { revisar, pendientes, mirarWav, duracionDeVideo, mirarImagen, tono };
