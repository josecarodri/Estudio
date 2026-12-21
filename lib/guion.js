'use strict';
/* El guion de una sala: los temas del episodio y unas notas, compartidos. Vive en grabaciones/<sala>/guion.json. */
const fs = require('fs');
const path = require('path');

const VACIO = { version: 0, temas: [], notas: '' };

function limpiar({ temas, notas }) {
  return {
    temas: (Array.isArray(temas) ? temas : []).map((t) => String(t).replace(/\s+/g, ' ').trim().slice(0, 120)).filter(Boolean).slice(0, 60),
    notas: String(notas || '').slice(0, 10000),
  };
}

function leer(dir) {
  try {
    const g = JSON.parse(fs.readFileSync(path.join(dir, 'guion.json'), 'utf8'));
    return { version: Number(g.version) || 0, ...limpiar(g) };
  } catch { return { ...VACIO }; }
}

/** Guarda si `version` es la que hay ahora (si no, alguien lo cambió antes: null). */
function guardar(dir, datos) {
  if (Number(datos.version) !== leer(dir).version) return null;
  const nuevo = { version: Number(datos.version) + 1, ...limpiar(datos) };
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, '.guion.json.tmp');
  fs.writeFileSync(tmp, JSON.stringify(nuevo, null, 2));
  fs.renameSync(tmp, path.join(dir, 'guion.json'));
  return nuevo;
}

module.exports = { leer, guardar };
