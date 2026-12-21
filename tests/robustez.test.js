'use strict';
/*
 * Robustez de las grabaciones en el servidor: que un trozo no se guarde dos veces, que los archivos
 * valgan aunque la página muera, y lo que necesita el editor para ordenar y situar las pistas.
 */
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

process.env.GRABACIONES_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-'));
process.env.LOGS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'logs-'));
const WebSocket = require('ws');
const { onRequest, attachSignaling } = require('../server');

function listen() {
  return new Promise((resolve) => {
    const s = http.createServer(onRequest);
    attachSignaling(s);
    s.listen(0, () => resolve(s));
  });
}

const post = (base, p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  .then(async (r) => ({ status: r.status, json: await r.json() }));

// Las conexiones a la sala se cierran al final pase lo que pase: si una prueba falla a medias, una
// conexión abierta mantendría vivo el proceso y colgaría el resto.
const abiertas = new Set();
test.after(() => { for (const ws of abiertas) ws.terminate(); });

/** Sala con una persona dentro y una grabación en marcha. Devuelve la sesión. */
async function grabando(base, sala) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/api/rooms/${sala}/ws?peer=aaa&name=DJ&device=iPad`);
  abiertas.add(ws);
  await new Promise((r) => ws.on('open', r));
  const start = await post(base, `/api/rooms/${sala}/record`, { action: 'start', from: 'aaa' });
  return { sesion: start.json.id, ws };
}

const wav = (base, sala, sesion, extra = {}) => post(base, '/api/tracks', { room: sala, session: sesion, participant: 'aaa', name: 'DJ', kind: 'audio', format: 'wav', mime: 'audio/wav', sampleRate: 48000, channels: 1, ...extra });

/** Envía un trozo poco a poco: empieza a llegar y termina de llegar `ms` después. */
function envioLento(port, sala, sesion, seq, cuerpo, ms) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'PUT', path: `/api/upload?room=${sala}&session=${sesion}&track=aaa-audio&seq=${seq}`, headers: { 'Content-Length': cuerpo.length } },
      (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(d) })); });
    req.write(cuerpo.subarray(0, 1000));
    setTimeout(() => req.end(cuerpo.subarray(1000)), ms);
  });
}

test('el mismo trozo enviado dos veces a la vez se guarda una sola vez', async () => {
  const server = await listen();
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const { sesion, ws } = await grabando(base, 'doble');
    const reg = await wav(base, 'doble', sesion);
    const trozo = Buffer.alloc(96000, 7);
    const [x, y] = await Promise.all([envioLento(port, 'doble', sesion, 0, trozo, 300), envioLento(port, 'doble', sesion, 0, trozo, 300)]);
    assert.deepStrictEqual([x.status, y.status], [200, 200]);
    assert.ok(x.json.duplicate || y.json.duplicate, 'uno de los dos se reconoce como repetido');
    const archivo = path.join(process.env.GRABACIONES_DIR, 'doble', sesion, reg.json.file);
    assert.strictEqual(fs.statSync(archivo).size, 44 + trozo.length);
    // Y el siguiente sigue en su sitio.
    const r = await envioLento(port, 'doble', sesion, 1, Buffer.alloc(96000, 9), 10);
    assert.strictEqual(r.json.nextSeq, 2);
    assert.strictEqual(fs.statSync(archivo).size, 44 + 2 * trozo.length);
    ws.close();
  } finally {
    server.closeAllConnections(); server.close();
  }
});

test('el WAV vale desde el primer trozo, aunque la página muera antes de cerrarlo', async () => {
  const server = await listen();
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const { sesion, ws } = await grabando(base, 'wav');
    const reg = await wav(base, 'wav', sesion);
    await envioLento(port, 'wav', sesion, 0, Buffer.alloc(9600, 1), 1);
    await envioLento(port, 'wav', sesion, 1, Buffer.alloc(9600, 1), 1);
    const cab = fs.readFileSync(path.join(process.env.GRABACIONES_DIR, 'wav', sesion, reg.json.file)).subarray(0, 44);
    assert.strictEqual(cab.readUInt32LE(40), 19200, 'tamaño de datos al día sin haber llamado a finish');
    assert.strictEqual(cab.readUInt32LE(4), 36 + 19200);
    ws.close();
  } finally {
    server.closeAllConnections(); server.close();
  }
});

test('la hora de inicio de una pista queda guardada en cuanto se sabe, sin esperar a cerrarla', async () => {
  const server = await listen();
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const { sesion, ws } = await grabando(base, 'inicio');
    await wav(base, 'inicio', sesion);
    assert.strictEqual((await post(base, '/api/tracks/start', { room: 'inicio', session: sesion, track: 'aaa-audio', startedAtServer: 1234.5 })).status, 200);
    const leer = () => JSON.parse(fs.readFileSync(path.join(process.env.GRABACIONES_DIR, 'inicio', sesion, 'session.json'), 'utf8'));
    assert.strictEqual(leer().tracks['aaa-audio'].startedAtServer, 1234.5);
    // Al cerrar se conserva si la página no la manda otra vez.
    await post(base, '/api/tracks/finish', { room: 'inicio', session: sesion, track: 'aaa-audio', chunks: 0 });
    assert.strictEqual(leer().tracks['aaa-audio'].startedAtServer, 1234.5);
    assert.strictEqual((await post(base, '/api/tracks/start', { room: 'inicio', session: sesion, track: 'nada', startedAtServer: 1 })).status, 404);
    ws.close();
  } finally {
    server.closeAllConnections(); server.close();
  }
});

test('una pista que empieza tarde (sin la orden de grabar) se anota en session.json', async () => {
  const server = await listen();
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const { sesion, ws } = await grabando(base, 'tarde');
    assert.strictEqual((await wav(base, 'tarde', sesion, { tarde: true })).status, 200);
    const s = JSON.parse(fs.readFileSync(path.join(process.env.GRABACIONES_DIR, 'tarde', sesion, 'session.json'), 'utf8'));
    assert.strictEqual(s.participants.aaa.tarde, true);
    ws.close();
  } finally {
    server.closeAllConnections(); server.close();
  }
});

test('session.json anota con qué micro y cámara grabó cada persona', async () => {
  const server = await listen();
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const { sesion, ws } = await grabando(base, 'equipo');
    const equipo = { micro: 'Microphone (ATR2100x-USB Microphone) (0909:004d)', camara: 'HD Pro Webcam C920 (046d:08e5)' };
    assert.strictEqual((await wav(base, 'equipo', sesion, equipo)).status, 200);
    // La segunda pista de la misma persona no lo cambia, y un valor que no es texto no se guarda.
    assert.strictEqual((await wav(base, 'equipo', sesion, { kind: 'camara', mime: 'video/webm', micro: 'otro' })).status, 200);
    const s = JSON.parse(fs.readFileSync(path.join(process.env.GRABACIONES_DIR, 'equipo', sesion, 'session.json'), 'utf8'));
    assert.strictEqual(s.participants.aaa.micro, equipo.micro);
    assert.strictEqual(s.participants.aaa.camara, equipo.camara);
    ws.close();
  } finally {
    server.closeAllConnections(); server.close();
  }
});

test('el estado de la grabación de la sala se puede consultar (para quien se perdió la orden)', async () => {
  const server = await listen();
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const nada = await fetch(`${base}/api/rooms/estado/sesion`).then((r) => r.json());
    assert.strictEqual(nada.session, null);
    const { sesion, ws } = await grabando(base, 'estado');
    const en = await fetch(`${base}/api/rooms/estado/sesion`).then((r) => r.json());
    assert.strictEqual(en.session.id, sesion);
    assert.strictEqual(en.session.recording, true);
    assert.ok(Math.abs(en.now - Date.now()) < 1000);
    await post(base, '/api/rooms/estado/record', { action: 'stop', from: 'aaa' });
    const fin = await fetch(`${base}/api/rooms/estado/sesion`).then((r) => r.json());
    assert.strictEqual(fin.session.recording, false);
    assert.ok(Number.isFinite(fin.session.stopAt));
    ws.close();
  } finally {
    server.closeAllConnections(); server.close();
  }
});

test('al descargar, el nombre lleva la sesión (para no confundir sesiones en Descargas)', async () => {
  const server = await listen();
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const { sesion, ws } = await grabando(base, 'baja');
    const reg = await wav(base, 'baja', sesion);
    const r = await fetch(`${base}/grabaciones/baja/${sesion}/${reg.json.file}`);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers.get('content-disposition'), `attachment; filename="${sesion}_${reg.json.file}"`);
    ws.close();
  } finally {
    server.closeAllConnections(); server.close();
  }
});

/** Arranca el servidor en otro proceso (estado limpio, como tras reiniciarlo) y devuelve su dirección. */
function otroServidor() {
  const codigo = `const http = require('http'); const { onRequest, attachSignaling } = require(${JSON.stringify(path.join(__dirname, '..', 'server.js'))});
    const s = http.createServer(onRequest); attachSignaling(s); s.listen(0, () => console.log('PUERTO', s.address().port));`;
  const hijo = spawn(process.execPath, ['-e', codigo], { env: process.env, stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((resolve) => {
    hijo.stdout.on('data', (d) => {
      const m = /PUERTO (\d+)/.exec(d.toString());
      if (m) resolve({ base: `http://127.0.0.1:${m[1]}`, port: Number(m[1]), parar: () => hijo.kill() });
    });
  });
}

