'use strict';
/*
 * Lo que el PC hace solo cuando acaba una grabación: copiarla a otro disco (COPIA_DIR) y dejar el episodio
 * preparado para editar (`edicion/cli.js preparar`). Nunca mientras se graba: si empieza otra grabación se
 * interrumpe y se repite después (las dos cosas saltan lo que ya estaba hecho).
 */
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { spawn, spawnSync } = require('child_process');

const dentroDe = (hijo, padre) => { const r = path.relative(padre, hijo); return !r || (!r.startsWith('..') && !path.isAbsolute(r)); };

/**
 * Copia una sesión (los archivos visibles) a `destino`. Cada uno se escribe como «.parcial», se comprueba el tamaño y
 * se cambia de nombre. Lo que ya está igual se salta, y una copia más grande que el original no se pisa nunca.
 * Devuelve { copiados, conservados }.
 */
async function copiarSesion(dir, destino, { signal } = {}) {
  await fs.promises.mkdir(destino, { recursive: true });
  const conservados = [];
  const porCopiar = [];
  for (const nombre of (await fs.promises.readdir(dir)).filter((n) => !n.startsWith('.'))) {
    const a = await fs.promises.stat(path.join(dir, nombre));
    if (!a.isFile()) continue;
    const b = await fs.promises.stat(path.join(destino, nombre)).catch(() => null);
    if (nombre !== 'session.json') {
      if (b && b.size === a.size && b.mtimeMs >= a.mtimeMs) continue;
      if (b && b.size > a.size) { conservados.push(nombre); continue; }
    }
    porCopiar.push({ nombre, bytes: a.size });
  }
  const total = porCopiar.reduce((s, f) => s + f.bytes, 0);
  const libre = await fs.promises.statfs(destino).then((d) => d.bavail * d.bsize, () => Infinity);
  if (libre < total + 1e9) throw new Error(`no hay sitio: hacen falta ${(total / 2 ** 30).toFixed(1)} GB y quedan ${(libre / 2 ** 30).toFixed(1)}`);
  for (const f of porCopiar) {
    const parcial = path.join(destino, `.${f.nombre}.parcial`);
    try {
      await pipeline(fs.createReadStream(path.join(dir, f.nombre), { highWaterMark: 4 * 1024 * 1024 }), fs.createWriteStream(parcial), { signal });
      const { size } = await fs.promises.stat(parcial);
      if (size < f.bytes) throw new Error(`${f.nombre} quedó a medias`);
      await fs.promises.rename(parcial, path.join(destino, f.nombre));
    } catch (err) { await fs.promises.rm(parcial, { force: true }).catch(() => {}); throw err; }
  }
  return { copiados: porCopiar.length, conservados };
}

/** Para un proceso y los que haya lanzado (ffmpeg, whisper). */
function pararArbol(p) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else { try { process.kill(-p.pid, 'SIGTERM'); } catch { /* ya terminó */ } }
}

/**
 * Las sesiones que forman el mismo episodio que `id`: de la misma sala, terminadas, de 2 min o más, sin pruebas, y con
 * menos de 6 h entre una y la siguiente. `sesiones`: las de la sala.
 */
function sesionesDelEpisodio(sesiones, id) {
  const buenas = sesiones.filter((s) => !s.prueba && s.stopAt && s.stopAt - s.startAt >= 120000).sort((a, b) => a.startAt - b.startAt);
  const i = buenas.findIndex((s) => s.id === id);
  if (i < 0) return [];
  let desde = i; let hasta = i;
  while (desde > 0 && buenas[desde].startAt - buenas[desde - 1].stopAt < 6 * 3600e3) desde -= 1;
  while (hasta < buenas.length - 1 && buenas[hasta + 1].startAt - buenas[hasta].stopAt < 6 * 3600e3) hasta += 1;
  return buenas.slice(desde, hasta + 1);
}

/**
 * h: { recDir, copiaDir, preparar (bool), cli, logDir, slog, grabando() , faltaSubir(s), sesionesDeSala(sala), salaVacia(sala) }.
 * `anotar(s, {preparar})` apunta una sesión; `turno()` se llama cada pocos segundos.
 */
