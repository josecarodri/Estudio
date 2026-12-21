'use strict';
/*
 * Estudio: servidor de señalización + recepción de grabaciones.
 *
 * - Sirve la app web (public/).
 * - Señalización WebRTC: eventos del servidor por WebSocket, mensajes del cliente por POST.
 * - Reloj común (/api/time) para que ambos dispositivos empiecen a grabar a la vez.
 * - Recibe por trozos las grabaciones locales de cada dispositivo y las guarda en grabaciones/.
 * - Credenciales TURN (Cloudflare u otro) para llamadas entre redes distintas.
 *
 * HTTP (puerto 8080) solo para el propio PC (localhost). La otra persona entra siempre por el enlace
 * público (túnel de Cloudflare, Tailscale Funnel o uno propio en PUBLIC_URL), que exige la clave de acceso.
 * Ya no hay acceso por la misma wifi (2026-11): confundía, porque se ofrecía primero y no conectaba.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
require('./lib/env').loadEnv(path.join(__dirname, '.env'));
const { slug, sessionIdFromDate, wavHeader, fixWavHeader, chunkDecision, extFromMime } = require('./lib/core');
const REV = require('./lib/revision');
const GUION = require('./lib/guion');
const { crearDespues } = require('./lib/despues');

const HTTP_PORT = Number(process.env.PORT || 8080);
// Puerto interno (solo 127.0.0.1) al que apuntan los túneles públicos (Cloudflare / Tailscale Funnel).
// Por aquí se exige la clave de acceso y no se pueden ver ni descargar grabaciones.
const PUBLIC_PORT = Number(process.env.PUBLIC_PORT || 8090);
const ENV_FILE = path.join(__dirname, '.env');
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const REC_DIR = path.resolve(process.env.GRABACIONES_DIR || path.join(ROOT, 'grabaciones'));
const MAX_CHUNK = 64 * 1024 * 1024;
const MAX_PEERS = 2;
// Si una persona pierde la conexión con la sala (un parpadeo del wifi, de la red del iPad, del túnel…) no se
// cuelga la llamada de inmediato: se le da tiempo a volver. Un cierre «limpio» (cerró la pestaña a propósito) casi no espera.
const graciaMs = () => Number(process.env.GRACIA_MS ?? 45000);
const graciaLimpiaMs = () => Number(process.env.GRACIA_LIMPIA_MS ?? 4000);
// Pings de la sala cada 15 s; se da por muerta una conexión tras este número de pings sin respuesta (≈ 45 s).
const PINGS_SIN_RESPUESTA = Number(process.env.PINGS_SIN_RESPUESTA ?? 3);
// Tras un reinicio del servidor, una grabación se da por «en marcha» si sus archivos crecían hace menos de esto.
const RECUPERAR_MS = 15 * 60 * 1000;
// La prueba previa graba esto (con claqueta y todo) y se para sola.
const PRUEBA_MS = 10000;
// Dónde se copia cada grabación al acabar (otro disco); vacío = sin copia.
const COPIA_DIR = (process.env.COPIA_DIR || '').trim();

// Registro en logs/estudio-AAAA-MM-DD.log: qué pasó y cuándo, para poder explicar una caída a posteriori.
const { crearRegistro } = require('./lib/log');
const registro = crearRegistro(path.join(__dirname, 'logs'));
const slog = (evento, datos) => registro.escribir('servidor', evento, datos);

const now = () => performance.timeOrigin + performance.now();
const ACCESS_KEY = ensureAccessKey();
let publicUrl = process.env.PUBLIC_URL || '';

// ---------------------------------------------------------------- servidores ICE (STUN/TURN)
// STUN basta en la mayoría de conexiones; TURN retransmite la llamada cuando las redes no permiten
// conexión directa (redes móviles, empresas, algunos routers).
const STUN = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
let turnCache = { at: 0, servers: [] };

async function cloudflareTurn() {
  const id = process.env.CLOUDFLARE_TURN_KEY_ID;
  const token = process.env.CLOUDFLARE_TURN_API_TOKEN;
  if (!id || !token) return [];
  if (Date.now() - turnCache.at < 6 * 3600 * 1000) return turnCache.servers;
  const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(id)}/credentials/generate-ice-servers`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttl: 24 * 3600 }),
    // Con tiempo máximo: si Cloudflare no contesta, «Entrar» no se queda esperando.
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error(`Cloudflare TURN respondió ${r.status}`);
  const j = await r.json();
  const list = Array.isArray(j.iceServers) ? j.iceServers : [j.iceServers];
  // Los que tienen credenciales son los TURN (el STUN ya va incluido aparte).
  turnCache = { at: Date.now(), servers: list.filter((s) => s && s.username) };
  return turnCache.servers;
}

async function iceServers() {
  const out = [...STUN];
  if (process.env.TURN_URL) {
    out.push({ urls: process.env.TURN_URL.split(',').map((u) => u.trim()), username: process.env.TURN_USER || '', credential: process.env.TURN_PASS || '' });
  }
  try { out.push(...await cloudflareTurn()); } catch (err) { console.warn(`⚠  No se pudieron obtener credenciales TURN: ${err.message}`); }
  return out;
}
const hasTurn = () => !!(process.env.TURN_URL || (process.env.CLOUDFLARE_TURN_KEY_ID && process.env.CLOUDFLARE_TURN_API_TOKEN));

// ---------------------------------------------------------------- salas y sesiones
/** room -> { peers: Map<id,{id,name,device,ws}>, session: {id,dir,startAt,beepAt,recording} | null } */
const rooms = new Map();
/** `${room}/${session}` -> datos de session.json en memoria */
const sessions = new Map();
/** `${room}/${session}/${track}` -> { file, nextSeq, bytes, kind } */
const tracks = new Map();

function getRoom(name) {
  let r = rooms.get(name);
  if (!r) { r = { peers: new Map(), session: grabacionEnMarcha(name) }; rooms.set(name, r); }
  return r;
}

/*
 * Si el servidor se reinició en plena grabación (se cerró su ventana, se colgó el PC), la sala la recupera del
 * disco: es la última sesión de la sala, sin parada apuntada y con archivos que crecían hace poco. Sin esto, tras
 * el reinicio nadie podía parar para los dos, ni marcar, ni retomar si después se caía una página.
 */
function grabacionEnMarcha(roomName) {
  try {
    const id = fs.readdirSync(path.join(REC_DIR, roomName)).filter((n) => /^\d{4}-\d{2}-\d{2}_/.test(n)).sort().pop();
    const s = id && loadSession(roomName, id);
    if (!s || s.prueba || s.stopAt || !Number.isFinite(s.startAt)) return null;
    const ultimo = Math.max(...fs.readdirSync(s.dir).map((f) => fs.statSync(path.join(s.dir, f)).mtimeMs));
    if (Date.now() - ultimo > RECUPERAR_MS) return null;
    const abierta = (s.marcas || []).find((m) => m.tipo === 'corte' && m.fin == null);
    slog('grabacion-recuperada', { sala: roomName, sesion: id, hace_s: (Date.now() - ultimo) / 1000 });
    return { id, startAt: s.startAt, beepAt: s.beepAt, recording: true, temas: temasDe(s), ...(abierta ? { corteAbierto: { inicio: abierta.inicio, nombre: abierta.nombre } } : {}) };
  } catch { return null; }
}

/** Los temas del guion ya empezados en esta sesión, en orden. */
const temasDe = (s) => (s.marcas || []).filter((m) => m.tipo === 'tema').map((m) => m.texto);