test('si el servidor se cayó entre guardar un trozo y apuntarlo, al reanudar no queda duplicado', async () => {
  const a = await otroServidor();
  let sesion;
  let archivo;
  try {
    const g = await grabando(a.base, 'reinicio');
    sesion = g.sesion;
    const reg = await wav(a.base, 'reinicio', sesion);
    archivo = path.join(process.env.GRABACIONES_DIR, 'reinicio', sesion, reg.json.file);
    await envioLento(a.port, 'reinicio', sesion, 0, Buffer.alloc(9600, 1), 1);
    g.ws.close();
  } finally { a.parar(); }
  // Simula la caída: el trozo 1 llegó al archivo pero no al registro de progreso.
  fs.appendFileSync(archivo, Buffer.alloc(9600, 2));
  const b = await otroServidor();
  try {
    const reg = await wav(b.base, 'reinicio', sesion);
    assert.strictEqual(reg.json.nextSeq, 1, 'continúa donde lo apuntó');
    assert.strictEqual(fs.statSync(archivo).size, 44 + 9600, 'el trozo que sobraba se quita');
    await envioLento(b.port, 'reinicio', sesion, 1, Buffer.alloc(9600, 2), 1);
    assert.strictEqual(fs.statSync(archivo).size, 44 + 2 * 9600);
  } finally { b.parar(); }
});

