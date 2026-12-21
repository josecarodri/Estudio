'use strict';
const test = require('node:test');
const assert = require('node:assert');
const L = require('../public/js/llamada.js');

test('la llamada se considera viva salvo que haya fallado o se haya cerrado', () => {
  for (const e of ['new', 'connecting', 'connected', 'disconnected']) assert.strictEqual(L.viva(e), true, e);
  for (const e of ['failed', 'closed', undefined, null]) assert.strictEqual(L.viva(e), false, String(e));
});

test('quien se quedó: si la misma página reconecta y la llamada sigue viva, se mantiene (sin congelar la imagen)', () => {
  assert.strictEqual(L.alEntrarOtro({ volvio: true, mismoRemoto: true, estadoPc: 'connected' }), 'mantener');
  assert.strictEqual(L.alEntrarOtro({ volvio: true, mismoRemoto: true, estadoPc: 'disconnected' }), 'mantener');
});

test('quien se quedó: se rehace si la llamada murió, si es una página nueva o si no era la misma persona', () => {
  assert.strictEqual(L.alEntrarOtro({ volvio: true, mismoRemoto: true, estadoPc: 'failed' }), 'rehacer-respondiendo');
  assert.strictEqual(L.alEntrarOtro({ volvio: false, mismoRemoto: false, estadoPc: 'connected' }), 'rehacer-respondiendo', 'página nueva (recargó)');
  assert.strictEqual(L.alEntrarOtro({ volvio: true, mismoRemoto: false, estadoPc: 'connected' }), 'rehacer-respondiendo');
  assert.strictEqual(L.alEntrarOtro({ volvio: true, mismoRemoto: true, estadoPc: undefined }), 'rehacer-respondiendo');
});

test('quien se cayó y vuelve: mantiene su llamada solo si volvió DENTRO del plazo y sigue viva; si no, la ofrece de nuevo', () => {
  assert.strictEqual(L.alVolver({ volvio: true, mismoRemoto: true, estadoPc: 'connected' }), 'mantener');
  assert.strictEqual(L.alVolver({ volvio: true, mismoRemoto: true, estadoPc: 'failed' }), 'rehacer-ofreciendo');
  assert.strictEqual(L.alVolver({ volvio: true, mismoRemoto: false, estadoPc: 'connected' }), 'rehacer-ofreciendo');
  assert.strictEqual(L.alVolver({ volvio: false, mismoRemoto: true, estadoPc: 'connected' }), 'rehacer-ofreciendo',
    'pasó el plazo: la otra persona ya colgó, aunque mi conexión parezca viva');
  assert.strictEqual(L.alVolver({ volvio: false, mismoRemoto: false, estadoPc: undefined }), 'rehacer-ofreciendo', 'primera vez que entra');
});

test('una oferta de otra conexión se reconoce; los mensajes sueltos de una llamada anterior se ignoran', () => {
  assert.strictEqual(L.ofertaNueva({ cidActual: 'a1', cidMensaje: 'b2' }), true);
  assert.strictEqual(L.ofertaNueva({ cidActual: 'a1', cidMensaje: 'a1' }), false, 'renegociación de la misma llamada');
  assert.strictEqual(L.ofertaNueva({ cidActual: null, cidMensaje: 'b2' }), false, 'primera oferta');
  assert.strictEqual(L.ofertaNueva({ cidActual: 'a1', cidMensaje: undefined }), false, 'cliente antiguo sin identificador');
  assert.strictEqual(L.esDeLlamadaAnterior({ cidActual: 'b2', cidMensaje: 'a1', esOferta: false }), true);
  assert.strictEqual(L.esDeLlamadaAnterior({ cidActual: 'b2', cidMensaje: 'a1', esOferta: true }), false);
  assert.strictEqual(L.esDeLlamadaAnterior({ cidActual: 'b2', cidMensaje: undefined, esOferta: false }), false);
});