/** Para la grabación de la sala, para todos. Devuelve la sesión o null si no se estaba grabando. */
function pararGrabacion(roomName, room, pedidaPor) {
  if (!room.session?.recording) return null;
  // Pitido final 1,5 s después de la orden (margen para que llegue por internet) y parada 1 s más tarde.
  const t = now();
  const endBeepAt = t + 1500;
  const stopAt = t + 2500;
  room.session = { ...room.session, recording: false, stopAt, endBeepAt, corteAbierto: null };
  const s = sessions.get(`${roomName}/${room.session.id}`);
  if (s) {
    s.stopAt = stopAt; s.endBeepAt = endBeepAt;
    // Un tramo «✂ cortar» que nadie cerró termina con la grabación.
    for (const m of s.marcas || []) if (m.tipo === 'corte' && m.fin == null) { m.fin = stopAt; m.cerradoAlParar = true; }
    saveSession(s);
    despues.anotar(s, { preparar: true });
  }
  slog('grabacion-fin', { sala: roomName, sesion: room.session.id, pedida_por: pedidaPor });
  broadcast(room, 'record-stop', room.session);
  return room.session;
}

/** Páginas de la sala con conexión ahora mismo. */
const conectados = (roomName) => new Set([...(rooms.get(roomName)?.peers.values() || [])].filter((p) => !p.ausente).map((p) => p.id));

/** Sesiones guardadas de una sala. */
function sesionesDeSala(roomName) {
  try { return fs.readdirSync(path.join(REC_DIR, roomName)).map((id) => loadSession(roomName, id)).filter(Boolean); } catch { return []; }
}

// Copia a otro disco y preparación del episodio al acabar. Los turnos los da main().
const despues = crearDespues({
  recDir: REC_DIR, copiaDir: COPIA_DIR, preparar: process.env.PREPARAR_SOLO !== '0',
  cli: path.join(ROOT, 'edicion', 'cli.js'), logDir: registro.carpeta(), slog,
  grabando: () => [...rooms.values()].some((r) => r.session?.recording),
  faltaSubir: (s) => now() < s.stopAt + 3000 || REV.pendientes(s, conectados(s.room)).length > 0,
  sesionesDeSala, salaVacia: (sala) => !conectados(sala).size,
});

/** La revisión de una sesión parada. Se guarda: las dos páginas la piden varias veces y leer un WAV largo tarda. */
const revisiones = new Map();
async function revision(s) {
  const huella = JSON.stringify([s.stopAt, Object.values(s.tracks).map((t) => [t.file, t.complete, t.bytes])]);
  let r = revisiones.get(s.dir);
  if (!r || r.huella !== huella) {
    r = { huella, hecho: REV.revisar(s) };
    revisiones.set(s.dir, r);
    r.hecho.then((x) => slog('revision', { sala: s.room, sesion: s.id, estado: x.estado, problemas: x.personas.flatMap((p) => p.problemas.map((q) => `${p.nombre}: ${q.texto}`)).join(' | ') }),
      () => revisiones.delete(s.dir));
  }
  return r.hecho;
}

/** Borra las pruebas de 10 s de hace más de un día (solo carpetas cuya session.json dice que son una prueba). */
function limpiarPruebas() {
  let salas = [];
  try { salas = fs.readdirSync(REC_DIR, { withFileTypes: true }).filter((e) => e.isDirectory()); } catch { return; }
  for (const sala of salas) {
    for (const s of sesionesDeSala(sala.name)) {
      if (s.prueba !== true || !(Date.now() - Date.parse(s.createdAt) > 24 * 3600e3)) continue;
      fs.rmSync(s.dir, { recursive: true, force: true });
      sessions.delete(`${sala.name}/${path.basename(s.dir)}`);
      slog('prueba-borrada', { sala: sala.name, sesion: s.id });
    }
  }
}

/** Envía un evento a una persona; si está ausente (sin conexión) no se envía y devuelve false. */
function send(peer, event, data) {
  if (peer.ws && peer.ws.readyState === 1) {
    peer.ws.send(JSON.stringify({ event, data }));
    return true;
  }
  return false;
}

function broadcast(room, event, data, exceptId) {
  for (const p of room.peers.values()) if (p.id !== exceptId) send(p, event, data);
}

function peerList(room) {
  return [...room.peers.values()].map(({ id, name, device, ausente }) => ({ id, name, device, ausente: !!ausente }));
}

function sessionDir(room, id) { return path.join(REC_DIR, room, id); }

/** Bytes de cabecera al principio del archivo de una pista (los WAV llevan 44). */
const cabecera = (t) => (t.ext === 'wav' ? 44 : 0);

/*
 * session.json se escribe aparte y se cambia de nombre: así está siempre entero, aunque se vaya la luz a media
 * escritura (uno a medias dejaría la sesión sin poder leerse). Si el cambio de nombre falla (en Windows, el
 * antivirus con el archivo abierto), se escribe directamente.
 */
function saveSession(s) {
  const file = path.join(s.dir, 'session.json');
  const tmp = path.join(s.dir, '.session.json.tmp');
  const texto = JSON.stringify({ ...s, dir: undefined }, null, 2);
  try {
    fs.writeFileSync(tmp, texto);
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, texto);
    fs.rmSync(tmp, { force: true });
  }
}

/*
 * Apunta hasta dónde llegó una pista. Se escribe aparte y se cambia de nombre: así el archivo de progreso
 * está siempre entero (uno a medio escribir no se podría leer al reanudar tras un corte de luz).
 */