test('un trozo que no se pudo apuntar no se confirma: el reintento lo guarda y sobrevive a un reinicio', async () => {
  const server = await listen();
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  let sesion;
  let archivo;
  try {
    const g = await grabando(base, 'apuntar');
    sesion = g.sesion;
    const reg = await wav(base, 'apuntar', sesion);
    archivo = path.join(process.env.GRABACIONES_DIR, 'apuntar', sesion, reg.json.file);
    const progreso = path.join(path.dirname(archivo), `.${reg.json.file}.seq`);
    assert.strictEqual((await envioLento(port, 'apuntar', sesion, 0, Buffer.alloc(9600, 1), 1)).status, 200);
    // El registro de progreso no se puede escribir (disco lleno, antivirus…): en su sitio hay una carpeta.
    const bueno = fs.readFileSync(progreso);
    fs.rmSync(progreso);
    fs.mkdirSync(progreso);
    fs.writeFileSync(path.join(progreso, 'x'), '');
    const fallo = await envioLento(port, 'apuntar', sesion, 1, Buffer.alloc(9600, 2), 1);
    assert.notStrictEqual(fallo.status, 200, 'sin apuntarlo no se confirma');
    assert.strictEqual(fs.statSync(archivo).size, 44 + 9600, 'lo escrito de ese trozo se quita');
    assert.strictEqual(fs.readFileSync(archivo).readUInt32LE(40), 9600, 'la cabecera del WAV vuelve a su tamaño');
    // Se arregla y la página reintenta: se guarda de verdad, no se toma por repetido.
    fs.rmSync(progreso, { recursive: true });
    fs.writeFileSync(progreso, bueno);
    const otra = await envioLento(port, 'apuntar', sesion, 1, Buffer.alloc(9600, 2), 1);
    assert.strictEqual(otra.status, 200);
    assert.ok(!otra.json.duplicate, 'el reintento se guarda');
    assert.strictEqual(otra.json.nextSeq, 2);
    g.ws.close();
  } finally {
    server.closeAllConnections(); server.close();
  }
  // Tras reiniciar el servidor, los dos trozos siguen ahí.
  const b = await otroServidor();
  try {
    const reg = await wav(b.base, 'apuntar', sesion);
    assert.strictEqual(reg.json.nextSeq, 2);
    const datos = fs.readFileSync(archivo);
    assert.strictEqual(datos.length, 44 + 2 * 9600);
    assert.strictEqual(datos[44 + 9600], 2);
  } finally { b.parar(); }
});