test('si las dos llamadas están muertas, ofrece solo una persona (la de identificador mayor): sin choques', () => {
  assert.strictEqual(L.ofreceYo('bbb', 'aaa'), true);
  assert.strictEqual(L.ofreceYo('aaa', 'bbb'), false);
  assert.strictEqual(L.alPedirReinicio({ yoTambienRehago: false, miId: 'aaa', otroId: 'bbb' }), 'ofrecer');
  assert.strictEqual(L.alPedirReinicio({ yoTambienRehago: true, miId: 'bbb', otroId: 'aaa' }), 'ofrecer');
  assert.strictEqual(L.alPedirReinicio({ yoTambienRehago: true, miId: 'aaa', otroId: 'bbb' }), 'esperar');
  // Exactamente una de las dos ofrece
  const a = L.alPedirReinicio({ yoTambienRehago: true, miId: 'aaa', otroId: 'bbb' });
  const b = L.alPedirReinicio({ yoTambienRehago: true, miId: 'bbb', otroId: 'aaa' });
  assert.deepStrictEqual([a, b].sort(), ['esperar', 'ofrecer']);
});

test('recuperación: la marca solo vale si es de una grabación en curso, completa y reciente', () => {
  const ahora = 1_000_000;
  const ok = { grabando: true, sala: 'dtp', nombre: 'JC', ts: ahora - 20_000 };
  assert.deepStrictEqual(L.recuperacionVigente(ok, ahora, 900_000), { ...ok, segundos: 20 });
  assert.strictEqual(L.recuperacionVigente(null, ahora, 900_000), null);
  assert.strictEqual(L.recuperacionVigente({ ...ok, grabando: false }, ahora, 900_000), null, 'paró a propósito');
  assert.strictEqual(L.recuperacionVigente({ ...ok, ts: ahora - 901_000 }, ahora, 900_000), null, 'demasiado antigua');
  assert.strictEqual(L.recuperacionVigente({ ...ok, ts: ahora + 5000 }, ahora, 900_000), null, 'hora imposible');
  assert.strictEqual(L.recuperacionVigente({ ...ok, sala: '' }, ahora, 900_000), null, 'marca incompleta');
});

test('al entrar con una grabación en curso: se retoma si venimos de una caída, y si no, se une igualmente', () => {
  const enCurso = { id: 's1', recording: true };
  const parada = { id: 's1', recording: false };
  assert.strictEqual(L.alRecibirGrabacion({ recuperando: true, grabando: false, sesion: enCurso }), 'retomar');
  // Antes esto era «empezará con la próxima» y esa persona no grababa nada en toda la sesión. En un estudio
  // de dos, quien entra con la grabación en marcha es uno de los dos: perder sus pistas es lo peor que puede pasar.
  assert.strictEqual(L.alRecibirGrabacion({ recuperando: false, grabando: false, sesion: enCurso }), 'unirse');
  assert.strictEqual(L.alRecibirGrabacion({ recuperando: true, grabando: false, sesion: parada }), 'terminada');
  assert.strictEqual(L.alRecibirGrabacion({ recuperando: false, grabando: false, sesion: parada }), 'nada');
  assert.strictEqual(L.alRecibirGrabacion({ recuperando: false, grabando: false, sesion: null }), 'nada');
  assert.strictEqual(L.alRecibirGrabacion({ recuperando: true, grabando: true, miSesion: 's1', sesion: enCurso }), 'nada',
    'una segunda bienvenida (reconexión de la sala) no debe arrancar una segunda grabación');
});

test('quien sigue grabando una sesión que ya se paró, para; si hay otra nueva en marcha, se pasa a ella', () => {
  assert.strictEqual(L.alRecibirGrabacion({ grabando: true, miSesion: 's1', sesion: { id: 's1', recording: false } }), 'parar');
  assert.strictEqual(L.alRecibirGrabacion({ grabando: true, miSesion: 's1', sesion: { id: 's2', recording: true } }), 'cambiar');
  assert.strictEqual(L.alRecibirGrabacion({ grabando: true, miSesion: 's1', sesion: { id: 's2', recording: false } }), 'parar');
  assert.strictEqual(L.alRecibirGrabacion({ grabando: true, miSesion: 's1', sesion: null }), 'nada',
    'si el servidor no sabe de ninguna grabación (se reinició), se sigue grabando: lo grabado está a salvo en el dispositivo');
});