async function guardarProgreso(file, datos) {
  const tmp = `${file}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(datos));
  for (let i = 0; ; i++) {
    try { return await fs.promises.rename(tmp, file); } catch (err) {
      // En Windows, el antivirus o el indexador pueden tener el archivo abierto un instante.
      if (i >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      await new Promise((r) => setTimeout(r, 25 * (i + 1)));
    }
  }
}

function loadSession(room, id) {
  // El identificador llega de las páginas: solo vale un nombre de carpeta, nunca una ruta («../…»).
  if (!id || id === '.' || id === '..' || /[/\\]/.test(id)) return null;
  const key = `${room}/${id}`;
  if (sessions.has(key)) return sessions.get(key);
  const file = path.join(sessionDir(room, id), 'session.json');
  if (!fs.existsSync(file)) return null;
  let datos;
  // Una sesión que no se puede leer no debe tumbar la lista de grabaciones ni el resto del servidor.
  try { datos = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) {
    slog('sesion-ilegible', { sala: room, sesion: id, error: err.message });
    return null;
  }
  const s = { ...datos, dir: sessionDir(room, id) };
  sessions.set(key, s);
  return s;
}

/** Bytes libres en el disco de las grabaciones, o null si no se puede saber. Se mira cada 10 s como mucho. */
let disco = { at: 0, libre: null };
async function discoLibre() {
  if (Date.now() - disco.at < 10000) return disco.libre;
  let libre = null;
  try { const st = await fs.promises.statfs(REC_DIR); libre = st.bavail * st.bsize; } catch { /* Node antiguo o sin carpeta */ }
  disco = { at: Date.now(), libre };
  return libre;
}

/**
 * Cuántos trozos de una pista están guardados de verdad (0 si no consta o si el archivo no cuadra con lo
 * apuntado). Solo mira: no registra ni toca nada, así vale para sesiones viejas.
 */
function trozosGuardados(s, trackId) {
  const pista = s && Object.hasOwn(s.tracks, trackId) ? s.tracks[trackId] : null;
  if (!pista) return 0;
  try {
    const p = JSON.parse(fs.readFileSync(path.join(s.dir, `.${pista.file}.seq`), 'utf8'));
    const tam = fs.statSync(path.join(s.dir, pista.file)).size;
    return Number.isInteger(p.nextSeq) && tam >= (pista.format === 'wav' ? 44 : 0) + p.bytes ? p.nextSeq : 0;
  } catch { return 0; }
}

// ---------------------------------------------------------------- utilidades HTTP
function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, limit = MAX_CHUNK) {
  return new Promise((resolve, reject) => {
    const parts = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Demasiado grande'), { status: 413 })); req.destroy(); return; }
      parts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const b = await readBody(req, 1024 * 1024);
  try { return JSON.parse(b.toString('utf8') || '{}'); } catch { throw Object.assign(new Error('JSON no válido'), { status: 400 }); }
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.sh': 'text/plain; charset=utf-8',
};

/**
 * Sirve un archivo dentro de baseDir evitando salir de él. `download`: true para descargarlo, o el
 * nombre con el que debe llegar a Descargas.
 */
function serveFile(req, res, baseDir, relPath, download) {
  const file = path.resolve(baseDir, '.' + path.posix.normalize('/' + relPath));
  if (!file.startsWith(baseDir + path.sep) && file !== baseDir) return json(res, 403, { error: 'Prohibido' });
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return json(res, 404, { error: 'No encontrado' });
    const headers = { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Content-Length': st.size };
    if (download) headers['Content-Disposition'] = `attachment; filename="${typeof download === 'string' ? download : path.basename(file)}"`;
    else headers['Cache-Control'] = 'no-cache';
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

// ---------------------------------------------------------------- rutas
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);

  // Las grabaciones solo se ven desde este mismo PC.
  const privateRoute = parts[0] === 'grabaciones' || parts[0] === 'grabaciones.html' || (parts[0] === 'api' && parts[1] === 'sessions');
  if (privateRoute && !isLocalRequest(req)) return forbidden(res, 'Las grabaciones solo se pueden ver desde el PC del estudio.');

  if (parts[0] !== 'api') {
    // Al descargar, el nombre lleva la sesión (2026-10-10_21-30-05_dj_camara.mp4): si se bajan varias
    // sesiones a la misma carpeta no se confunden, y el editor sabe de qué sesión es cada archivo.
    if (parts[0] === 'grabaciones') {
      const nombre = parts.length === 4 ? `${parts[2]}_${parts[3]}` : true;
      return serveFile(req, res, REC_DIR, parts.slice(1).join('/'), nombre);
    }
    return serveFile(req, res, PUBLIC_DIR, parts.length ? parts.join('/') : 'index.html', false);
  }

  // GET /api/time — reloj del servidor en ms con decimales
  if (parts[1] === 'time') return json(res, 200, { now: now() });

  if (parts[1] === 'config') {
    // La clave solo se entrega en el PC del estudio (para construir el enlace de invitación).
    const accessKey = isLocalRequest(req) ? ACCESS_KEY : undefined;
    return json(res, 200, { iceServers: await iceServers(), turn: hasTurn(), publicUrl, accessKey, discoLibre: await discoLibre() });
  }

  // /api/rooms/:room/...
  if (parts[1] === 'rooms' && parts[2]) {
    const roomName = slug(parts[2], 'sala');
    const room = getRoom(roomName);
    const action = parts[3];

    // Estado de la grabación de la sala. Las páginas lo consultan cada pocos segundos por si se
    // perdieron la orden de grabar o de parar (un corte de su conexión justo en ese momento).
    if (action === 'sesion' && req.method === 'GET') return json(res, 200, { session: room.session, now: now(), discoLibre: await discoLibre() });

    if (action === 'signal' && req.method === 'POST') {
      const msg = await readJson(req);
      const to = room.peers.get(msg.to);
      if (!to) return json(res, 404, { error: 'Destino no conectado' });
      // Si el destino está ausente (reconectando) el mensaje se pierde: se anota, no es un error.
      if (!send(to, 'signal', { from: msg.from, data: msg.data })) {
        slog('senal-no-entregada', { sala: roomName, de: msg.from, para: msg.to, motivo: 'ausente' });
        return json(res, 200, { ok: true, entregado: false });
      }
      return json(res, 200, { ok: true, entregado: true });
    }

    // Registro enviado por las páginas (conexión, errores, latidos): se guarda junto al del servidor.
    if (action === 'log' && req.method === 'POST') {
      const msg = await readJson(req);
      const quien = slug(msg.nombre || msg.peer, 'anonimo');
      const eventos = Array.isArray(msg.eventos) ? msg.eventos.slice(0, 200) : [];
      for (const e of eventos) {
        if (!e || typeof e !== 'object') continue;
        const datos = { peer: msg.peer, hora_cliente: e.hora };
        for (const [k, v] of Object.entries(e.d || {})) {
          if (/^[a-z0-9_]{1,30}$/i.test(k) && ['string', 'number', 'boolean'].includes(typeof v)) datos[k] = v;
        }
        registro.escribir(`cliente:${quien}`, String(e.ev || 'evento').replace(/[^a-z0-9_.-]/gi, '_').slice(0, 40), datos);
      }
      return json(res, 200, { ok: true, n: eventos.length });
    }

    // El guion compartido: los temas y las notas del episodio.
    if (action === 'guion') {
      const dir = path.join(REC_DIR, roomName);
      if (req.method === 'GET') return json(res, 200, GUION.leer(dir));
      const msg = await readJson(req);
      const g = GUION.guardar(dir, msg);
      if (!g) return json(res, 409, { error: 'La otra persona lo cambió antes', guion: GUION.leer(dir) });
      broadcast(room, 'guion', { de: msg.from, guion: g });
      return json(res, 200, g);
    }

    // Cómo quedó una grabación ya parada: la página lo pregunta hasta que está todo subido y revisado.
    if (action === 'revision' && req.method === 'GET') {
      const s = loadSession(roomName, url.searchParams.get('session'));
      if (!s) return json(res, 404, { error: 'Sesión desconocida' });
      if (room.session?.recording && room.session.id === s.id) return json(res, 409, { error: 'Aún se está grabando' });
      const faltan = REV.pendientes(s, conectados(roomName));
      const r = faltan.length || (s.stopAt && now() < s.stopAt + 3000) ? { estado: 'esperando', faltan } : await revision(s);
      return json(res, 200, { ...r, sesion: s.id, prueba: !!s.prueba, segundos: s.stopAt ? Math.round((s.stopAt - s.startAt) / 1000) : null, despues: despues.estado(s) });
    }

    if (action === 'status' && req.method === 'POST') {
      const msg = await readJson(req);
      broadcast(room, 'status', { from: msg.from, status: msg.status }, msg.from);
      return json(res, 200, { ok: true });
    }

    if (action === 'record' && req.method === 'POST') {
      const msg = await readJson(req);
      if (msg.action === 'start') {
        if (room.session?.recording) return json(res, 409, { error: 'Ya se está grabando' });
        const prueba = msg.prueba === true;
        const t = now();
        const id = sessionIdFromDate(new Date(t));
        const dir = sessionDir(roomName, id);
        fs.mkdirSync(dir, { recursive: true });
        // Margen para que la orden llegue a todos (también por internet); la "claqueta" (pitido) suena 1 s después del arranque.
        const startAt = t + 3000;
        const s = {
          room: roomName, id, dir, createdAt: new Date(t).toISOString(), startAt, beepAt: startAt + 1000,
          participants: Object.fromEntries(peerList(room).map((p) => [p.id, { name: p.name, device: p.device }])),
          tracks: {}, ...(prueba ? { prueba: true } : {}),
        };
        sessions.set(`${roomName}/${id}`, s);
        saveSession(s);
        room.session = { id, startAt, beepAt: s.beepAt, recording: true, ...(prueba ? { prueba: true } : {}) };
        slog('grabacion-inicio', { sala: roomName, sesion: id, prueba: prueba || undefined, personas: peerList(room).map((p) => p.name).join(',') });
        broadcast(room, 'record-start', room.session);
        // La orden de parar lleva 2,5 s de margen: así dura lo previsto.
        if (prueba) setTimeout(() => { if (room.session?.id === id) pararGrabacion(roomName, room, 'prueba'); }, startAt + PRUEBA_MS - 2500 - t).unref();
        return json(res, 200, room.session);
      }
      if (msg.action === 'stop') {
        const parada = pararGrabacion(roomName, room, msg.from);
        return parada ? json(res, 200, parada) : json(res, 409, { error: 'No se está grabando' });
      }
      return json(res, 400, { error: 'Acción desconocida' });
    }

    // Marcas puestas mientras se graba: «✂ cortar» es un tramo (se abre y se cierra, lo puede cerrar
    // cualquiera de los dos) y «★ bueno» un instante (lo bueno es lo de justo antes). Quedan en
    // session.json con la hora del servidor; el editor las convierte en propuestas de corte y en guías.
    if (action === 'marca' && req.method === 'POST') {
      const msg = await readJson(req);
      const sesion = room.session;
      const s = sesion?.recording ? sessions.get(`${roomName}/${sesion.id}`) : null;
      if (!s) return json(res, 409, { error: 'Solo se puede marcar mientras se graba' });
      const t = now();
      // La hora la pone la página con su reloj sincronizado (el aviso puede llegar con retraso); si no cuadra, la de ahora.
      const hora = Math.round(Number.isFinite(msg.hora) && msg.hora >= s.startAt - 5000 && msg.hora <= t + 5000 ? msg.hora : t);
      const quien = {
        nombre: room.peers.get(msg.from)?.name || s.participants[msg.from]?.name || 'alguien',
        persona: s.participants[msg.from]?.label || null,
      };
      s.marcas = s.marcas || [];
      let marca;
      if (msg.tipo === 'bueno') {
        marca = { tipo: 'bueno', hora, ...quien };
        s.marcas.push(marca);
      } else if (msg.tipo === 'texto') {
        // Dos palabras para una ★ ya puesta (se reconoce por su hora).
        marca = s.marcas.find((m) => m.tipo === 'bueno' && m.hora === msg.hora);
        if (!marca) return json(res, 404, { error: 'No encuentro esa marca' });
        marca.texto = String(msg.texto || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      } else if (msg.tipo === 'tema') {
        // Empieza un tema del guion: el editor lo propone como capítulo.
        const texto = String(msg.texto || '').replace(/\s+/g, ' ').trim().slice(0, 120);
        if (!texto) return json(res, 400, { error: 'Falta el tema' });
        if (temasDe(s).includes(texto)) return json(res, 200, { ok: true, session: sesion });   // los dos a la vez
        marca = { tipo: 'tema', hora, texto, ...quien };
        s.marcas.push(marca);
        room.session = { ...sesion, temas: temasDe(s) };
      } else if (msg.tipo === 'corte') {
        const abierta = s.marcas.find((m) => m.tipo === 'corte' && m.fin == null);
        // Se pide abrir o cerrar (no «cambiar»): si los dos pulsan a la vez, no se abre y se cierra en el acto.
        if (msg.accion === 'cerrar' ? !abierta : abierta) return json(res, 200, { ok: true, session: sesion });
        if (abierta) {
          abierta.fin = Math.max(hora, abierta.inicio);
          abierta.cierra = quien.nombre;
          marca = abierta;
        } else {
          marca = { tipo: 'corte', inicio: hora, fin: null, ...quien };
          s.marcas.push(marca);
        }
        room.session = { ...sesion, corteAbierto: marca.fin == null ? { inicio: marca.inicio, nombre: marca.nombre } : null };
      } else {
        return json(res, 400, { error: 'Tipo de marca desconocido' });
      }
      saveSession(s);
      slog('marca', {
        sala: roomName, sesion: s.id, tipo: marca.tipo, nombre: quien.nombre,
        segundo: Math.round(((marca.fin ?? marca.inicio ?? marca.hora) - s.startAt) / 100) / 10,
        ...(marca.tipo === 'corte' ? { estado: marca.fin == null ? 'abierto' : 'cerrado' } : {}),
      });
      broadcast(room, 'marca', { de: msg.from, marca, session: room.session });
      return json(res, 200, { ok: true, marca, session: room.session });
    }
    return json(res, 404, { error: 'Ruta desconocida' });
  }

  // POST /api/tracks — registra una pista (archivo) de una sesión
  if (parts[1] === 'tracks' && req.method === 'POST' && !parts[2]) {
    const m = await readJson(req);
    const s = loadSession(slug(m.room, 'sala'), String(m.session || ''));
    if (!s) return json(res, 404, { error: 'Sesión desconocida' });
    const pid = slug(m.participant, 'p');
    // Etiqueta única por persona para los nombres de archivo.
    const part = s.participants[pid] || (s.participants[pid] = { name: m.name || 'Invitado', device: m.device || '' });
    // Una página que se cerró en plena grabación y vuelve a entrar para seguir: sus archivos son un tramo nuevo de la
    // misma sesión. Se anota de quién continúa para poder juntarlos después.
    if (m.retomada && !part.retomada) {
      part.retomada = true;
      const previa = Object.entries(s.participants).find(([otro, p]) => otro !== pid && p.name === part.name && p.label);
      if (previa) part.retomaDe = previa[1].label;
      slog('grabacion-retomada', { sala: s.room, sesion: s.id, nombre: part.name, retoma_de: part.retomaDe });
    }
    // Una página que no recibió la orden de grabar (se cortó su conexión justo entonces, o entró con la
    // grabación ya en marcha) y se unió después: sus pistas no llevan pitido de inicio.
    if (m.tarde && !part.tarde) {
      part.tarde = true;
      slog('grabacion-tarde', { sala: s.room, sesion: s.id, nombre: part.name });
    }
    // Con qué micro y cámara grabó (el nombre que da el navegador): así se sabe al editar si fue, p. ej., el de la webcam.
    for (const [campo, valor] of [['micro', m.micro], ['camara', m.camara]]) {
      if (typeof valor === 'string' && valor.trim() && !part[campo]) part[campo] = valor.trim().slice(0, 120);
    }
    if (!part.label) {
      const base = slug(part.name, 'persona');
      const used = new Set(Object.values(s.participants).map((p) => p.label).filter(Boolean));
      let label = base; let i = 2;
      while (used.has(label)) label = `${base}-${i++}`;
      part.label = label;
    }
    const kind = ['camara', 'audio', 'llamada'].includes(m.kind) ? m.kind : 'otro';
    const trackId = `${pid}-${kind}`;
    const key = `${s.room}/${s.id}/${trackId}`;
    const ext = m.kind === 'audio' && m.format === 'wav' ? 'wav' : extFromMime(m.mime);
    const fileName = `${part.label}_${kind}.${ext}`;
    const file = path.join(s.dir, fileName);
    const progressFile = path.join(s.dir, `.${fileName}.seq`);
    let t = tracks.get(key);
    if (s.tracks[trackId] && s.tracks[trackId].file !== fileName) {
      return json(res, 409, { error: 'Cambió el formato de la pista. Conservá la copia local.' });
    }
    if (!t && fs.existsSync(file) && fs.existsSync(progressFile)) {
      // El servidor se reinició a mitad de grabación: se continúa donde se quedó.
      const p = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
      t = { file, progressFile, nextSeq: p.nextSeq, bytes: p.bytes, ext };
      // Si se cayó justo entre guardar un trozo y apuntarlo, ese trozo está de más en el archivo y va a
      // llegar otra vez: se quita para que no quede duplicado.
      const esperado = cabecera(t) + p.bytes;
      const tam = fs.statSync(file).size;
      if (!Number.isSafeInteger(p.bytes) || p.bytes < 0 || !Number.isSafeInteger(p.nextSeq) || p.nextSeq < 0 ||
          tam < esperado || (s.tracks[trackId]?.complete && tam !== esperado)) {
        return json(res, 409, { error: 'El archivo no coincide con el progreso guardado. Conservá la copia local.' });
      }
      if (tam > esperado) {
        slog('pista-recortada', { sala: s.room, sesion: s.id, archivo: fileName, sobraban_bytes: tam - esperado });
        fs.truncateSync(file, esperado);
      }
      tracks.set(key, t);
    }
    if (!t) {
      if (fs.existsSync(progressFile) || s.tracks[trackId]?.complete ||
          (fs.existsSync(file) && fs.statSync(file).size > (ext === 'wav' ? 44 : 0))) {
        return json(res, 409, { error: 'Falta el archivo o su registro de progreso. Se conserva lo existente.' });
      }
      if (ext === 'wav') fs.writeFileSync(file, wavHeader(m.sampleRate || 48000, m.channels || 1, 0));
      else fs.writeFileSync(file, Buffer.alloc(0));
      t = { file, progressFile, nextSeq: 0, bytes: 0, ext };
      tracks.set(key, t);
    }
    if (s.tracks[trackId]?.complete) {
      t.closed = true;
      return json(res, 200, { track: trackId, file: fileName, nextSeq: t.nextSeq, bytes: t.bytes });
    }
    s.tracks[trackId] = {
      ...(s.tracks[trackId] || {}),
      participant: pid, kind, file: fileName, mime: m.mime || '', format: ext,
      sampleRate: m.sampleRate || null, channels: m.channels || null,
      width: m.width || null, height: m.height || null, frameRate: m.frameRate || null,
      complete: false,
    };
    saveSession(s);
    return json(res, 200, { track: trackId, file: fileName, nextSeq: t.nextSeq, bytes: t.bytes });
  }

  // PUT /api/upload?room&session&track&seq — un trozo de grabación (en orden)
  if (parts[1] === 'upload' && (req.method === 'PUT' || req.method === 'POST')) {
    const room = slug(url.searchParams.get('room'), 'sala');
    const key = `${room}/${url.searchParams.get('session')}/${url.searchParams.get('track')}`;
    const t = tracks.get(key);
    if (!t) { req.resume(); return json(res, 404, { error: 'Pista desconocida' }); }
    const seq = Number(url.searchParams.get('seq'));
    const decision = chunkDecision(t.nextSeq, seq);
    if (decision === 'invalid') { req.resume(); return json(res, 400, { error: 'seq no válido' }); }
    if (decision === 'gap') { req.resume(); return json(res, 409, { error: 'Falta un trozo anterior', expected: t.nextSeq }); }
    const body = await readBody(req);
    if (!body.length) return json(res, 400, { error: 'Trozo vacío' });
    if (decision === 'duplicate') return json(res, 200, { ok: true, duplicate: true, nextSeq: t.nextSeq });
    // Serializa escrituras de la misma pista. La decisión se vuelve a tomar dentro: mientras llegaba
    // este cuerpo pudo llegar y guardarse el mismo trozo por otro envío (dos pestañas, un reintento),
    // y añadirlo otra vez lo duplicaría y desplazaría todo lo que viene detrás.
    // Un fallo al escribir no bloquea la pista: el siguiente envío vuelve a intentarlo.
    // El trozo solo se confirma cuando está en el archivo Y apuntado en el progreso: confirmado sin apuntar,
    // tras un reinicio se quitaría del archivo (ver «pista-recortada») y la página ya lo habría borrado.
    const turno = (t.writing || Promise.resolve()).catch(() => {}).then(async () => {
      const ahora = chunkDecision(t.nextSeq, seq);
      if (ahora !== 'append') return ahora;
      if (t.closed) return 'closed';
      const antes = cabecera(t) + t.bytes;
      if ((await fs.promises.stat(t.file)).size < antes) return 'short';
      const progreso = { nextSeq: t.nextSeq + 1, bytes: t.bytes + body.length };
      try {
        // Si un fallo anterior dejó algo de más y no se pudo quitar, se quita ahora (si no, quedaría repetido).
        if ((await fs.promises.stat(t.file)).size > antes) await fs.promises.truncate(t.file, antes);
        await fs.promises.appendFile(t.file, body);
        // El WAV vale en todo momento, aunque la página muera antes de cerrarlo.
        if (t.ext === 'wav') fixWavHeader(t.file);
        await guardarProgreso(t.progressFile, progreso);
      } catch (err) {
        // Lo que se llegara a escribir de este trozo se quita: el reintento lo manda entero.
        await fs.promises.truncate(t.file, antes).catch(() => {});
        if (t.ext === 'wav') { try { fixWavHeader(t.file); } catch { /* lo arregla el siguiente trozo */ } }
        slog('trozo-no-guardado', { archivo: path.basename(t.file), seq, error: err.code || err.message });
        throw err;
      }
      t.nextSeq = progreso.nextSeq; t.bytes = progreso.bytes;
      return 'append';
    });
    t.writing = turno;
    const hecho = await turno;
    if (hecho === 'closed' || hecho === 'short') return json(res, 409, { error: 'Pista cerrada o truncada. Conservá la copia local.' });
    if (hecho === 'duplicate') return json(res, 200, { ok: true, duplicate: true, nextSeq: t.nextSeq });
    if (hecho === 'gap') return json(res, 409, { error: 'Falta un trozo anterior', expected: t.nextSeq });
    return json(res, 200, { ok: true, nextSeq: t.nextSeq, bytes: t.bytes });
  }

  // GET /api/tracks/guardado — para que la página borre de su almacén lo que ya está entero aquí.
  if (parts[1] === 'tracks' && parts[2] === 'guardado' && req.method === 'GET') {
    const s = loadSession(slug(url.searchParams.get('room'), 'sala'), url.searchParams.get('session'));
    return json(res, 200, { trozos: trozosGuardados(s, url.searchParams.get('track')) });
  }

  // POST /api/tracks/start — hora a la que empezó de verdad una pista. Se manda en cuanto se sabe (y no
  // solo al cerrarla) para que quede aunque la página muera: el editor la usa para situar los tramos.
  if (parts[1] === 'tracks' && parts[2] === 'start' && req.method === 'POST') {
    const m = await readJson(req);
    const s = loadSession(slug(m.room, 'sala'), String(m.session || ''));
    if (!s || !s.tracks[m.track]) return json(res, 404, { error: 'Pista desconocida' });
    if (Number.isFinite(m.startedAtServer) && !s.tracks[m.track].complete) {
      s.tracks[m.track].startedAtServer = m.startedAtServer;
      saveSession(s);
    }
    return json(res, 200, { ok: true });
  }

  // POST /api/tracks/finish — cierra una pista y guarda sus tiempos para sincronizar
  if (parts[1] === 'tracks' && parts[2] === 'finish' && req.method === 'POST') {
    const m = await readJson(req);
    const s = loadSession(slug(m.room, 'sala'), String(m.session || ''));
    if (!s || !s.tracks[m.track]) return json(res, 404, { error: 'Pista desconocida' });
    const t = tracks.get(`${s.room}/${s.id}/${m.track}`);
    // Después de reiniciar, el registro reconstruye la pista desde su .seq.
    if (!t) return json(res, 404, { error: 'Hay que volver a registrar la pista' });
    if (!Number.isSafeInteger(m.chunks) || m.chunks <= 0) return json(res, 400, { error: 'No hay fragmentos válidos' });
    // Esperar también a los envíos que hayan entrado durante la espera.
    let turno;
    do {
      turno = t.writing;
      if (turno) await turno.catch(() => {});
    } while (turno !== t.writing);
    if (t.nextSeq < m.chunks) return json(res, 409, { error: 'Faltan trozos', expected: t.nextSeq });
    const bytes = fs.statSync(t.file).size;
    const progreso = JSON.parse(fs.readFileSync(t.progressFile, 'utf8'));
    if (t.nextSeq !== m.chunks || progreso.nextSeq !== t.nextSeq || progreso.bytes !== t.bytes ||
        bytes !== cabecera(t) + t.bytes || (m.bytesTotal !== undefined && m.bytesTotal !== t.bytes)) {
      return json(res, 409, { error: 'No coinciden los fragmentos o el tamaño. Conservá la copia local.' });
    }
    if (t.closed) return json(res, 200, { ok: true, track: s.tracks[m.track] });
    if (t.ext === 'wav') fixWavHeader(t.file);
    const previa = s.tracks[m.track];
    s.tracks[m.track] = {
      ...previa,
      complete: true,
      chunks: m.chunks,
      bytes,
      startedAtServer: m.startedAtServer ?? s.tracks[m.track].startedAtServer ?? null,
      endedAtServer: m.endedAtServer ?? null,
      beepOffsetSec: m.beepOffsetSec ?? null,
      endBeepOffsetSec: m.endBeepOffsetSec ?? null,
      clockRttMs: m.clockRttMs ?? null,
      userAgent: String(m.userAgent || '').slice(0, 300),
    };
    try { saveSession(s); } catch (err) { s.tracks[m.track] = previa; throw err; }
    t.closed = true;
    // Si ya se había copiado, hay algo nuevo que copiar.
    const enMarcha = rooms.get(s.room)?.session;
    if (!(enMarcha?.recording && enMarcha.id === s.id)) despues.anotar(s);
    return json(res, 200, { ok: true, track: s.tracks[m.track] });
  }

  // GET /api/sessions — lista de grabaciones guardadas
  if (parts[1] === 'sessions' && req.method === 'GET') {
    const list = [];
    if (fs.existsSync(REC_DIR)) {
      for (const room of fs.readdirSync(REC_DIR)) {
        const roomDir = path.join(REC_DIR, room);
        if (!fs.statSync(roomDir).isDirectory()) continue;
        for (const id of fs.readdirSync(roomDir)) {
          const s = loadSession(room, id);
          if (!s) continue;
          const files = fs.readdirSync(s.dir).filter((f) => !f.startsWith('.'))
            .map((f) => ({ name: f, bytes: fs.statSync(path.join(s.dir, f)).size, url: `/grabaciones/${encodeURIComponent(room)}/${encodeURIComponent(id)}/${encodeURIComponent(f)}` }));
          list.push({ room, id, prueba: !!s.prueba, createdAt: s.createdAt, startAt: s.startAt, beepAt: s.beepAt, participants: s.participants, tracks: s.tracks, files });
        }
      }
    }
    list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return json(res, 200, list);
  }

  return json(res, 404, { error: 'Ruta desconocida' });
}

// ---------------------------------------------------------------- WebSocket de la sala
// ws(s)://…/api/rooms/:room/ws?peer=&name=&device=  → eventos del servidor en JSON {event, data}
function attachSignaling(server, { requireKey = false } = {}) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    const m = /^\/api\/rooms\/([^/]+)\/ws$/.exec(url.pathname);
    if (requireKey) req.viaPublic = true;
    if (!m || (requireKey ? !hasValidKey(req, url) : !esDeEstePc(req))) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => onPeerSocket(ws, decodeURIComponent(m[1]), url.searchParams, req));
  });
  const ping = setInterval(() => {
    for (const ws of wss.clients) {
      // Una conexión solo se da por muerta tras varios pings sin respuesta seguidos: un iPad que tarda en
      // contestar un momento (pantalla, wifi) no debe tirar la sala.
      if ((ws.sinRespuesta || 0) >= PINGS_SIN_RESPUESTA) {
        slog('ping-sin-respuesta', { peer: ws.etiqueta, pings: ws.sinRespuesta });
        ws.terminate();
        continue;
      }
      ws.sinRespuesta = (ws.sinRespuesta || 0) + 1;
      ws.ping();
    }
  }, 15000);
  ping.unref?.();
  server.on('close', () => clearInterval(ping));
  return wss;
}

function onPeerSocket(ws, rawRoom, params, req) {
  const roomName = slug(rawRoom, 'sala');
  const room = getRoom(roomName);
  const id = slug(params.get('peer'), '');
  ws.sinRespuesta = 0;
  ws.on('pong', () => { ws.sinRespuesta = 0; });
  if (!id) { ws.close(4000, 'Falta peer'); return; }
  const name = String(params.get('name') || 'Invitado').slice(0, 40);
  const device = String(params.get('device') || '').slice(0, 40);
  ws.etiqueta = `${name}/${id}`;
  const existing = room.peers.get(id);
  // Quien se había caído y no volvió sigue ocupando su sitio hasta que acabe su gracia. Si llega alguien
  // nuevo (p. ej. la misma persona con la pestaña recargada, que trae otro identificador) se libera ese sitio.
  if (!existing) liberarAusentes(room, roomName, name, device);
  if (!existing && room.peers.size >= MAX_PEERS) {
    ws.send(JSON.stringify({ event: 'room-full', data: { error: 'La sala está llena (máximo 2 personas)' } }));
    ws.close(4009, 'Sala llena');
    return;
  }
  let peer = existing;
  let volvio = false;
  if (existing) {
    // Es la misma página que reconecta (mismo identificador): vuelve a su sitio sin cambiar nada más.
    if (existing.timer) { clearTimeout(existing.timer); existing.timer = null; }
    volvio = !!existing.ausente;
    const anterior = existing.ws;
    Object.assign(existing, { ws, ausente: false, name, device, desde: Date.now() });
    if (anterior && anterior !== ws) anterior.close(4001, 'Reemplazado');
    slog(volvio ? 'ws-reconectado' : 'ws-reemplazado', { sala: roomName, peer: id, nombre: name, ausente_s: existing.ausenteDesde ? (Date.now() - existing.ausenteDesde) / 1000 : undefined });
  } else {
    peer = { id, name, device, ws, timer: null, ausente: false, desde: Date.now() };
    room.peers.set(id, peer);
    slog('ws-abierto', { sala: roomName, peer: id, nombre: name, dispositivo: device, ua: req.headers['user-agent'] });
  }
  // Quien abre la sala en este mismo PC recibe el enlace de invitación ya copiado en el portapapeles.
  // Solo al entrar, no en cada reconexión: pisaría lo que haya copiado mientras tanto.
  const inviteCopied = !existing && room.peers.size === 1 && isLocalRequest(req) && publicUrl
    ? copyToClipboard(inviteLink(roomName)) : false;
  send(peer, 'welcome', { id, room: roomName, peers: peerList(room).filter((p) => p.id !== id), session: room.session, inviteCopied, volvio });
  broadcast(room, 'peer-joined', { id, name: peer.name, device: peer.device, volvio }, id);
  ws.on('close', (code, reason) => {
    if (peer.ws !== ws) return;           // ya lo ha reemplazado otra conexión suya
    const limpio = code === 1000 || code === 1005;
    slog('ws-cerrado', { sala: roomName, peer: id, nombre: peer.name, codigo: code, motivo: reason?.toString(), conectado_s: (Date.now() - peer.desde) / 1000 });
    peer.ws = null;
    const espera = limpio ? 0 : (code === 1001 ? graciaLimpiaMs() : graciaMs());
    const salir = () => {
      if (room.peers.get(id) !== peer) return;
      room.peers.delete(id);
      slog('peer-salio', { sala: roomName, peer: id, nombre: peer.name });
      broadcast(room, 'peer-left', { id });
      if (!room.peers.size && !room.session?.recording) rooms.delete(roomName);
    };
    if (!espera) { salir(); return; }
    peer.ausente = true;
    peer.ausenteDesde = Date.now();
    // Se avisa a la otra persona, pero la llamada no se cuelga: puede que solo haya sido el canal de la sala.
    broadcast(room, 'peer-away', { id, graciaMs: espera });
    slog('peer-ausente', { sala: roomName, peer: id, nombre: peer.name, gracia_s: espera / 1000 });
    peer.timer = setTimeout(salir, espera);
    peer.timer.unref?.();
  });
}

/** Libera los sitios de personas ausentes que no han vuelto, para dejar entrar a quien llega. */
function liberarAusentes(room, roomName, name, device) {
  const fuera = (p, motivo) => {
    clearTimeout(p.timer);
    room.peers.delete(p.id);
    slog('peer-reemplazado', { sala: roomName, peer: p.id, nombre: p.name, motivo });
    broadcast(room, 'peer-left', { id: p.id });
  };
  for (const p of [...room.peers.values()]) if (p.ausente && p.name === name && p.device === device) fuera(p, 'misma persona vuelve con otra página');
  for (const p of [...room.peers.values()]) if (p.ausente && room.peers.size >= MAX_PEERS) fuera(p, 'sala llena');
}

/** Conexión hecha desde este mismo PC (no a través de un túnel ni de la red local). */
function isLocalRequest(req) {
  if (!req || req.viaPublic || req.socket.localPort === PUBLIC_PORT) return false;
  const h = req.headers;
  if (h['cf-connecting-ip'] || h['x-forwarded-for'] || h['tailscale-funnel-request'] || h['x-forwarded-host']) return false;
  const ip = req.socket.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

// ---------------------------------------------------------------- clave de acceso
/** Clave secreta que debe llevar el enlace público. Se genera una vez y se guarda en .env. */
function ensureAccessKey() {
  if (process.env.CLAVE_ACCESO) return process.env.CLAVE_ACCESO.trim();
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
  const bytes = require('crypto').randomBytes(12);
  const key = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
  if (require.main === module) {
    try {
      const prev = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8') : '';
      fs.writeFileSync(ENV_FILE, `${prev}${prev && !prev.endsWith('\n') ? '\n' : ''}\n# Clave secreta del enlace público (cámbiala para invalidar enlaces antiguos)\nCLAVE_ACCESO=${key}\n`);
    } catch (err) { console.warn(`⚠  No se pudo guardar la clave en .env: ${err.message}`); }
  }
  process.env.CLAVE_ACCESO = key;
  return key;
}