test('si el servidor se reinicia en plena grabación, la sala la recupera: se puede marcar y parar para los dos', async () => {
  const a = await otroServidor();
  let sesion;
  try {
    const g = await grabando(a.base, 'recupera');
    sesion = g.sesion;
    await wav(a.base, 'recupera', sesion);
    await envioLento(a.port, 'recupera', sesion, 0, Buffer.alloc(9600, 1), 1);
    await post(a.base, '/api/rooms/recupera/marca', { tipo: 'corte', accion: 'abrir', from: 'aaa' });
    g.ws.close();
  } finally { a.parar(); }
  const b = await otroServidor();
  try {
    const estado = await fetch(`${b.base}/api/rooms/recupera/sesion`).then((r) => r.json());
    assert.strictEqual(estado.session.id, sesion);
    assert.strictEqual(estado.session.recording, true, 'sigue en marcha tras el reinicio');
    assert.ok(estado.session.corteAbierto, 'y el tramo ✂ que estaba abierto sigue abierto');
    const marca = await post(b.base, '/api/rooms/recupera/marca', { tipo: 'bueno', from: 'aaa' });
    assert.strictEqual(marca.status, 200);
    const stop = await post(b.base, '/api/rooms/recupera/record', { action: 'stop', from: 'aaa' });
    assert.strictEqual(stop.status, 200);
    const guardada = JSON.parse(fs.readFileSync(path.join(process.env.GRABACIONES_DIR, 'recupera', sesion, 'session.json'), 'utf8'));
    assert.ok(guardada.stopAt, 'la parada queda apuntada');
    assert.ok(guardada.marcas.find((m) => m.tipo === 'corte').cerradoAlParar);
  } finally { b.parar(); }
  // Ya parada, otro reinicio no la da por en marcha.
  const c = await otroServidor();
  try {
    const estado = await fetch(`${c.base}/api/rooms/recupera/sesion`).then((r) => r.json());
    assert.strictEqual(estado.session, null);
  } finally { c.parar(); }
});

test('una grabación abandonada hace rato no se recupera, y un session.json ilegible no tumba la lista', async () => {
  const dir = path.join(process.env.GRABACIONES_DIR, 'vieja', '2026-01-01_10-00-00');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'session.json');
  fs.writeFileSync(f, JSON.stringify({ room: 'vieja', id: '2026-01-01_10-00-00', startAt: 1, beepAt: 2, participants: {}, tracks: {} }));
  const hace = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(f, hace, hace);
  const rota = path.join(process.env.GRABACIONES_DIR, 'rota', '2026-01-02_10-00-00');
  fs.mkdirSync(rota, { recursive: true });
  fs.writeFileSync(path.join(rota, 'session.json'), '{ "room": "rota", "id": ');
  const s = await otroServidor();
  try {
    const estado = await fetch(`${s.base}/api/rooms/vieja/sesion`).then((r) => r.json());
    assert.strictEqual(estado.session, null);
    const lista = await fetch(`${s.base}/api/sessions`);
    assert.strictEqual(lista.status, 200);
    const ids = (await lista.json()).map((x) => x.id);
    assert.ok(ids.includes('2026-01-01_10-00-00') && !ids.includes('2026-01-02_10-00-00'));
  } finally { s.parar(); }
});