test('la comprobación periódica deja tiempo a la orden normal (con su cuenta atrás y su pitido)', () => {
  const sesion = { id: 's1', recording: true, startAt: 10_000, stopAt: 50_000 };
  assert.strictEqual(L.esPronto({ accion: 'unirse', sesion, ahora: 9_000 }), true, 'aún no ha empezado');
  assert.strictEqual(L.esPronto({ accion: 'unirse', sesion, ahora: 11_000 }), true, 'la orden puede ir de camino');
  assert.strictEqual(L.esPronto({ accion: 'unirse', sesion, ahora: 12_500 }), false);
  assert.strictEqual(L.esPronto({ accion: 'parar', sesion, ahora: 51_000 }), true);
  assert.strictEqual(L.esPronto({ accion: 'parar', sesion, ahora: 52_500 }), false);
});

test('indicador de la otra persona: graba, o NO graba pasados unos segundos (no durante la cuenta atrás)', () => {
  assert.strictEqual(L.estadoDelOtro({ hayOtro: true, yoGrabo: true, otroGraba: true, msGrabando: 100 }), 'graba');
  assert.strictEqual(L.estadoDelOtro({ hayOtro: true, yoGrabo: true, otroGraba: false, msGrabando: 1000 }), null);
  assert.strictEqual(L.estadoDelOtro({ hayOtro: true, yoGrabo: true, otroGraba: false, msGrabando: 6000 }), 'no-graba');
  assert.strictEqual(L.estadoDelOtro({ hayOtro: true, yoGrabo: false, otroGraba: false, msGrabando: 0 }), null);
  assert.strictEqual(L.estadoDelOtro({ hayOtro: false, yoGrabo: true, otroGraba: false, msGrabando: 9000 }), null);
  assert.strictEqual(L.estadoDelOtro({ hayOtro: true, yoGrabo: true, otroGraba: undefined, msGrabando: 9000 }), null,
    'sin noticias de la otra página (versión antigua) no se avisa');
});

test('marcas en vivo: avisos de ★ y de ✂ (abierto por mí o por el otro, cerrado con su duración)', () => {
  assert.deepStrictEqual(L.avisoDeMarca({ tipo: 'bueno', nombre: 'DJ' }, { propia: true }), { texto: '★ Buen momento marcado', tipo: '' });
  assert.strictEqual(L.avisoDeMarca({ tipo: 'bueno', nombre: 'DJ' }, { propia: false }).texto, '★ DJ marcó un buen momento');
  const abierto = { tipo: 'corte', nombre: 'JC', inicio: 1000, fin: null };
  assert.strictEqual(L.avisoDeMarca(abierto, { propia: true }).texto, '✂ Tramo para cortar: pulsa ✂ cuando acabe');
  assert.strictEqual(L.avisoDeMarca(abierto, { propia: false }).texto, '✂ JC abrió un tramo para cortar: pulsa ✂ cuando acabe');
  assert.strictEqual(L.avisoDeMarca(abierto, { propia: false }).tipo, 'warn');
  assert.strictEqual(L.avisoDeMarca({ ...abierto, fin: 36400 }, { propia: false }).texto, '✂ Tramo para cortar cerrado (35 s)');
  assert.strictEqual(L.avisoDeMarca(null), null);
  assert.strictEqual(L.avisoDeMarca({ tipo: 'otra' }), null);
});

test('marcas en vivo: el botón ✂ dice si hay un tramo abierto y cuánto lleva', () => {
  assert.strictEqual(L.textoBotonCorte(null, 5000), '✂ Cortar');
  assert.strictEqual(L.textoBotonCorte({ inicio: 10_000, nombre: 'JC' }, 75_500), '✂ Cerrar corte 1:05');
  assert.strictEqual(L.textoBotonCorte({ inicio: 10_000, nombre: 'JC' }, 9_000), '✂ Cerrar corte 0:00', 'un reloj algo adelantado no da negativos');
});

