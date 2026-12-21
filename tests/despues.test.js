'use strict';
/* Lo de antes y después de grabar: prueba de 10 s, revisión de los archivos, copia, preparación sola y guion. */
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'despues-'));
process.env.GRABACIONES_DIR = tmp();
process.env.LOGS_DIR = tmp();
const WebSocket = require('ws');
const { onRequest, attachSignaling, limpiarPruebas } = require('../server');
const { copiarSesion, sesionesDelEpisodio, crearDespues } = require('../lib/despues');
const REV = require('../lib/revision');
const { wavHeader } = require('../lib/core');

const HZ = 48000;
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));
/** WAV: ruido de fondo, pitido en 1 s y, de `voz[0]` a `voz[1]`, algo parecido a hablar. */
function wav(segundos, { pitido = true, voz = [3, 8], ceroDesde = Infinity, volumen = 0.2 } = {}) {
  const b = Buffer.alloc(segundos * HZ * 2);
  for (let i = 0; i < segundos * HZ; i++) {
    const t = i / HZ;
    let v = (Math.random() - 0.5) * 0.002;
    if (pitido && t >= 1 && t < 1.25) v += 0.5 * Math.sin(2 * Math.PI * 1000 * t);
    if (t >= voz[0] && t < voz[1] && Math.sin(t * 9) > -0.3) v += volumen * (Math.sin(2 * Math.PI * 170 * t) + Math.sin(2 * Math.PI * 410 * t)) / 2;
    if (t >= ceroDesde) v = 0;
    b.writeInt16LE(Math.round(v * 32000), i * 2);
  }
  return Buffer.concat([wavHeader(HZ, 1, b.length), b]);
}