test('la sesión de una pista es un nombre de carpeta, nunca una ruta hacia otra', async () => {
  const server = await listen();
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const { sesion, ws } = await grabando(base, 'ruta-a');
    assert.strictEqual((await wav(base, 'ruta-b', `../ruta-a/${sesion}`)).status, 404);
    assert.strictEqual((await wav(base, 'ruta-a', sesion)).status, 200);
    ws.close();
  } finally { server.closeAllConnections(); server.close(); }
});

test('el puerto del propio PC no atiende a otras webs ni a otros dominios', async () => {
  const server = await listen();
  const port = server.address().port;
  const pedir = (headers, method = 'GET') => new Promise((resolve) => {
    http.request({ host: '127.0.0.1', port, method, path: '/api/time', headers }, (res) => { res.resume(); resolve(res.statusCode); }).end();
  });
  const sala = (origin) => new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/rooms/ajena/ws?peer=x&name=X`, { origin });
    abiertas.add(ws);
    ws.on('open', () => { ws.close(); resolve(true); });
    ws.on('error', () => resolve(false));
  });
  try {
    assert.strictEqual(await pedir({}), 200);
    assert.strictEqual(await pedir({ Host: `localhost:${port}`, Origin: `http://localhost:${port}` }), 200);
    assert.strictEqual(await pedir({ Host: 'malo.example:8080' }), 403);
    assert.strictEqual(await pedir({ Origin: 'https://otra-web.example' }, 'POST'), 403);
    assert.strictEqual(await sala(`http://localhost:${port}`), true);
    assert.strictEqual(await sala('https://otra-web.example'), false);
  } finally { server.closeAllConnections(); server.close(); }
});

test('guardado: dice cuántos trozos hay de verdad, y 0 si el archivo no cuadra o no existe', async () => {
  const server = await listen();
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const guardado = async (sesion, pista = 'aaa-audio') => (await (await fetch(`${base}/api/tracks/guardado?room=guardado&session=${sesion}&track=${pista}`)).json()).trozos;
  try {
    const { sesion, ws } = await grabando(base, 'guardado');
    const reg = await wav(base, 'guardado', sesion);
    await envioLento(port, 'guardado', sesion, 0, Buffer.alloc(9600, 1), 1);
    await envioLento(port, 'guardado', sesion, 1, Buffer.alloc(9600, 2), 1);
    assert.strictEqual(await guardado(sesion), 2);
    assert.strictEqual(await guardado(sesion, 'aaa-camara'), 0);
    assert.strictEqual(await guardado('2020-01-01_00-00-00'), 0);
    fs.truncateSync(path.join(process.env.GRABACIONES_DIR, 'guardado', sesion, reg.json.file), 5000);
    assert.strictEqual(await guardado(sesion), 0, 'un archivo recortado no cuenta como guardado');
    ws.close();
  } finally { server.closeAllConnections(); server.close(); }
});

test('cierre verifica bytes, secuencia y disco y admite repetir la confirmación', async () => {
  const server = await listen();
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const { sesion, ws } = await grabando(base, 'cierre');
    const reg = await wav(base, 'cierre', sesion);
    const subir = seq => fetch(`${base}/api/upload?room=cierre&session=${sesion}&track=aaa-audio&seq=${seq}`,
      { method: 'PUT', body: Buffer.alloc(100) });
    const fin = (chunks, bytesTotal) => post(base, '/api/tracks/finish',
      { room: 'cierre', session: sesion, track: 'aaa-audio', chunks, bytesTotal });
    assert.equal((await fin(0, 0)).status, 400);
    assert.equal((await subir(0)).status, 200);
    assert.equal((await subir(1)).status, 200);
    assert.equal((await fin(1, 100)).status, 409);
    assert.equal((await fin(2, 199)).status, 409);
    const file = path.join(process.env.GRABACIONES_DIR, 'cierre', sesion, reg.json.file);
    fs.appendFileSync(file, Buffer.alloc(2));
    assert.equal((await fin(2, 200)).status, 409);
    fs.truncateSync(file, 244);
    assert.equal((await fin(2, 200)).status, 200);
    await wav(base, 'cierre', sesion);
    assert.equal((await fin(2, 200)).status, 200);
    assert.equal((await subir(2)).status, 409);
    assert.equal(fs.statSync(file).size, 244);
    ws.close();
  } finally { server.closeAllConnections(); server.close(); }
});