/*
 * 20 s de nivel del micro, uno cada 100 ms: `voz` dBFS mientras se habla (con su vaivén de sílabas) y `fondo`
 * en las pausas; habla los `habla` primeros segundos.
 */
function nivel({ voz, fondo, habla = 20, pico = 6 }) {
  return Array.from({ length: 200 }, (_, i) => {
    const hablando = i < habla * 10 && i % 4 !== 3;           // cada cuatro tramos, una pausa entre palabras
    const rms = hablando ? voz + ((i * 7) % 9) - 4 : fondo;   // ±4 dB de una sílaba a otra
    return { rms, pico: Math.min(0, rms + pico) };
  });
}

test('micro: la voz baja, la buena y la que satura; sin voz bastante no se dice nada', () => {
  assert.deepStrictEqual(L.nivelDelMicro(nivel({ voz: -42, fondo: -68 })), { estado: 'bajo', vozDb: -38 });
  assert.strictEqual(L.nivelDelMicro(nivel({ voz: -22, fondo: -65 })).estado, 'bien');
  assert.strictEqual(L.nivelDelMicro(nivel({ voz: -10, fondo: -60, pico: 12 })).estado, 'satura');
  // Escuchando al otro (2 s de voz en 20 s) o en silencio: aún no se sabe.
  assert.strictEqual(L.nivelDelMicro(nivel({ voz: -42, fondo: -68, habla: 2 })).estado, null);
  assert.strictEqual(L.nivelDelMicro(nivel({ voz: -70, fondo: -70 })).estado, null);
  assert.strictEqual(L.nivelDelMicro([]).estado, null);
});

test('micro: con ruido de fondo alto (un ventilador) cuenta la voz, no el ruido', () => {
  assert.strictEqual(L.nivelDelMicro(nivel({ voz: -20, fondo: -38 })).estado, 'bien');
  assert.strictEqual(L.nivelDelMicro(nivel({ voz: -40, fondo: -58 })).estado, 'bajo');
});

test('micro: el aviso propio dice qué hacer; el del otro, de quién es', () => {
  assert.strictEqual(L.avisoDeMicro('bajo'), '🎙 Tu micro llega bajo: acércate o súbele el volumen');
  assert.strictEqual(L.avisoDeMicro('satura', { nombre: 'DJ' }), '🎙 El micro de DJ satura');
  assert.strictEqual(L.avisoDeMicro('bien'), '');
  assert.strictEqual(L.avisoDeMicro(null, { nombre: 'DJ' }), '');
});

test('vigilancia de la llamada: se rehace si lleva el plazo sin conectar, pero no sin sala ni con el otro ausente', () => {
  const base = { msSinConectar: 25000, esperaMs: 20000, otroAusente: false, salaConectada: true };
  assert.strictEqual(L.alVigilarLlamada({ ...base, estadoPc: 'connected' }), 'bien');
  // La oferta se perdió: las dos páginas se quedan en «new» para siempre si nadie hace nada.
  assert.strictEqual(L.alVigilarLlamada({ ...base, estadoPc: 'new' }), 'rehacer');
  assert.strictEqual(L.alVigilarLlamada({ ...base, estadoPc: 'connecting' }), 'rehacer');
  assert.strictEqual(L.alVigilarLlamada({ ...base, estadoPc: 'failed' }), 'rehacer');
  assert.strictEqual(L.alVigilarLlamada({ ...base, estadoPc: 'disconnected', msSinConectar: 8000 }), 'esperar', 'un corte breve se recupera solo');
  assert.strictEqual(L.alVigilarLlamada({ ...base, estadoPc: 'failed', otroAusente: true }), 'esperar');
  assert.strictEqual(L.alVigilarLlamada({ ...base, estadoPc: 'failed', salaConectada: false }), 'esperar');
  // Tras un intento fallido se espera más (lo dobla quien llama).
  assert.strictEqual(L.alVigilarLlamada({ ...base, estadoPc: 'connecting', esperaMs: 40000 }), 'esperar');
});

