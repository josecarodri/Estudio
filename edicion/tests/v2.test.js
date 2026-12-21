'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const MC = require('../multicam');
const CUT = require('../cortes');
const AU = require('../auto');
const SY = require('../sync');

test('un micro plano o en silencio nunca gana frente a la voz', () => {
  for (const ruido of [0, 0.00001, 0.001]) {
    const dj = { id: 'dj', envelope: new Float64Array(1000).fill(ruido), offsetBins: 0 };
    const jc = { id: 'jc', envelope: new Float64Array(1000).fill(0.00001).fill(0.2, 200, 700), offsetBins: 0 };
    assert.deepEqual(MC.detectTurns([dj, jc], { toBin: 1000 }).map(t => t.id), ['jc']);
    assert.deepEqual(MC.detectTurns([dj], { toBin: 1000 }), []);
  }
});

test('dos inserciones usan el reloj original en ambos órdenes, incluso con un corte', () => {
  const r = { project: { fps: 30 }, edit: [{ at: 0, in: 0, duration: 3000, clip: 'a' }] };
  const ins = [20, 60].map(antes => ({ antes, tramo: CUT.extraerTramo(r, 0, 5) }));
  for (const cortes of [[], [{ desde: 30, hasta: 32 }]]) {
    for (const plan of [ins, ins.slice().reverse()]) {
      const out = CUT.insertarEnOriginal(CUT.aplicarCortes(r, cortes), r, cortes, plan);
      assert.deepEqual(out.edit.map(e => e.at / 30), cortes.length ? [0, 20, 25, 35, 63, 68] : [0, 20, 25, 65, 70]);
    }
  }
});

test('un audio ilegible o ausente impide autorizar el corte', () => {
  const tramos = [{ desde: 1, hasta: 6 }];
  for (const media of [[], [{ id: 'mic', path: 'archivo-inexistente.wav' }]]) {
    const res = AU.confirmarSilencios({ project: { fps: 30 }, media,
      edit: [{ clip: 'mic', audioTrack: 1, at: 0, duration: 300 }] }, tramos);
    assert.deepEqual(res.quedan, []);
    assert.deepEqual(res.revisar, tramos);
  }
});

test('90 minutos con 50 ppm de deriva, desfase constante y silencio', () => {
  const a = new Float64Array(540000);
  const b = a.slice();
  let seed = 4321;
  for (let i = 0; i < a.length; i++) {
    seed = seed * 16807 % 2147483647;
    a[i] = 0.85 * (a[i - 1] || 0) + (seed / 2147483647) ** 8;
    b[i] = a[Math.round(i / 1.00005)];
  }
  const d = SY.medirDeriva(a, b, SY.offsetBetween(a, b).seconds);
  assert.ok(d.fiable && Math.abs(d.cambioMs + 270) < 10);
  assert.ok(Math.abs(SY.medirDeriva(a, a.subarray(40), 0.4).cambioMs) < 1);
  assert.equal(SY.medirDeriva(a, b.fill(0), 0).fiable, false);
});