function cookieValue(req, name) {
  const m = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(req.headers.cookie || '');
  return m ? decodeURIComponent(m[1]) : '';
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && require('crypto').timingSafeEqual(x, y);
}

function hasValidKey(req, url) {
  return safeEqual(url.searchParams.get('k') || '', ACCESS_KEY) || safeEqual(cookieValue(req, 'estudio_k'), ACCESS_KEY);
}

function forbidden(res, msg) {
  res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Estudio</title><body style="font:16px system-ui;background:#111318;color:#eceef3;display:grid;place-items:center;min-height:90vh;text-align:center">
<div><h1 style="font-size:20px">🔒 Acceso restringido</h1><p>${msg}</p></div></body>`);
}

/** Peticiones que llegan por el túnel público: exigen la clave y nunca dan acceso a las grabaciones. */
function onPublicRequest(req, res) {
  req.viaPublic = true;
  const url = new URL(req.url, 'http://x');
  if (!hasValidKey(req, url)) {
    return forbidden(res, 'Este enlace no es válido o está incompleto. Pide el enlace de invitación completo a quien te invitó.');
  }
  if (url.searchParams.get('k')) {
    // Se recuerda la clave para el resto de peticiones de la página (vídeo, subidas, sala).
    res.setHeader('Set-Cookie', `estudio_k=${encodeURIComponent(ACCESS_KEY)}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`);
  }
  return onRequest(req, res);
}

/** Copia texto al portapapeles del PC (Windows y Mac). Devuelve true si lo intentó. */
function copyToClipboard(text) {
  const cmd = process.platform === 'win32' ? 'clip' : process.platform === 'darwin' ? 'pbcopy' : null;
  if (!cmd) return false;
  try {
    const p = require('child_process').spawn(cmd, [], { stdio: ['pipe', 'ignore', 'ignore'] });
    p.on('error', () => {});
    p.stdin.end(text);
    console.log(`   📋 Enlace de invitación copiado: ${text}`);
    return true;
  } catch { return false; }
}

function inviteLink(room) {
  return `${publicUrl}/?sala=${encodeURIComponent(room)}&k=${encodeURIComponent(ACCESS_KEY)}`;
}

/*
 * El puerto del propio PC no pide clave, así que solo vale abierto como localhost: otra web abierta en el PC no
 * debe poder mandarle órdenes (Origin ajeno) ni llegar con un dominio que apunte a 127.0.0.1 (Host ajeno).
 */
function esDeEstePc(req) {
  const local = (h) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(h || '');
  if (!local(req.headers.host)) return false;
  if (!req.headers.origin) return true;
  try { return local(new URL(req.headers.origin).host); } catch { return false; }
}

function onRequest(req, res) {
  if (!req.viaPublic && !esDeEstePc(req)) return forbidden(res, 'El estudio de este PC solo se abre como http://localhost.');
  handle(req, res).catch((err) => {
    if (!res.headersSent) json(res, err.status || 500, { error: err.message });
    else res.end();
    if (!err.status) console.error(err);
  });
}

// ---------------------------------------------------------------- arranque
/** Abre un túnel HTTPS público de Cloudflare (sin cuenta) hacia el servidor local. */
async function startTunnel() {
  let cf;
  try { cf = require('cloudflared'); } catch {
    console.error('✗ Falta el componente del túnel. Ejecuta «npm install» y vuelve a probar.');
    return;
  }
  if (!fs.existsSync(cf.bin)) {
    console.log('   Descargando cloudflared (solo la primera vez)…');
    await cf.install(cf.bin);
  }
  const t = cf.Tunnel.quick(`http://localhost:${PUBLIC_PORT}`);
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Cloudflare no respondió en 60 s')), 60000);
    t.once('url', (u) => { clearTimeout(timer); resolve(u); });
    t.once('exit', (code) => { clearTimeout(timer); reject(new Error(`cloudflared terminó (código ${code})`)); });
  });
  publicUrl = url;
  const line = '─'.repeat(url.length + 8);
  console.log(`\n   ┌${line}┐\n   │  🌍  ${url}  │\n   └${line}┘`);
  console.log('   Enlace público (cambia cada vez que arrancas). En este PC usa http://localhost:' + HTTP_PORT + ';');
  console.log('   el enlace de invitación (con su clave) se copia solo al entrar en el estudio.\n');
  if (!hasTurn()) {
    console.log('   Consejo: configura un servidor TURN en .env (ver .env.ejemplo) para que la llamada conecte');
    console.log('   aunque alguna de las redes bloquee las conexiones directas.\n');
  }
  const stop = () => { try { t.stop(); } catch { /* ya parado */ } process.exit(0); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  t.on('exit', (code) => { if (publicUrl === url) { publicUrl = ''; console.error(`⚠  El túnel se cerró (código ${code}). Reinicia con npm run internet.`); } });
}