test('límite de 4 GB del MP4 en Edge/Chrome: se avisa con tiempo, y no en el iPad ni grabando en WebM', () => {
  const GB = 2 ** 30;
  const base = { mp4: true, chromium: true, segundos: 47 * 60 };
  assert.strictEqual(L.avisoDeLimite({ ...base, bytes: 3 * GB }), '', 'a 3 GB aún no');
  const aviso = L.avisoDeLimite({ ...base, bytes: 3.4 * GB });
  assert.match(aviso, /lleva 3,4 GB/);
  assert.match(aviso, /quedan unos 8 min/);
  assert.match(aviso, /Detener y vuelvan a Grabar/);
  assert.strictEqual(L.avisoDeLimite({ ...base, bytes: 3.9 * GB, chromium: false }), '', 'Safari (el iPad) no tiene ese límite');
  assert.strictEqual(L.avisoDeLimite({ ...base, bytes: 3.9 * GB, mp4: false }), '');
  assert.match(L.avisoDeLimite({ mp4: true, chromium: true, bytes: 3.9 * GB, segundos: 0 }), /4 GB\. Cuando/, 'sin ritmo no se dice cuánto queda');
});

test('micro y cámara de la última vez: por id, o por nombre si el navegador cambió el id', () => {
  const lista = [
    { deviceId: 'default', label: 'Predeterminado - Microphone (HD Pro Webcam C920)' },
    { deviceId: 'w1', label: 'Microphone (HD Pro Webcam C920)' },
    { deviceId: 'a1', label: 'Microphone (ATR2100x-USB Microphone)' },
  ];
  assert.strictEqual(L.dispositivoGuardado({ id: 'a1', etiqueta: 'x' }, lista), 'a1');
  assert.strictEqual(L.dispositivoGuardado({ id: 'viejo', etiqueta: 'Microphone (ATR2100x-USB Microphone)' }, lista), 'a1');
  assert.strictEqual(L.dispositivoGuardado({ id: 'viejo', etiqueta: 'Predeterminado - Microphone (ATR2100x-USB Microphone)' }, lista), 'a1');
  assert.strictEqual(L.dispositivoGuardado({ id: 'default', etiqueta: '' }, lista), null, 'el alias «default» no cuenta: sigue al de Windows');
  assert.strictEqual(L.dispositivoGuardado({ id: 'viejo', etiqueta: 'Micro desconectado' }, lista), null);
  assert.strictEqual(L.dispositivoGuardado(null, lista), null);
  assert.strictEqual(L.dispositivoGuardado({ id: 'a1' }, []), null, 'sin permiso aún no hay lista');
});