function crearDespues(h) {
  const cola = new Map();   // `${sala}/${id}` -> { s, copia, error, preparar, reintentar, otraVez }
  const espera = h.esperaMs ?? 10 * 60 * 1000;
  let trabajo = null;       // { tipo, clave, parar }
  const clave = (s) => `${s.room}/${s.id}`;

  function anotar(s, { preparar = false } = {}) {
    if (s.prueba) return;
    const e = cola.get(clave(s)) || { s, copia: 'no', error: '', reintentar: 0, preparar: 'no', otraVez: false };
    cola.set(clave(s), e);
    if (e.copia === 'copiando') e.otraVez = true;   // llegó algo más mientras se copiaba
    else if (h.copiaDir) e.copia = 'pendiente';
    if (h.preparar && preparar && e.preparar === 'no') e.preparar = 'pendiente';
  }

  async function copiar(k, e) {
    const corte = new AbortController();
    trabajo = { tipo: 'copia', clave: k, parar: () => corte.abort() };
    e.copia = 'copiando';
    e.otraVez = false;
    try {
      if (dentroDe(path.resolve(h.copiaDir), h.recDir)) throw new Error('COPIA_DIR está dentro de la carpeta de grabaciones: elige otro disco');
      const r = await copiarSesion(e.s.dir, path.join(h.copiaDir, e.s.room, e.s.id), { signal: corte.signal });
      e.copia = e.otraVez ? 'pendiente' : 'hecha';
      e.error = '';
      h.slog('copia-hecha', { sesion: e.s.id, archivos: r.copiados, conservados: r.conservados.join(',') });
    } catch (err) {
      e.copia = corte.signal.aborted ? 'pendiente' : 'error';
      if (!corte.signal.aborted) {
        e.error = err.message;
        e.reintentar = Date.now() + 5 * 60 * 1000;   // el disco externo puede enchufarse después
        h.slog('copia-fallida', { sesion: e.s.id, error: err.message });
      }
    } finally { trabajo = null; }
  }

  function preparar(k, e) {
    const grupo = sesionesDelEpisodio(h.sesionesDeSala(e.s.room), e.s.id);
    if (!grupo.length || grupo.some((s) => Object.values(s.tracks).some((t) => !t.complete))) {
      e.preparar = grupo.length ? 'a mano' : 'no';   // hay algo que decidir: eso lo hace una persona
      h.slog('preparar-no', { sesion: e.s.id, motivo: grupo.length ? 'hay pistas sin terminar de subir' : 'menos de 2 min' });
      return;
    }
    const ids = grupo.map((s) => s.id);
    fs.mkdirSync(h.logDir, { recursive: true });
    const log = fs.openSync(path.join(h.logDir, `preparar-${ids[0]}.log`), 'a');
    const deOtros = [...cola.values()].filter((x) => x.preparar === 'pendiente' && x.s.room === e.s.room && ids.includes(x.s.id));
    const poner = (estado) => { for (const x of deOtros) if (x.preparar === 'preparando') x.preparar = estado; };
    for (const x of deOtros) x.preparar = 'preparando';
    let parado = false;
    let acabado = false;
    const p = spawn(process.execPath, [h.cli, 'preparar', '--sesiones', ids.join(','), '--horas', '48'],
      { stdio: ['ignore', log, log], windowsHide: true, detached: process.platform !== 'win32', env: { ...process.env, GRABACIONES_DIR: h.recDir } });
    fs.closeSync(log);
    try { require('os').setPriority(p.pid, 10); } catch { /* sin permiso: va con la prioridad normal */ }
    h.slog('preparar-inicio', { sesiones: ids.join(',') });
    trabajo = { tipo: 'preparar', clave: k, parar: () => { parado = true; pararArbol(p); } };
    const fin = (codigo) => {
      if (acabado) return;
      acabado = true;
      trabajo = null;
      poner(parado ? 'pendiente' : codigo === 0 ? 'hecho' : 'error');
      h.slog('preparar-fin', { sesiones: ids.join(','), codigo, interrumpido: parado });
    };
    p.on('error', () => fin(-1));
    p.on('exit', fin);
  }

  function turno(ahora = Date.now()) {
    if (h.grabando()) { trabajo?.parar(); return null; }
    if (trabajo) return null;
    for (const [k, e] of cola) {
      if ((e.copia === 'pendiente' || (e.copia === 'error' && ahora > e.reintentar)) && !h.faltaSubir(e.s)) return copiar(k, e);
    }
    for (const [k, e] of cola) {
      if (e.preparar !== 'pendiente' || h.faltaSubir(e.s)) continue;
      // Puede venir otra parte: se espera a que se vayan de la sala o a que pase un rato sin grabar.
      if (h.salaVacia(e.s.room) || ahora - e.s.stopAt > espera) { preparar(k, e); return null; }
    }
    return null;
  }

  return {
    anotar, turno,
    parar: () => trabajo?.parar(),
    estado: (s) => { const e = cola.get(clave(s)); return e ? { copia: e.copia, error: e.error, preparar: e.preparar } : { copia: 'no', error: '', preparar: 'no' }; },
  };
}

module.exports = { copiarSesion, sesionesDelEpisodio, crearDespues };