// ---------------------------------------------------------------- Tailscale Funnel (dirección fija)
function tailscaleExe() {
  const { spawnSync } = require('child_process');
  const candidates = ['tailscale'];
  if (process.platform === 'win32') candidates.push(path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe'));
  if (process.platform === 'darwin') candidates.push('/Applications/Tailscale.app/Contents/MacOS/Tailscale');
  for (const c of candidates) {
    const r = spawnSync(c, ['version'], { encoding: 'utf8' });
    if (!r.error && r.status === 0) return c;
  }
  return null;
}

/** Publica el estudio en https://<pc>.<tailnet>.ts.net mientras esté abierto. */
async function startTailscale() {
  const { spawn, spawnSync } = require('child_process');
  const exe = tailscaleExe();
  if (!exe) throw new Error('Tailscale no está instalado (https://tailscale.com/download). Ver INSTALAR-WINDOWS.md');
  const st = spawnSync(exe, ['status', '--json'], { encoding: 'utf8' });
  let status = {};
  try { status = JSON.parse(st.stdout); } catch { /* sin datos */ }
  if (status.BackendState !== 'Running') throw new Error('Tailscale no está conectado: ábrelo e inicia sesión, y vuelve a probar');
  const dns = String(status.Self?.DNSName || '').replace(/\.$/, '');
  if (!dns) throw new Error('Tailscale no tiene nombre DNS: activa MagicDNS en https://login.tailscale.com/admin/dns');

  // Se ejecuta en primer plano: el enlace solo funciona mientras el estudio está abierto.
  const p = spawn(exe, ['funnel', String(PUBLIC_PORT)], { stdio: ['ignore', 'pipe', 'pipe'] });
  const stop = () => { try { p.kill(); } catch { /* ya parado */ } };
  process.once('exit', stop);
  process.once('SIGINT', () => { stop(); process.exit(0); });
  process.once('SIGTERM', () => { stop(); process.exit(0); });
  await new Promise((resolve, reject) => {
    let opened = false;
    const timer = setTimeout(resolve, 8000);   // sin mensaje claro: se da por activo
    const onData = (d) => {
      const text = d.toString();
      const login = /https:\/\/login\.tailscale\.com\/\S+/.exec(text);
      if (login && !opened) {
        opened = true;
        clearTimeout(timer);
        console.log('\n   Tailscale pide activar Funnel (solo la primera vez). Se abre en el navegador:');
        console.log(`   ${login[0]}`);
        console.log('   Pulsa «Enable» / «Activar» y vuelve aquí; el estudio sigue en cuanto esté activado.\n');
        openBrowser(login[0]);
      }
      if (/available on the internet|Funnel on|Press Ctrl\+C/i.test(text)) { clearTimeout(timer); resolve(); }
      if (/error|not allowed|denied/i.test(text) && !login) console.error(`   tailscale: ${text.trim()}`);
    };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
    p.on('exit', (code) => { clearTimeout(timer); reject(new Error(`tailscale funnel terminó (código ${code})`)); });
  });
  p.removeAllListeners('exit');
  p.on('exit', (code) => { publicUrl = ''; console.error(`⚠  Tailscale Funnel se detuvo (código ${code}). Cierra y vuelve a abrir el estudio.`); });
  publicUrl = `https://${dns}`;
  console.log(`\n   🌍  Dirección fija:  ${publicUrl}`);
  console.log('   El enlace de invitación (con su clave) se copia solo al entrar en el estudio; es siempre el mismo.\n');
}

async function main() {
  fs.mkdirSync(REC_DIR, { recursive: true });
  const httpServer = http.createServer(onRequest);
  attachSignaling(httpServer);
  await new Promise((r) => {
    httpServer.once('error', (err) => {
      if (err.code === 'EADDRINUSE') console.error(`✗ El puerto ${HTTP_PORT} está ocupado: ¿ya tienes el estudio abierto en otra ventana? Ciérralo o usa PORT=8081.`);
      else console.error(err);
      process.exit(1);
    });
    httpServer.listen(HTTP_PORT, '127.0.0.1', r);
  });
  limpiarPruebas();
  // Lo de la última semana que quedara sin copiar (se cerró el estudio antes de acabar) se copia ahora.
  if (COPIA_DIR) {
    for (const sala of fs.readdirSync(REC_DIR)) {
      for (const s of sesionesDeSala(sala)) {
        const hace = Date.now() - (s.stopAt || Date.parse(s.createdAt));
        // Sin parada apuntada puede seguir en marcha (el servidor se reinició grabando): getRoom la recupera.
        if (hace < 7 * 24 * 3600e3 && (s.stopAt || !getRoom(sala).session)) despues.anotar(s);
      }
    }
  }
  setInterval(() => { Promise.resolve(despues.turno()).catch((err) => slog('despues-error', { mensaje: err.message })); }, 5000);
  process.on('exit', () => despues.parar());
  slog('arranque', { pid: process.pid, node: process.version, turn: hasTurn(), grabaciones: REC_DIR, logs: registro.carpeta() });
  // Un error que se escapa también queda anotado (y se muestra), para no perder la pista de por qué cayó el servidor.
  process.on('uncaughtException', (err) => { slog('error-no-capturado', { mensaje: err?.message, pila: String(err?.stack || '').split('\n')[1]?.trim() }); console.error(err); });
  process.on('unhandledRejection', (err) => { slog('promesa-rechazada', { mensaje: err?.message || String(err) }); console.error(err); });
  console.log(`\n🎙  Estudio en marcha. Grabaciones en: ${REC_DIR}`);
  console.log(`   Registro de lo que ocurre: ${registro.carpeta()}\n`);
  console.log(`   En este PC:          http://localhost:${HTTP_PORT}`);
  console.log(`   TURN: ${hasTurn() ? 'configurado ✓' : 'no configurado (opcional, ver .env.ejemplo)'}`);
  console.log(`   Copia de seguridad:  ${COPIA_DIR || 'sin configurar («Elegir copia de seguridad (Windows).bat»)'}`);
  const wantsTailscale = process.argv.includes('--tailscale') || String(process.env.PUBLICO || '').toLowerCase() === 'tailscale';
  const ownTunnel = !!process.env.PUBLIC_URL && !wantsTailscale;   // túnel propio hacia PUBLIC_PORT
  // Servidor solo para los túneles: escucha únicamente en este PC y exige la clave de acceso.
  // Siempre se abre un enlace por internet: es la única forma de que entre la otra persona.
  const publicServer = http.createServer(onPublicRequest);
  attachSignaling(publicServer, { requireKey: true });
  await new Promise((r, j) => { publicServer.once('error', j); publicServer.listen(PUBLIC_PORT, '127.0.0.1', r); })
    .catch((err) => { console.error(`✗ El puerto ${PUBLIC_PORT} está ocupado (${err.code}). Usa PUBLIC_PORT=8091.`); process.exit(1); });
  if (wantsTailscale) {
    console.log('\n   Publicando con Tailscale Funnel…');
    try { await startTailscale(); } catch (err) { console.error(`✗ ${err.message}`); }
  } else if (!ownTunnel) {
    console.log('\n   Abriendo enlace público por internet…');
    try { await startTunnel(); } catch (err) {
      console.error(`✗ No se pudo abrir el túnel: ${err.message}. Comprueba la conexión a internet (o un cortafuegos que bloquee cloudflared) y vuelve a probar.`);
    }
  }
  if (process.argv.includes('--abrir')) openBrowser(`http://localhost:${HTTP_PORT}`);
}

/** Abre el estudio en el navegador predeterminado (para los accesos directos de doble clic). */
function openBrowser(url) {
  const { spawn } = require('child_process');
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    const p = spawn(cmd, args, { stdio: 'ignore', detached: true });
    p.on('error', () => {});
    p.unref();
  } catch { /* sin navegador: se abre a mano */ }
}

if (require.main === module) main();

module.exports = { despues, limpiarPruebas, onRequest, onPublicRequest, attachSignaling, iceServers, hasTurn, ACCESS_KEY, PUBLIC_PORT };