test('micro de webcam: se avisa si hay otro mejor conectado', () => {
  assert.ok(L.esMicroDeWebcam('Microphone (HD Pro Webcam C920) (046d:08e5)'));
  assert.ok(L.esMicroDeWebcam('Predeterminado - Micrófono (Logitech BRIO)'));
  assert.ok(L.esMicroDeWebcam('Microphone (Razer Kiyo)'));
  assert.ok(!L.esMicroDeWebcam('Microphone (ATR2100x-USB Microphone) (0909:004d)'));
  assert.ok(!L.esMicroDeWebcam('Microphone (Realtek(R) Audio)'));
  assert.ok(!L.esMicroDeWebcam('Micrófono del iPad'));
  const otros = ['Predeterminado - Microphone (HD Pro Webcam C920)', 'Microphone (HD Pro Webcam C920)', 'Microphone (ATR2100x-USB Microphone)'];
  assert.match(L.avisoDeMicroWebcam('Microphone (HD Pro Webcam C920)', otros), /webcam.*Elige «Microphone \(ATR2100x-USB Microphone\)»/);
  assert.strictEqual(L.avisoDeMicroWebcam('Microphone (ATR2100x-USB Microphone)', otros), '');
  assert.strictEqual(L.avisoDeMicroWebcam('Microphone (HD Pro Webcam C920)', ['Microphone (HD Pro Webcam C920)']), '', 'si no hay otro, no se avisa');
});
test('micro recomendado: el predeterminado de Windows si no es integrado; si no, uno externo; nunca la webcam', () => {
  const lista = [
    'Microphone (HD Pro Webcam C920) (046d:08e5)',
    'Microphone (Realtek(R) Audio)',
    'Predeterminado - Microphone (ATR2100x-USB Microphone) (0909:004d)',
    'Comunicaciones - Microphone (ATR2100x-USB Microphone) (0909:004d)',
    'Microphone (ATR2100x-USB Microphone) (0909:004d)',
  ];
  assert.strictEqual(L.mejorMicro(lista), 'Microphone (ATR2100x-USB Microphone) (0909:004d)');
  // El caso de la captura: la lista de Edge en el PC. El aviso recomienda el ATR2100x, no el Realtek.
  assert.match(L.avisoDeMicroWebcam(lista[0], lista), /Elige «Microphone \(ATR2100x-USB Microphone\) \(0909:004d\)»/);
  // Sin alias de predeterminado: el externo antes que el integrado, en cualquier orden.
  assert.strictEqual(L.mejorMicro(['Microphone (Realtek(R) Audio)', 'Microphone (Yeti Stereo Microphone)']), 'Microphone (Yeti Stereo Microphone)');
  // Si el predeterminado es el integrado y hay uno externo, el externo.
  assert.strictEqual(L.mejorMicro(['Predeterminado - Microphone (Realtek(R) Audio)', 'Microphone (Realtek(R) Audio)', 'Microphone (ATR2100x-USB Microphone)']), 'Microphone (ATR2100x-USB Microphone)');
  // Solo el integrado: mejor que la webcam.
  assert.strictEqual(L.mejorMicro(['Microphone (HD Pro Webcam C920)', 'Microphone (Realtek(R) Audio)']), 'Microphone (Realtek(R) Audio)');
  assert.strictEqual(L.mejorMicro(['Microphone (HD Pro Webcam C920)']), null);
});

test('primera vez sin nada guardado: el predeterminado de Windows, y la lista sin alias repetidos', () => {
  const micros = [
    { deviceId: 'default', label: 'Predeterminado - Microphone (ATR2100x-USB Microphone) (0909:004d)' },
    { deviceId: 'communications', label: 'Comunicaciones - Microphone (ATR2100x-USB Microphone) (0909:004d)' },
    { deviceId: 'w1', label: 'Microphone (HD Pro Webcam C920) (046d:08e5)' },
    { deviceId: 'r1', label: 'Microphone (Realtek(R) Audio)' },
    { deviceId: 'a1', label: 'Microphone (ATR2100x-USB Microphone) (0909:004d)' },
  ];
  assert.strictEqual(L.microPredeterminado(micros), 'a1');
  assert.strictEqual(L.microPredeterminado([{ deviceId: 'default', label: 'Predeterminado - Microphone (HD Pro Webcam C920)' }, micros[2]]), null, 'si el predeterminado es la webcam, no se fuerza');
  assert.strictEqual(L.microPredeterminado([{ deviceId: '', label: '' }]), null, 'sin permiso aún no hay nombres');
  assert.deepStrictEqual(L.sinAlias(micros).map((d) => d.deviceId), ['w1', 'r1', 'a1']);
  assert.deepStrictEqual(L.sinAlias([micros[0]]).map((d) => d.deviceId), ['default'], 'si solo hay alias, se deja');
});
test('avisoDeEspacio: al entrar pide sitio para un episodio; grabando, solo si el disco se llena', () => {
  const GB = 2 ** 30;
  assert.strictEqual(L.avisoDeEspacio({ discoLibre: 200 * GB, propio: { quota: 100 * GB, usage: 0 } }), '');
  assert.match(L.avisoDeEspacio({ discoLibre: 8 * GB }), /quedan 8,0 GB/);
  assert.strictEqual(L.avisoDeEspacio({ discoLibre: 8 * GB, grabando: true }), '');
  assert.match(L.avisoDeEspacio({ discoLibre: 2 * GB, grabando: true }), /Libera espacio ya/);
  assert.match(L.avisoDeEspacio({ discoLibre: null, propio: { quota: 12 * GB, usage: 9 * GB } }), /3,0 GB/);
  assert.strictEqual(L.avisoDeEspacio({ discoLibre: null }), '');
});
test('REC exige muestras WAV y datos recientes de cada grabador', () => {
  const pista = { readyState: 'live', muted: false };
  const v = { tipo: 'cámara', activo: true, ultimo: 19950 };
  const normal = { ahora: 20000, inicio: 0, audio: 'running', micro: pista, camara: pista, ultimoPCM: 19999, videos: [v] };
  const salud = cambios => L.saludGrabacion({ ...normal, ...cambios });
  assert.equal(salud({}), null);
  assert.equal(salud({ inicio: 19000, ultimoPCM: null }), 'comprobando');
  assert.equal(salud({ ultimoPCM: 1000 }), 'sin datos WAV');
  assert.equal(salud({ micro: { ...pista, muted: true } }), 'micro sin señal');
  assert.equal(salud({ camara: { readyState: 'ended' } }), 'cámara sin señal');
  assert.equal(salud({ audio: 'suspended' }), 'audio suspendido');
  assert.equal(salud({ videos: [v, { ...v, tipo: 'llamada', ultimo: 500 }] }), 'sin datos de llamada');
  assert.equal(salud({ videos: [{ ...v, activo: false }] }), 'sin datos de cámara');
  assert.equal(salud({ videos: [{ ...v, error: true }] }), 'error de cámara');
});