async function conSala(sala, fn) {
  const server = http.createServer(onRequest);
  attachSignaling(server);
  await new Promise((r) => { server.listen(0, r); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const eventos = [];
  const ws = new WebSocket(`${base.replace('http', 'ws')}/api/rooms/${sala}/ws?peer=aaa&name=JC&device=PC`);
  ws.on('message', (m) => eventos.push(JSON.parse(m)));
  await new Promise((r) => { ws.on('open', r); });
  const post = (p, body) => fetch(`${base}/api/rooms/${sala}/${p}`, { method: 'POST', body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, json: await r.json() }));
  const get = (p) => fetch(`${base}/api/rooms/${sala}/${p}`).then(async (r) => ({ status: r.status, json: await r.json() }));
  try { await fn({ base, post, get, eventos, ws }); } finally { ws.terminate(); server.closeAllConnections(); server.close(); }
}

test('WAV: duración, pitido, voz y ratos en silencio total', async () => {
  const f = path.join(tmp(), 'a.wav');
  fs.writeFileSync(f, wav(12));
  const bien = await REV.mirarWav(f);
  assert.ok(Math.abs(bien.segundos - 12) < 0.01);
  assert.ok(bien.pitido && bien.voz > 2 && bien.vozDb > -30, JSON.stringify(bien));
  fs.writeFileSync(f, wav(12, { pitido: false, voz: [0, 0] }));
  const vacio = await REV.mirarWav(f);
  assert.ok(!vacio.pitido && vacio.voz === 0, JSON.stringify(vacio));
  fs.writeFileSync(f, wav(12, { ceroDesde: 6 }));
  assert.strictEqual(bien.saturado, 0);
  fs.writeFileSync(f, wav(12, { volumen: 1.02 }));
  assert.ok((await REV.mirarWav(f)).saturado > 1);
  fs.writeFileSync(f, wav(12, { ceroDesde: 6 }));
  const { mudos } = await REV.mirarWav(f, { mudoMinimo: 5 });
  assert.strictEqual(mudos.length, 1);
  assert.ok(Math.abs(mudos[0].desde - 6) < 0.2 && Math.abs(mudos[0].hasta - 12) < 0.01);
});

test('revisar: dice qué le falta a cada uno, y junta los tramos de una caída', async () => {
  const dir = tmp();
  const t0 = 1e12;
  fs.writeFileSync(path.join(dir, 'jc_audio.wav'), wav(30));
  fs.writeFileSync(path.join(dir, 'jc-2_audio.wav'), wav(20, { pitido: false }));
  const pista = (participant, file, s, complete = true) => ({ participant, kind: 'audio', format: 'wav', file, complete, startedAtServer: t0 + s * 1000 });
  const s = {
    dir, startAt: t0, beepAt: t0 + 1000, stopAt: t0 + 60000,
    participants: { a: { name: 'JC', device: 'PC' }, a2: { name: 'JC', device: 'PC', retomada: true }, b: { name: 'DJ', device: 'iPad' } },
    tracks: { 'a-audio': pista('a', 'jc_audio.wav', 0, false), 'a2-audio': pista('a2', 'jc-2_audio.wav', 40) },
  };
  const r = await REV.revisar(s);
  const textos = (n) => r.personas.find((p) => p.nombre === n).problemas.map((x) => x.texto).join('\n');
  assert.strictEqual(r.personas.length, 2);
  assert.match(textos('JC'), /audio: faltan 10 s desde el 0:30/);
  assert.match(textos('JC'), /la página se cerró/);
  assert.doesNotMatch(textos('JC'), /pitido|últimos/);
  assert.match(textos('DJ'), /no hay archivo de cámara\nno hay archivo de audio/);
  assert.strictEqual(r.estado, 'mal');
  s.stopAt = t0 + 90000;
  assert.match((await REV.revisar(s)).personas[0].problemas.map((x) => x.texto).join(), /faltan los últimos 30 s/);
});

test('prueba de 10 s: se para sola, se revisa, no se prepara y al día se borra', { timeout: 30000 }, () => conSala('previa', async ({ base, post, get, eventos }) => {
  const { json: ses } = await post('record', { action: 'start', prueba: true, from: 'aaa' });
  assert.strictEqual(ses.prueba, true);
  const datos = wav(10).subarray(44);
  const pedir = (ruta, body) => fetch(base + ruta, { method: 'POST', body: JSON.stringify({ room: 'previa', session: ses.id, ...body }) });
  await pedir('/api/tracks', { participant: 'aaa', name: 'JC', device: 'PC', kind: 'audio', format: 'wav', sampleRate: HZ });
  assert.strictEqual((await get(`revision?session=${ses.id}`)).status, 409, 'mientras graba no hay revisión');
  while (!eventos.some((e) => e.event === 'record-stop')) await esperar(100);
  const fin = eventos.find((e) => e.event === 'record-stop').data;
  assert.ok(Math.abs(fin.stopAt - fin.startAt - 10000) < 500, 'dura 10 s');
  await fetch(`${base}/api/upload?room=previa&session=${ses.id}&track=aaa-audio&seq=0`, { method: 'PUT', body: datos });
  assert.deepStrictEqual((await get(`revision?session=${ses.id}`)).json.faltan, [{ nombre: 'JC', pista: 'audio' }]);
  await pedir('/api/tracks/finish', { track: 'aaa-audio', chunks: 1, bytesTotal: datos.length, startedAtServer: ses.startAt });
  while (Date.now() < fin.stopAt + 3100) await esperar(100);
  const r = (await get(`revision?session=${ses.id}`)).json;
  assert.strictEqual(r.prueba, true);
  assert.deepStrictEqual(r.personas[0].problemas, [{ nivel: 'mal', texto: 'no hay archivo de cámara' }], 'el audio está bien');
  assert.strictEqual(r.despues.preparar, 'no');

  const dir = path.join(process.env.GRABACIONES_DIR, 'previa', ses.id);
  const vieja = path.join(process.env.GRABACIONES_DIR, 'previa', '2026-01-01_10-00-00');
  const real = path.join(process.env.GRABACIONES_DIR, 'previa', '2026-01-02_10-00-00');
  for (const [d, prueba] of [[vieja, true], [real, undefined]]) {
    fs.mkdirSync(d);
    fs.writeFileSync(path.join(d, 'session.json'), JSON.stringify({ id: path.basename(d), room: 'previa', prueba, createdAt: '2026-01-01T10:00:00Z', participants: {}, tracks: {} }));
  }
  limpiarPruebas();
  assert.deepStrictEqual([dir, vieja, real].map((d) => fs.existsSync(d)), [true, false, true]);
}));

test('temas del guion y texto de la ★ quedan en la sesión', () => conSala('temas', async ({ post, get, eventos }) => {
  const vacio = (await get('guion')).json;
  const g = await post('guion', { from: 'aaa', version: vacio.version, temas: ['Intro', '  El   viaje ', ''], notas: 'hola' });
  assert.deepStrictEqual(g.json, { version: 1, temas: ['Intro', 'El viaje'], notas: 'hola' });
  const choque = await post('guion', { from: 'bbb', version: 0, temas: ['Otro'] });
  assert.strictEqual(choque.status, 409);
  assert.deepStrictEqual(choque.json.guion.temas, ['Intro', 'El viaje'], 'no se pisa lo del otro');

  const { json: ses } = await post('record', { action: 'start', from: 'aaa' });
  const hora = Math.round(ses.startAt + 1000);
  await post('marca', { tipo: 'tema', texto: 'Intro', hora, from: 'aaa' });
  const dos = await post('marca', { tipo: 'tema', texto: 'Intro', hora: hora + 500, from: 'aaa' });
  assert.deepStrictEqual(dos.json.session.temas, ['Intro'], 'los dos a la vez: una sola marca');
  const b = await post('marca', { tipo: 'bueno', hora: hora + 700, from: 'aaa' });
  assert.strictEqual((await post('marca', { tipo: 'texto', hora: b.json.marca.hora, texto: ' chiste  del perro ', from: 'aaa' })).status, 200);
  assert.strictEqual((await post('marca', { tipo: 'texto', hora: 5, texto: 'x', from: 'aaa' })).status, 404);
  await post('record', { action: 'stop', from: 'aaa' });
  const s = JSON.parse(fs.readFileSync(path.join(process.env.GRABACIONES_DIR, 'temas', ses.id, 'session.json')));
  assert.deepStrictEqual(s.marcas.map((m) => [m.tipo, m.texto]), [['tema', 'Intro'], ['bueno', 'chiste del perro']]);
  assert.ok(eventos.some((e) => e.event === 'guion'));
}));

test('copia: verifica, salta lo igual, no pisa una copia mayor y se interrumpe limpia', async () => {
  const [a, b] = [tmp(), path.join(tmp(), 'sala', 's1')];
  fs.writeFileSync(path.join(a, 'x.webm'), Buffer.alloc(100, 1));
  fs.writeFileSync(path.join(a, 'session.json'), '{}');
  fs.writeFileSync(path.join(a, '.x.webm.seq'), '{}');
  assert.strictEqual((await copiarSesion(a, b)).copiados, 2);
  assert.deepStrictEqual(fs.readdirSync(b).sort(), ['session.json', 'x.webm']);
  assert.strictEqual((await copiarSesion(a, b)).copiados, 1, 'solo session.json');
  fs.writeFileSync(path.join(a, 'x.webm'), Buffer.alloc(40, 2));
  assert.deepStrictEqual((await copiarSesion(a, b)).conservados, ['x.webm']);
  assert.strictEqual(fs.statSync(path.join(b, 'x.webm')).size, 100);
  fs.writeFileSync(path.join(a, 'x.webm'), Buffer.alloc(200, 3));
  await assert.rejects(copiarSesion(a, b, { signal: AbortSignal.abort() }));
  assert.strictEqual(fs.statSync(path.join(b, 'x.webm')).size, 100);
  assert.ok(!fs.readdirSync(b).some((n) => n.endsWith('.parcial')));
});

test('las partes de un episodio: misma tanda, sin pruebas ni sesiones cortas', () => {
  const h = 3600e3;
  const s = (id, inicio, dura = h, extra = {}) => ({ id, startAt: inicio, stopAt: inicio + dura, ...extra });
  const lista = [s('ayer', 0), s('p1', 24 * h), s('prueba', 25 * h, h, { prueba: true }), s('corta', 25.2 * h, 60000), s('p2', 25.5 * h), { id: 'rota', startAt: 26 * h }];
  assert.deepStrictEqual(sesionesDelEpisodio(lista, 'p2').map((x) => x.id), ['p1', 'p2']);
  assert.deepStrictEqual(sesionesDelEpisodio(lista, 'corta'), []);
});

test('al acabar: copia, luego prepara; si empieza otra grabación se interrumpe y se repite', { timeout: 20000 }, async () => {
  const [recDir, copiaDir, logDir] = [tmp(), tmp(), tmp()];
  const dir = path.join(recDir, 'dtp', 's1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.json'), '{}');
  const cli = path.join(logDir, 'cli.js');
  fs.writeFileSync(cli, `const fs=require('fs');fs.appendFileSync(${JSON.stringify(path.join(logDir, 'veces'))},process.argv.slice(2).join(' ')+'\\n');setTimeout(()=>{},fs.existsSync(${JSON.stringify(path.join(logDir, 'rapido'))})?0:60000)`);
  const s = { room: 'dtp', id: 's1', dir, startAt: Date.now() - 600000, stopAt: Date.now() - 5000, tracks: { a: { complete: true } } };
  let grabando = false; let vacia = false; let falta = true;
  const d = crearDespues({ recDir, copiaDir, logDir, cli, preparar: true, slog() {}, grabando: () => grabando, faltaSubir: () => falta, sesionesDeSala: () => [s], salaVacia: () => vacia });
  const veces = () => { try { return fs.readFileSync(path.join(logDir, 'veces'), 'utf8').trim().split('\n'); } catch { return []; } };
  const hasta = async (fn) => { while (!fn()) await esperar(20); };
  d.anotar(s, { preparar: true });
  d.anotar(s);   // el cierre de una pista no quita lo de preparar
  await d.turno();
  assert.deepStrictEqual(d.estado(s), { copia: 'pendiente', error: '', preparar: 'pendiente' }, 'aún falta subir');
  falta = false;
  await d.turno();
  assert.strictEqual(d.estado(s).copia, 'hecha');
  assert.ok(fs.existsSync(path.join(copiaDir, 'dtp', 's1', 'session.json')));
  await d.turno();
  assert.strictEqual(d.estado(s).preparar, 'pendiente', 'siguen en la sala: puede venir otra parte');
  vacia = true;
  await d.turno();
  await hasta(() => veces().length === 1);
  assert.match(veces()[0], /^preparar --sesiones s1 /);
  grabando = true;
  d.turno();
  await hasta(() => d.estado(s).preparar === 'pendiente');
  fs.writeFileSync(path.join(logDir, 'rapido'), '');
  grabando = false;
  d.turno();
  await hasta(() => d.estado(s).preparar === 'hecho');
  assert.strictEqual(veces().length, 2);
});