test('fugaDeAudio: solo si mi micro repite lo que llega del otro', () => {
  let semilla = 7;
  const azar = () => { semilla = (semilla * 16807) % 2147483647; return semilla / 2147483647; };
  // Habla en frases de 1 a 3 s con altibajos de sílabas; entre medias, silencio.
  const voz = (n) => { const x = []; while (x.length < n) { const largo = 10 + azar() * 20; for (let i = 0; i < largo; i++) x.push(-18 - azar() * 18); for (let i = 0; i < 5 + azar() * 15; i++) x.push(-90); } return x.slice(0, n); };
  const otro = voz(200); const yo = voz(200);
  const mezcla = (...db) => 10 * Math.log10(db.reduce((s, d) => s + 10 ** (d / 10), 0));
  const tramos = (mic) => otro.map((o, i) => ({ otro: o, rms: mic(i) }));
  assert.strictEqual(L.fugaDeAudio(tramos((i) => mezcla(-65, (otro[i - 2] ?? -90) - 15))), true, 'altavoz');
  assert.strictEqual(L.fugaDeAudio(tramos((i) => mezcla(-65, yo[i]))), false, 'hablamos los dos, con auriculares');
  assert.strictEqual(L.fugaDeAudio(tramos((i) => (otro[i] > -45 ? -65 : -20 - azar() * 15))), false, 'por turnos');
  assert.strictEqual(L.fugaDeAudio(tramos(() => -65)), false, 'yo callado');
  // El eco es del otro: lo que me llega es mi voz, después de mí.
  assert.strictEqual(L.fugaDeAudio(yo.map((v, i) => ({ rms: mezcla(-65, v), otro: (yo[i - 3] ?? -90) - 10 }))), false, 'eco del otro lado');
  assert.strictEqual(L.fugaDeAudio(yo.map((v) => ({ rms: v }))), false, 'sin nadie');
});

test('lo que se dice al parar', () => {
  assert.match(L.textoDeRevision({ estado: 'esperando', faltan: [{ nombre: 'DJ', pista: 'cámara' }] }).detalle, /Falta DJ: cámara\. No cierren/);
  assert.match(L.textoDeRevision({ estado: 'bien' }).detalle, /Ya pueden cerrar/);
  assert.doesNotMatch(L.textoDeRevision({ estado: 'avisos' }).detalle, /Ya pueden/);
  assert.strictEqual(L.textoDeDespues({ copia: 'no', preparar: 'no' }), '');
  assert.match(L.textoDeDespues({ copia: 'copiando', preparar: 'pendiente' }), /seguir encendido/);
  assert.doesNotMatch(L.textoDeDespues({ copia: 'hecha', preparar: 'hecho' }), /seguir encendido/);
});
