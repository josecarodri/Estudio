/* global Clock, TrackUploader */
(function () {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  const RESOLUTIONS = {
    '720': { width: 1280, height: 720, bitrate: 5_000_000 },
    '1080': { width: 1920, height: 1080, bitrate: 10_000_000 },
    '2160': { width: 3840, height: 2160, bitrate: 35_000_000 },
  };
  const BEEP_HZ = 1000;
  const BEEP_SEC = 0.25;

  const state = {
    me: { id: randomId(), name: '', device: isIOS ? 'iPad' : 'PC' },
    room: '',
    localStream: null,
    ctx: null,
    audio: null,          // nodos de audio
    pc: null,
    remote: null,         // { id, name, device, stream }
    offerer: false,
    pendingCandidates: [],
    signalChain: Promise.resolve(),
    events: null,
    clock: { offset: 0, rtt: 0 },
    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    rec: null,            // grabación en curso
    uploaders: [],
    remoteStatus: null,
    nivelMicro: [],      // nivel del micro cada 100 ms de los últimos 20 s (para el aviso de micro bajo)
    micEstado: null,
    micVozDb: null,
    eco: false,           // la voz del otro se cuela en este micro (sin auriculares)
    guion: { version: 0, temas: [], notas: '' },
    wakeLock: null,
    remoteAusente: false, // la otra persona perdió la conexión con la sala y se espera a que vuelva
    sinConectarDesde: 0,  // desde cuándo la llamada no está conectada (para rehacerla si se atasca)
    esperaLlamada: 20000, // cuánto se espera antes de rehacerla; se dobla en cada intento fallido
    recuperando: false,   // se entró para retomar una grabación tras una caída de la página
    corteAbierto: null,   // tramo «✂ cortar» abierto en la sala: { inicio (hora del servidor), nombre }
  };

  // Marca en el navegador mientras se graba: si la página muere, al reabrir sigue ahí y permite retomar.
  const CLAVE_RECUPERAR = 'estudio.recuperar';
  const VIGENCIA_RECUPERAR_MS = 15 * 60 * 1000;
  function marcarRecuperacion(datos) {
    try {
      if (datos) localStorage.setItem(CLAVE_RECUPERAR, JSON.stringify({ ...datos, ts: Date.now() }));
      else localStorage.removeItem(CLAVE_RECUPERAR);
    } catch { /* sin almacenamiento: no hay recuperación */ }
  }
  function leerRecuperacion() {
    try { return Llamada.recuperacionVigente(JSON.parse(localStorage.getItem(CLAVE_RECUPERAR) || 'null'), Date.now(), VIGENCIA_RECUPERAR_MS); } catch { return null; }
  }

  function randomId() {
    const a = new Uint8Array(6);
    crypto.getRandomValues(a);
    return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  const localNow = () => Clock.localNow();
  const serverNow = () => localNow() + state.clock.offset;

  function toast(msg, kind = '', ms = 4000) {
    const el = $('#toast');
    el.textContent = msg;
    el.className = `toast show ${kind}`;
    clearTimeout(toast.t);
    toast.t = setTimeout(() => { el.className = 'toast'; }, ms);
  }

  function fmtBytes(n) {
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
    return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }
  function fmtTime(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const p = (n) => String(n).padStart(2, '0');
    return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`;
  }

  // ------------------------------------------------------------------ preparación
  function initSetup() {
    const params = new URLSearchParams(location.search);
    $('#room').value = params.get('sala') || localStorage.getItem('estudio.room') || `sala-${randomId().slice(0, 4)}`;
    $('#name').value = localStorage.getItem('estudio.name') || '';
    $('#resolution').value = localStorage.getItem('estudio.res') || '1080';
    $('#headphones').checked = localStorage.getItem('estudio.headphones') === '1';
    $('#recordCall').checked = localStorage.getItem('estudio.recordCall') ? localStorage.getItem('estudio.recordCall') === '1' : !isIOS;
    $('#deviceLabel').textContent = isIOS ? 'iPad / iPhone' : 'Ordenador';

    if (!window.isSecureContext || !navigator.mediaDevices) {
      $('#secureWarning').hidden = false;
    }
    $('#btnPreview').addEventListener('click', () => startPreview().catch(showMediaError));
    // Lo que se elige a mano se recuerda para la próxima vez (el navegador, si no, da su predeterminado, que en el
    // PC a veces es el micro de la webcam).
    $('#camera').addEventListener('change', () => startPreview().then(() => guardarDispositivos('cam')).catch(showMediaError));
    $('#mic').addEventListener('change', () => startPreview().then(() => guardarDispositivos('mic')).catch(showMediaError));
    $('#resolution').addEventListener('change', () => state.localStream && startPreview().catch(showMediaError));
    $('#headphones').addEventListener('change', () => state.localStream && startPreview().catch(showMediaError));
    $('#setupForm').addEventListener('submit', (e) => { e.preventDefault(); join().catch((err) => { console.error(err); toast(err.message, 'error'); }); });
    checkStoredUploads();
    ofrecerRecuperacion();
    // Las grabaciones solo se ven en el PC del estudio: el enlace solo aparece allí.
    fetch('/api/config').then((r) => r.json()).then((c) => { $('#linkGrabaciones').hidden = !c.accessKey; }).catch(() => {});
  }

  /**
   * Si la página se cerró (o falló) en plena grabación y se vuelve a abrir enseguida, ofrece retomarla con un clic.
   * Hace falta el clic porque los navegadores no dejan arrancar el audio sin un gesto del usuario.
   */
  function ofrecerRecuperacion() {
    const marca = leerRecuperacion();
    if (!marca) return;
    Registro.anotar('recuperacion-ofrecida', { sala: marca.sala, hace_s: marca.segundos });
    $('#room').value = marca.sala;
    $('#name').value = marca.nombre;
    $('#recuperarTexto').textContent = `En «${marca.sala}» se estaba grabando hace ${marca.segundos} s. Si la otra persona sigue grabando, puedes continuar: se guarda como un tramo nuevo de la misma grabación.`;
    $('#recuperar').hidden = false;
    $('#btnRecuperar').addEventListener('click', () => {
      state.recuperando = true;
      $('#recuperar').hidden = true;
      Registro.anotar('recuperacion-aceptada', { sala: marca.sala });
      join().catch((err) => { state.recuperando = false; console.error(err); toast(err.message, 'error'); $('#recuperar').hidden = false; });
    });
    $('#btnDescartar').addEventListener('click', () => {
      marcarRecuperacion(null);
      $('#recuperar').hidden = true;
      Registro.anotar('recuperacion-descartada', { sala: marca.sala });
    });
  }

  function showMediaError(err) {
    console.error(err);
    const msg = err.name === 'NotAllowedError' ? 'Permiso de cámara/micrófono denegado. Actívalo en los ajustes del navegador.'
      : err.name === 'NotFoundError' ? 'No se encontró cámara o micrófono.'
        : err.name === 'OverconstrainedError' ? 'La cámara no admite esa resolución; prueba otra.'
          : `No se pudo abrir la cámara: ${err.message}`;
    toast(msg, 'error');
  }

  async function startPreview() {
    const res = RESOLUTIONS[$('#resolution').value] || RESOLUTIONS['1080'];
    const processing = !$('#headphones').checked;
    let camId = $('#camera').value;
    let micId = $('#mic').value;
    if (!camId || !micId) {
      // Aún sin lista (primera vista previa): los que se eligieron la última vez, si siguen conectados.
      const lista = await navigator.mediaDevices.enumerateDevices().catch(() => []);
      if (!camId) camId = Llamada.dispositivoGuardado(leerGuardado('cam'), lista.filter((d) => d.kind === 'videoinput')) || '';
      const micros = lista.filter((d) => d.kind === 'audioinput');
      // Si no hay ninguno guardado, el predeterminado de Windows: Edge a veces abre el de la webcam aunque no lo sea.
      if (!micId) micId = Llamada.dispositivoGuardado(leerGuardado('mic'), micros) || Llamada.microPredeterminado(micros) || '';
    }
    if (state.localStream) state.localStream.getTracks().forEach((t) => t.stop());
    // Como mucho 30 fps: el montaje va a 30, y una cámara a 60 gasta el doble de bits por segundo en
    // fotogramas que luego se tiran (peor calidad por fotograma) y el doble de trabajo al editar.
    const constraints = (conTope) => ({
      video: {
        width: { ideal: res.width }, height: { ideal: res.height }, frameRate: conTope ? { ideal: 30, max: 30 } : { ideal: 30 },
        ...(camId ? { deviceId: { exact: camId } } : { facingMode: 'user' }),
      },
      audio: {
        channelCount: { ideal: 1 }, sampleRate: { ideal: 48000 },
        echoCancellation: processing, noiseSuppression: processing, autoGainControl: processing,
        ...(micId ? { deviceId: { exact: micId } } : {}),
      },
    });
    try {
      state.localStream = await navigator.mediaDevices.getUserMedia(constraints(true));
    } catch (err) {
      // Alguna cámara no admite el tope: entonces sin él, como antes.
      if (err.name !== 'OverconstrainedError') throw err;
      state.localStream = await navigator.mediaDevices.getUserMedia(constraints(false));
    }
    vigilarPistas(state.localStream);
    $('#preview').srcObject = state.localStream;
    $('#localVideo').srcObject = state.localStream;
    await fillDevices();
    const s = state.localStream.getVideoTracks()[0].getSettings();
    $('#previewInfo').textContent = `${s.width}×${s.height} · ${Math.round(s.frameRate || 30)} fps`;
    // Si ya hay llamada, se sustituyen las pistas enviadas sin renegociar.
    if (state.audio) rewireMic();
    if (state.pc) {
      for (const sender of state.pc.getSenders()) {
        const t = state.localStream.getTracks().find((x) => sender.track && x.kind === sender.track.kind);
        if (t) sender.replaceTrack(t);
      }
    }
  }

  async function fillDevices() {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const fill = (sel, kind, current) => {
      // Sin los alias «Predeterminado - …» / «Comunicaciones - …»: repiten un micro de la lista. Si el que está
      // abierto es un alias, se marca el micro real al que apunta.
      const lista = Llamada.sinAlias(devices.filter((d) => d.kind === kind));
      const abierto = devices.find((d) => d.kind === kind && d.deviceId === (sel.value || current));
      const prev = !abierto || lista.includes(abierto) ? (sel.value || current)
        : Llamada.dispositivoGuardado({ etiqueta: abierto.label }, lista) || (sel.value || current);
      sel.innerHTML = '';
      lista.forEach((d, i) => {
        const o = document.createElement('option');
        o.value = d.deviceId;
        o.textContent = d.label || `${kind === 'videoinput' ? 'Cámara' : 'Micrófono'} ${i + 1}`;
        sel.appendChild(o);
      });
      if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
    };
    const vt = state.localStream?.getVideoTracks()[0];
    const at = state.localStream?.getAudioTracks()[0];
    fill($('#camera'), 'videoinput', vt?.getSettings().deviceId);
    fill($('#mic'), 'audioinput', at?.getSettings().deviceId);
    revisarMicroWebcam(devices);
  }

  /** { id, etiqueta } del micro ('mic') o la cámara ('cam') que se eligió la última vez, o null. */
  function leerGuardado(tipo) {
    try { return JSON.parse(localStorage.getItem(`estudio.${tipo}`) || 'null'); } catch { return null; }
  }
  /** Recuerda el micro y/o la cámara en uso (los de la vista previa, que son los que de verdad se abrieron). */
  function guardarDispositivos(...tipos) {
    const pistas = { mic: state.localStream?.getAudioTracks()[0], cam: state.localStream?.getVideoTracks()[0] };
    for (const tipo of tipos.length ? tipos : ['mic', 'cam']) {
      const t = pistas[tipo];
      if (!t) continue;
      try { localStorage.setItem(`estudio.${tipo}`, JSON.stringify({ id: t.getSettings().deviceId, etiqueta: t.label })); } catch { /* sin almacenamiento */ }
    }
  }

  /** Aviso (y registro) si el micro en uso es el de una webcam habiendo otro mejor. */
  function revisarMicroWebcam(devices) {
    const elegido = state.localStream?.getAudioTracks()[0]?.label || '';
    const otros = devices.filter((d) => d.kind === 'audioinput').map((d) => d.label);
    const texto = Llamada.avisoDeMicroWebcam(elegido, otros);
    const aviso = $('#micWebcamAviso');
    aviso.textContent = texto;
    aviso.hidden = !texto;
    if (texto && state.avisadoWebcam !== elegido) {
      state.avisadoWebcam = elegido;
      toast(texto, 'warn');
      Registro.anotar('micro-webcam', { etiqueta: elegido });
    }
  }

  // ------------------------------------------------------------------ audio (WebAudio)
  async function setupAudio() {
    let ctx;
    try { ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' }); } catch { ctx = new AudioContext(); }
    await ctx.resume();
    // Si el audio se detiene (en iPad: una llamada, Siri, salir de Safari…), el WAV se queda sin esas muestras
    // y lo que viene detrás se adelanta. Se anota, se intenta reanudar y, si hace falta, se pide un toque.
    ctx.onstatechange = () => {
      Registro.anotar('audio-estado', { estado: ctx.state, grabando: !!state.rec });
      if (ctx.state !== 'running' && state.rec) {
        ctx.resume().catch(() => {});
        toast('El audio se ha detenido: toca la pantalla para reanudarlo.', 'error');
      }
    };
    document.addEventListener('pointerdown', () => { if (ctx.state !== 'running') ctx.resume().catch(() => {}); });
    await ctx.audioWorklet.addModule('js/pcm-worklet.js');
    const recBus = ctx.createGain();          // micrófono + claqueta → grabaciones locales
    const mixBus = ctx.createGain();          // recBus + audio remoto → grabación de la llamada
    const recDest = ctx.createMediaStreamDestination();
    const mixDest = ctx.createMediaStreamDestination();
    recBus.connect(recDest);
    recBus.connect(mixBus);
    mixBus.connect(mixDest);
    // Medidor de nivel del micrófono.
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    recBus.connect(analyser);
    state.ctx = ctx;
    state.audio = { recBus, mixBus, recDest, mixDest, analyser, mic: null, remote: null, analyserOtro: null };
    rewireMic();
    meterLoop();
  }

  function rewireMic() {
    const a = state.audio;
    if (a.mic) a.mic.disconnect();
    a.mic = state.ctx.createMediaStreamSource(state.localStream);
    a.mic.connect(a.recBus);
    // Otro micro: su nivel se mide de cero.
    state.nivelMicro = [];
    state.eco = false; state.ecoSeguidos = 0;
    if (state.micEstado) ponerMicEstado(null, null); else renderMicAviso();
  }

  function connectRemoteAudio(stream) {
    const a = state.audio;
    if (!a) return;
    if (a.remote) { a.remote.disconnect(); a.remote = null; a.analyserOtro = null; }
    if (stream && stream.getAudioTracks().length) {
      a.remote = state.ctx.createMediaStreamSource(stream);
      a.remote.connect(a.mixBus);
      // Su nivel, para saber si se cuela en este micro.
      a.analyserOtro = state.ctx.createAnalyser();
      a.analyserOtro.fftSize = 1024;
      a.remote.connect(a.analyserOtro);
    }
  }

  function meterLoop() {
    const buf = new Float32Array(state.audio.analyser.fftSize);
    const bar = $('#meter');
    // Además del medidor, el nivel de cada 100 ms (últimos 20 s): con él se avisa si el micro llega bajo o satura.
    let acum = { sq: 0, n: 0, pico: 0, otro: 0, desde: performance.now() };
    const bufOtro = new Float32Array(buf.length);
    let revisado = 0;
    const tick = () => {
      state.audio.analyser.getFloatTimeDomainData(buf);
      let peak = 0;
      let sq = 0;
      for (let i = 0; i < buf.length; i++) {
        const v = Math.abs(buf[i]);
        if (v > peak) peak = v;
        sq += v * v;
      }
      const db = 20 * Math.log10(peak || 1e-6);
      const pct = Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
      bar.style.width = `${pct}%`;
      bar.className = db > -3 ? 'clip' : db > -12 ? 'hot' : '';
      acum.sq += sq;
      acum.n += buf.length;
      acum.pico = Math.max(acum.pico, peak);
      if (state.audio.analyserOtro) {
        state.audio.analyserOtro.getFloatTimeDomainData(bufOtro);
        for (let i = 0; i < bufOtro.length; i++) acum.otro += bufOtro[i] * bufOtro[i];
      }
      const ahora = performance.now();
      if (ahora - acum.desde >= 100) {
        state.nivelMicro.push({ rms: 10 * Math.log10(acum.sq / acum.n || 1e-12), pico: 20 * Math.log10(acum.pico || 1e-6), otro: 10 * Math.log10(acum.otro / acum.n || 1e-12) });
        if (state.nivelMicro.length > 200) state.nivelMicro.shift();
        acum = { sq: 0, n: 0, pico: 0, otro: 0, desde: ahora };
      }
      if (ahora - revisado >= 1000) { revisado = ahora; revisarMicro(); }
      requestAnimationFrame(tick);
    };
    tick();
  }

  /** Aviso si la voz llega baja o satura (en mi imagen, y a la otra persona por el estado). */
  function revisarMicro() {
    const pista = state.localStream?.getAudioTracks()[0];
    if (pista && !pista.enabled) return; // silenciado: no se mide
    revisarEco();
    const { estado, vozDb } = Llamada.nivelDelMicro(state.nivelMicro);
    if (estado === null || estado === state.micEstado) return;
    ponerMicEstado(estado, vozDb);
  }
  function ponerMicEstado(estado, vozDb) {
    state.micEstado = estado;
    state.micVozDb = vozDb;
    if (estado) Registro.anotar('micro', { estado, voz_db: vozDb });
    renderMicAviso();
    sendStatusSoon();
  }
  function renderMicAviso() {
    const aviso = $('#micAviso');
    aviso.textContent = [Llamada.avisoDeMicro(state.micEstado), Llamada.avisoDeEco(state.eco)].filter(Boolean).join(' · ');
    aviso.hidden = !aviso.textContent;
  }
  /** Tres segundos seguidos viéndolo para avisar, y 20 s sin verlo para quitar el aviso. */
  function revisarEco() {
    const hay = Llamada.fugaDeAudio(state.nivelMicro);
    if (hay) state.ecoVisto = localNow();
    state.ecoSeguidos = hay ? (state.ecoSeguidos || 0) + 1 : 0;
    const eco = state.eco ? localNow() - state.ecoVisto < 20000 : state.ecoSeguidos >= 3;
    if (eco === state.eco) return;
    state.eco = eco;
    Registro.anotar('eco-en-micro', { hay: eco });
    renderMicAviso();
    sendStatusSoon();
  }

  /** Convierte una hora local (ms) al reloj del AudioContext (s). */
  function ctxTimeFor(localMs) {
    const ctx = state.ctx;
    const ts = ctx.getOutputTimestamp ? ctx.getOutputTimestamp() : null;
    if (ts && ts.performanceTime > 0) {
      return ts.contextTime + (localMs - (performance.timeOrigin + ts.performanceTime)) / 1000;
    }
    return ctx.currentTime + (localMs - localNow()) / 1000;
  }
  function scheduleBeep(atCtx) {
    const osc = state.ctx.createOscillator();
    const g = state.ctx.createGain();
    osc.frequency.value = BEEP_HZ;
    g.gain.setValueAtTime(0, atCtx);
    g.gain.linearRampToValueAtTime(0.5, atCtx + 0.002);
    g.gain.setValueAtTime(0.5, atCtx + BEEP_SEC - 0.002);
    g.gain.linearRampToValueAtTime(0, atCtx + BEEP_SEC);
    osc.connect(g).connect(state.audio.recBus);
    osc.start(atCtx);
    osc.stop(atCtx + BEEP_SEC + 0.05);
  }

  // ------------------------------------------------------------------ sala y señalización
  async function join() {
    const name = $('#name').value.trim();
    const room = $('#room').value.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-');
    if (!name) throw new Error('Escribe tu nombre');
    if (!room) throw new Error('Escribe el nombre de la sala');
    localStorage.setItem('estudio.name', name);
    localStorage.setItem('estudio.room', room);
    localStorage.setItem('estudio.res', $('#resolution').value);
    localStorage.setItem('estudio.headphones', $('#headphones').checked ? '1' : '0');
    localStorage.setItem('estudio.recordCall', $('#recordCall').checked ? '1' : '0');
    state.me.name = name;
    state.room = room;

    $('#btnJoin').disabled = true;
    try {
      if (!state.localStream) await startPreview();
      guardarDispositivos();
      // Dentro del clic: necesario en iPad. Si un intento anterior de entrar falló a medias, se aprovecha el audio ya montado.
      if (state.audio) await state.ctx.resume(); else await setupAudio();
      const cfg = await fetch('/api/config').then((r) => r.json()).catch(() => null);
      if (cfg?.iceServers) state.iceServers = cfg.iceServers;
      state.publicUrl = cfg?.publicUrl || '';
      state.accessKey = cfg?.accessKey || '';
      state.hasTurn = !!cfg?.turn;
      avisarEspacio(cfg?.discoLibre);
      state.clock = await Clock.sample(12);
    } finally {
      $('#btnJoin').disabled = false;
    }
    // Muestras de reloj continuas (ligeras): la estimación usa la más rápida del último minuto.
    setInterval(() => { Clock.sample(2).then(updateClock).catch(() => {}); }, 5000);

    // Se conserva la clave en la dirección para que funcione al guardarla en la pantalla de inicio del iPad.
    const k = new URLSearchParams(location.search).get('k');
    history.replaceState(null, '', `?sala=${encodeURIComponent(room)}${k ? `&k=${encodeURIComponent(k)}` : ''}`);
    $('#setup').hidden = true;
    $('#studio').hidden = false;
    $('#roomName').textContent = room;
    $('#localName').textContent = `${name} (tú)`;
    $('#inviteLink').value = inviteUrl();
    esperarEnlace();
    updateClock(state.clock);
    Registro.iniciar({ room, peer: state.me.id, nombre: name, latido: latidoDatos });
    Registro.anotar('sala', {
      sala: room, nombre: name, dispositivo: state.me.device, resolucion: $('#resolution').value,
      micro: state.localStream?.getAudioTracks()[0]?.label, camara: state.localStream?.getVideoTracks()[0]?.label,
      auriculares: $('#headphones').checked ? 'si' : 'no',
    });
    connectEvents();
    cargarGuion();
    // Red de seguridad por si se pierde una orden de grabar o de parar (un corte justo entonces), y el
    // estado propio repetido de vez en cuando por si la otra página se perdió el último.
    setInterval(vigilarGrabacion, 5000);
    setInterval(sendStatus, 5000);
    setInterval(vigilarLlamada, 5000);
    window.addEventListener('beforeunload', (e) => {
      if (state.rec || state.uploaders.some((u) => !u.finished)) { e.preventDefault(); e.returnValue = ''; }
    });
  }

  /**
   * Mira cómo está la grabación de la sala en el servidor y corrige esta página si se perdió una orden:
   * empieza (un tramo sin pitido) si hay una grabación en marcha y no graba, y para si sigue grabando una
   * sesión que ya terminó. Se deja tiempo a la orden normal, que llega con cuenta atrás y pitido.
   */
  let vigilando = false;
  /** Avisa si falta sitio: al entrar, para un episodio entero; grabando, si el disco del PC se está llenando. */
  async function avisarEspacio(discoLibre) {
    const grabando = !!state.rec;
    try {
      // Que el navegador no borre lo guardado si el dispositivo anda justo de espacio.
      if (!grabando) navigator.storage?.persist?.().catch(() => {});
      const propio = grabando ? null : await navigator.storage?.estimate?.();
      const aviso = Llamada.avisoDeEspacio({ discoLibre, propio, grabando });
      // Grabando se mira cada 5 s: se repite como mucho una vez por minuto.
      if (!aviso || (grabando && localNow() - (avisarEspacio.ultimo || 0) < 60000)) return;
      if (grabando) avisarEspacio.ultimo = localNow();
      Registro.anotar('espacio-justo', { aviso });
      toast(aviso, grabando ? 'error' : 'warn', 15000);
    } catch { /* sin datos de espacio: no se avisa */ }
  }

  async function vigilarGrabacion() {
    if (vigilando || state.rec?.stopping) return;
    vigilando = true;
    try {
      const r = await fetch(`/api/rooms/${encodeURIComponent(state.room)}/sesion`, { cache: 'no-store' });
      if (!r.ok) return;
      const { session, discoLibre } = await r.json();
      if (state.rec) avisarEspacio(discoLibre);
      aplicarMarcas(session);   // por si se perdió el aviso de un tramo ✂ abierto o cerrado
      const accion = Llamada.alRecibirGrabacion({ recuperando: false, grabando: !!state.rec, miSesion: state.rec?.session.id, sesion: session });
      if (accion === 'nada' || Llamada.esPronto({ accion, sesion: session, ahora: serverNow() })) return;
      Registro.anotar('grabacion-corregida', { accion, sesion: session?.id });
      aplicarGrabacion(accion, session);
    } catch { /* sin conexión: se vuelve a mirar en unos segundos */ } finally {
      vigilando = false;
    }
  }

  /** Lleva a cabo lo que decidió Llamada.alRecibirGrabacion. */
  function aplicarGrabacion(accion, sesion) {
    // A una prueba de 10 s ya empezada no hace falta sumarse.
    if (sesion?.prueba && (accion === 'unirse' || accion === 'retomar')) return;
    if (accion === 'retomar' || accion === 'unirse') {
      if (accion === 'retomar') state.recuperando = false;   // una sola vez: las bienvenidas siguientes no arrancan otra
      // Si la hora de empezar aún no ha llegado, se empieza como siempre (con pitido); si ya pasó, como tramo tardío.
      const tarde = !(sesion.startAt - serverNow() > 500);
      toast(accion === 'retomar' ? 'Retomando la grabación…' : 'Hay una grabación en marcha: empiezas a grabar ya.', 'warn');
      startRecording(sesion, tarde ? { tarde: true, retomada: accion === 'retomar' } : {})
        .catch((err) => { console.error(err); toast(`No se pudo grabar: ${err.message}`, 'error'); });
    } else if (accion === 'parar') {
      toast('La grabación ya había terminado: se para también aquí.', 'warn');
      stopRecording(sesion);   // si su pitido final aún no ha sonado, se graba; si ya pasó, se para sin él
    } else if (accion === 'cambiar') {
      // Se para ya la sesión vieja y, en cuanto termina, se une a la nueva.
      stopRecording({ ...state.rec.session, stopAt: serverNow(), endBeepAt: null });
      setTimeout(() => aplicarGrabacion('unirse', sesion), 500);
    } else if (accion === 'terminada') {
      state.recuperando = false;
      marcarRecuperacion(null);
      toast('La grabación ya había terminado. Los archivos que no se llegaron a subir aparecen en «Grabaciones sin terminar de subir».', 'warn');
    }
  }

  /**
   * Si la llamada lleva un rato sin conectar (se perdió la oferta o la respuesta, o se cayó y no vuelve sola), se
   * rehace: esta página se pone a esperar una oferta y se la pide a la otra, igual que cuando alguien vuelve con
   * la llamada muerta. Cada intento espera el doble (hasta 2 min) para no insistir sin fin entre dos redes que no
   * conectan sin TURN. No afecta a la grabación local.
   */
  const ESPERA_LLAMADA_MS = 20000;
  function vigilarLlamada() {
    if (!state.pc || !state.remote) return;
    const accion = Llamada.alVigilarLlamada({
      estadoPc: state.pc.connectionState, msSinConectar: localNow() - state.sinConectarDesde, esperaMs: state.esperaLlamada,
      otroAusente: state.remoteAusente, salaConectada: state.events?.readyState === 1,
    });
    if (accion !== 'rehacer') return;
    Registro.anotar('llamada-atascada', { estado: state.pc.connectionState, ice: state.pc.iceConnectionState, s: Math.round((localNow() - state.sinConectarDesde) / 1000) });
    state.esperaLlamada = Math.min(state.esperaLlamada * 2, 120000);
    const otro = state.remote;
    state.rehaciendo = true;
    startCall(otro, false);
    sendSignal(otro.id, { reiniciar: true });
  }

  function updateClock(c) {
    state.clock = c;
    const el = $('#clockInfo');
    el.textContent = `sincronía ±${Math.max(1, Math.round(c.rtt / 2))} ms`;
    el.title = `Precisión estimada del reloj común (fuente: ${c.source})`;
    el.classList.toggle('bad', c.rtt / 2 > 40);
  }

  const enEstePc = () => ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);

  function inviteUrl() {
    // Siempre el enlace de internet. En el PC, mientras el túnel no está listo, no hay enlace que dar
    // (antes salía la IP de la wifi de casa y la otra persona no conectaba).
    if (!state.publicUrl && enEstePc()) return '';
    const origin = state.publicUrl || location.origin;
    // El enlace público lleva la clave de acceso; sin ella el estudio no se abre desde internet.
    const key = state.publicUrl ? (state.accessKey || '') : (new URLSearchParams(location.search).get('k') || '');
    return `${origin}${location.pathname}?sala=${encodeURIComponent(state.room)}${key ? `&k=${encodeURIComponent(key)}` : ''}`;
  }

  /** En el PC, si el túnel tarda, se pregunta cada 3 s hasta tener el enlace y entonces se pone en la casilla. */
  function esperarEnlace() {
    if (state.publicUrl || !enEstePc()) return;
    $('#inviteLink').placeholder = 'Preparando el enlace por internet…';
    const t = setInterval(async () => {
      const cfg = await fetch('/api/config').then((r) => r.json()).catch(() => null);
      if (!cfg?.publicUrl) return;
      clearInterval(t);
      state.publicUrl = cfg.publicUrl; state.accessKey = cfg.accessKey || '';
      $('#inviteLink').value = inviteUrl();
      toast('Enlace por internet listo: pulsa Copiar para enviarlo.');
    }, 3000);
  }

  /** Canal de eventos de la sala por WebSocket, con reconexión automática. */
  function connectEvents(attempt = 0) {
    const q = new URLSearchParams({ peer: state.me.id, name: state.me.name, device: state.me.device });
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/api/rooms/${encodeURIComponent(state.room)}/ws?${q}`);
    state.events = ws;
    let opened = false;
    const handlers = {
      welcome: onWelcome,
      'peer-joined': (p) => {
        const mismoRemoto = state.remote?.id === p.id;
        if (mismoRemoto) state.remoteAusente = false;
        const accion = Llamada.alEntrarOtro({ volvio: p.volvio, mismoRemoto, estadoPc: state.pc?.connectionState });
        Registro.anotar('persona-entra', { nombre: p.name, volvio: !!p.volvio, accion, pc: state.pc?.connectionState });
        if (accion === 'mantener') {
          // Solo se había caído el canal de la sala: la llamada (vídeo y audio) sigue, no se toca.
          toast(`${p.name} ha vuelto`);
          $('#remoteState').textContent = state.pc?.connectionState === 'connected' ? '' : 'reconectando…';
          return;
        }
        toast(`${p.name} ha entrado`);
        sendStatusSoon();   // que sepa enseguida si esta página graba
        startCall(p, false);
        // Misma página pero con su llamada muerta: se pide a la otra parte que ofrezca una nueva.
        if (p.volvio && mismoRemoto) { state.rehaciendo = true; sendSignal(p.id, { reiniciar: true }); }
      },
      'peer-away': ({ id, graciaMs }) => {
        if (state.remote?.id !== id) return;
        state.remoteAusente = true;
        Registro.anotar('persona-ausente', { nombre: state.remote.name, gracia_s: graciaMs / 1000, pc: state.pc?.connectionState });
        toast(`${state.remote.name} ha perdido la conexión con la sala. Se espera a que vuelva…`, 'warn');
      },
      'peer-left': ({ id }) => {
        if (state.remote?.id !== id) return;
        Registro.anotar('persona-sale', { nombre: state.remote.name });
        toast(`${state.remote.name} ha salido`, 'warn');
        closeCall();
        setRemote(null);
      },
      signal: onSignal,
      status: (d) => {
        if (d.from !== state.remote?.id) return;
        state.remoteStatus = d.status;
        state.remoteStatusAt = localNow();
        renderRemoteStatus();
      },
      'record-start': (d) => {
        aplicarMarcas(d);
        // Si esta página seguía grabando una sesión anterior (se perdió su parada), la cierra y empieza la nueva.
        if (state.rec && state.rec.session.id !== d.id) { aplicarGrabacion('cambiar', d); return; }
        startRecording(d).catch((err) => { console.error(err); toast(`Error al grabar: ${err.message}`, 'error'); });
      },
      'record-stop': (d) => { aplicarMarcas(d); stopRecording(d); },
      marca: (d) => {
        aplicarMarcas(d.session);
        if (d.de === state.me.id) return;   // quien la puso ya vio su aviso
        const aviso = Llamada.avisoDeMarca(d.marca, { propia: false });
        if (aviso) toast(aviso.texto, aviso.tipo);
      },
      guion: (d) => { if (d.de !== state.me.id) ponerGuion(d.guion); },
      'room-full': (d) => { state.roomFull = true; setConn('Sala llena'); toast(d.error, 'error'); },
    };
    ws.onopen = () => { opened = true; setConn('Conectado a la sala'); Registro.anotar('ws-abierto', { intento: attempt }); };
    ws.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      handlers[msg.event]?.(msg.data);
    };
    ws.onclose = (e) => {
      Registro.anotar('ws-cerrado', { codigo: e.code, motivo: e.reason, estuvo_abierto: opened });
      if (state.events !== ws || state.roomFull) return;
      setConn('Reconectando…');
      const next = opened ? 0 : attempt + 1;
      setTimeout(() => connectEvents(next), Math.min(1000 * 2 ** next, 15000));
    };
  }

  function onWelcome(d) {
    if (d.volvio) cargarGuion();   // por si cambió mientras no había conexión
    setConn('Conectado a la sala');
    sendStatusSoon();   // la otra persona ve enseguida si esta página graba o no
    if (d.inviteCopied) toast('Enlace de invitación copiado: pégalo en WhatsApp o en un correo para la otra persona.');
    if (d.peers.length) {
      const otro = d.peers[0];
      const accion = Llamada.alVolver({ volvio: d.volvio, mismoRemoto: state.remote?.id === otro.id, estadoPc: state.pc?.connectionState });
      Registro.anotar('bienvenida', { otro: otro.name, otro_ausente: !!otro.ausente, volvio: !!d.volvio, accion, pc: state.pc?.connectionState });
      // Si solo se cayó el canal de la sala y la llamada sigue viva, se conserva. Si no, soy el último en llegar: la inicio.
      if (accion !== 'mantener') startCall(otro, true);
      state.remoteAusente = !!otro.ausente;
    } else {
      closeCall();
      setRemote(null);
    }
    aplicarMarcas(d.session);
    // Al (re)entrar se mira la grabación de la sala: si se perdió la orden de grabar o de parar, se corrige ya.
    const accion = Llamada.alRecibirGrabacion({ recuperando: state.recuperando, grabando: !!state.rec, miSesion: state.rec?.session.id, sesion: d.session });
    if (accion !== 'nada') Registro.anotar('grabacion-en-curso', { accion, sesion: d.session?.id });
    if (accion !== 'parar' || !state.rec?.stopping) aplicarGrabacion(accion, d.session);
  }

  function setConn(text) { $('#connInfo').textContent = text; }

  /** Estado que se anota en cada latido (cada 30 s): si la página muere, el último latido dice cómo estaba. */
  function latidoDatos() {
    const v = state.localStream?.getVideoTracks()[0];
    const a = state.localStream?.getAudioTracks()[0];
    return {
      grabando: !!state.rec,
      grabadores: state.rec ? state.rec.recorders.map((r) => r.recorder.state).join('+') : '',
      sala_ws: state.events?.readyState,
      llamada: state.pc?.connectionState || 'ninguna',
      ice: state.pc?.iceConnectionState,
      con: state.remote?.name,
      cam: v?.readyState,
      cam_apagada: v?.muted,
      mic: a?.readyState,
      mic_etiqueta: a?.label,
      reloj_rtt_ms: Math.round(state.clock.rtt),
      subidas_pendientes: state.uploaders.filter((u) => !u.finished).length,
      subidas_con_error: state.uploaders.filter((u) => u.error).length,
      audio: state.ctx?.state,
      // Cuánto se ha quedado atrás el reloj del audio desde que empezó la grabación: si el audio se detuvo
      // (p. ej. una llamada en el iPad), el WAV tiene un hueco de ese tamaño y lo de detrás va adelantado.
      audio_retraso_ms: state.rec?.worklet?.startCtx && state.ctx
        ? Math.round((localNow() - state.rec.startLocal) - (state.ctx.currentTime - state.rec.worklet.startCtx) * 1000) : undefined,
      otro_graba: state.remoteStatus ? !!state.remoteStatus.recording : undefined,
      // Lo que lleva la pista más grande: si la página muere, el último latido dice con cuánto (ver el límite de 4 GB).
      pista_mayor_mb: state.rec ? Math.round(Math.max(0, ...state.uploaders.filter((u) => !u.finished).map((u) => u.bytesTotal)) / 1048576) : undefined,
      mic_nivel: state.micEstado || undefined,
      mic_voz_db: state.micVozDb ?? undefined,
    };
  }

  /** Anota cuando la cámara o el micro se paran o se quedan sin señal (un fallo así cortaría la grabación). */
  function vigilarPistas(stream) {
    for (const t of stream.getTracks()) {
      t.addEventListener('ended', () => Registro.anotar('error', { mensaje: `pista ${t.kind} terminada`, etiqueta: t.label }));
      t.addEventListener('mute', () => Registro.anotar('pista-sin-senal', { tipo: t.kind }));
      t.addEventListener('unmute', () => Registro.anotar('pista-con-senal', { tipo: t.kind }));
    }
  }

  function sendSignal(to, data) {
    // `cid` identifica esta llamada (la de ahora, no la que haya cuando le toque salir): permite a la otra parte
    // distinguir mensajes de una llamada anterior.
    const body = JSON.stringify({ from: state.me.id, to, data: { cid: state.callId, ...data } });
    // En orden, y con dos reintentos si la red falla un instante: una oferta perdida deja la llamada sin conectar.
    const enviar = async () => {
      for (let intento = 0; ; intento++) {
        try {
          const r = await fetch(`/api/rooms/${encodeURIComponent(state.room)}/signal`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
          if (r.status < 500) return;
          throw new Error(`HTTP ${r.status}`);
        } catch (err) {
          if (intento >= 2) throw err;
          await sleep(400 * (intento + 1));
        }
      }
    };
    state.signalChain = state.signalChain.then(enviar).catch((err) => Registro.anotar('senal-no-enviada', { mensaje: err.message }));
    return state.signalChain;
  }

  function closeCall() {
    if (state.pc) { state.pc.onicecandidate = null; state.pc.ontrack = null; state.pc.close(); }
    clearInterval(state.clockPing);
    state.pc = null;
    state.pendingCandidates = [];
    connectRemoteAudio(null);
  }

  function startCall(peer, offerer) {
    closeCall();
    state.offerer = offerer;
    state.callId = randomId();
    state.remoteCid = null;
    if (offerer) state.rehaciendo = false;
    state.sinConectarDesde = localNow();
    setRemote({ ...peer, stream: new MediaStream() });
    const pc = new RTCPeerConnection({ iceServers: state.iceServers });
    state.pc = pc;
    Registro.anotar('llamada-inicia', { con: peer.name, ofrece: offerer, cid: state.callId });
    pc.oniceconnectionstatechange = () => Registro.anotar('ice', { estado: pc.iceConnectionState });
    pc.onsignalingstatechange = () => Registro.anotar('senalizacion', { estado: pc.signalingState });
    for (const t of state.localStream.getTracks()) pc.addTrack(t, state.localStream);
    // Prioriza calidad de la llamada sin afectar a la grabación local (que usa la cámara directamente).
    for (const s of pc.getSenders()) {
      if (s.track?.kind === 'video') {
        const p = s.getParameters();
        p.encodings = p.encodings?.length ? p.encodings : [{}];
        p.encodings[0].maxBitrate = 2_500_000;
        s.setParameters(p).catch(() => {});
      }
    }
    setupClockChannel(pc);
    pc.onicecandidate = (e) => { if (e.candidate) sendSignal(peer.id, { candidate: e.candidate.toJSON() }); };
    pc.ontrack = (e) => {
      const stream = state.remote.stream;
      if (!stream.getTracks().includes(e.track)) stream.addTrack(e.track);
      $('#remoteVideo').srcObject = stream;
      $('#remoteVideo').play().catch(() => {});
      if (e.track.kind === 'audio') connectRemoteAudio(stream);
    };
    let antes = pc.connectionState;
    pc.onconnectionstatechange = () => {
      if (state.pc !== pc) return;   // una llamada ya sustituida no cambia nada
      const st = pc.connectionState;
      Registro.anotar('llamada', { estado: st });
      $('#remoteState').textContent = { connected: '', connecting: 'conectando…', failed: 'sin conexión de vídeo', disconnected: 'reconectando…' }[st] ?? st;
      if (st === 'connected') { state.rehaciendo = false; state.esperaLlamada = ESPERA_LLAMADA_MS; reportRoute(pc); }
      else if (antes === 'connected') state.sinConectarDesde = localNow();   // el plazo de la vigilancia cuenta desde que se cayó
      antes = st;
      if (st === 'failed') {
        if (state.offerer) pc.restartIce();
        toast(state.hasTurn
          ? 'No se pudo conectar la llamada. Reintentando…'
          : 'La llamada no conecta entre estas dos redes. Configura un servidor TURN (ver README). La grabación local funciona igualmente.', 'warn');
      }
    };
    pc.onnegotiationneeded = async () => {
      if (!state.offerer || state.pc !== pc) return;
      try {
        await pc.setLocalDescription();
        sendSignal(peer.id, { description: pc.localDescription.toJSON() });
      } catch (err) { console.error(err); }
    };
  }

  /**
   * Canal de datos directo para afinar el reloj: si la otra persona está en el mismo PC que el servidor
   * (su reloj es casi exacto), sus respuestas son muestras de reloj con menos latencia que pasar por el túnel.
   */
  function setupClockChannel(pc) {
    let ch;
    try { ch = pc.createDataChannel('reloj', { negotiated: true, id: 0, ordered: false, maxRetransmits: 0 }); } catch { return; }
    ch.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m.t === 'ping') {
        // Solo responde quien tiene un reloj de referencia fiable (±2 ms).
        if (state.clock.rtt < 4) ch.send(JSON.stringify({ t: 'pong', t0: m.t0, server: serverNow(), q: state.clock.rtt }));
      } else if (m.t === 'pong' && m.q < 4) {
        Clock.addSample({ t0: m.t0, server: m.server, t1: localNow(), source: 'directo' });
        updateClock(Clock.estimate());
      }
    };
    ch.onopen = () => {
      clearInterval(state.clockPing);
      state.clockPing = setInterval(() => {
        if (ch.readyState === 'open' && state.clock.rtt >= 4) ch.send(JSON.stringify({ t: 'ping', t0: localNow() }));
      }, 1000);
    };
  }

  /** Indica si la llamada va directa o retransmitida por TURN. */
  async function reportRoute(pc) {
    try {
      const stats = await pc.getStats();
      let pair = null;
      stats.forEach((r) => { if (r.type === 'transport' && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId); });
      if (!pair) stats.forEach((r) => { if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r; });
      const local = pair && stats.get(pair.localCandidateId);
      const relay = local?.candidateType === 'relay';
      Registro.anotar('ruta', { tipo: relay ? 'TURN' : 'directa', candidato: local?.candidateType });
      $('#routeInfo').textContent = relay ? 'llamada vía TURN' : 'llamada directa';
      $('#routeInfo').hidden = false;
    } catch { /* sin estadísticas */ }
  }

  async function onSignal({ from, data }) {
    if (!state.remote || state.remote.id !== from) return;
    // La otra parte rehízo su llamada como respondedora y pide que ofrezca una nueva (o decidimos por desempate).
    if (data.reiniciar) {
      const accion = Llamada.alPedirReinicio({ yoTambienRehago: !!state.rehaciendo, miId: state.me.id, otroId: from });
      Registro.anotar('reinicio-pedido', { accion });
      if (accion === 'ofrecer') startCall(state.remote, true);
      return;
    }
    const esOferta = data.description?.type === 'offer';
    // Una oferta de otra conexión de la misma persona: se rehace la llamada de cero en lugar de mezclarla con la actual.
    if (esOferta && Llamada.ofertaNueva({ cidActual: state.remoteCid, cidMensaje: data.cid })) {
      Registro.anotar('oferta-nueva', { cid: data.cid });
      startCall(state.remote, false);
    }
    // Mensajes sueltos (candidatos) de una llamada anterior que ya no existe: se ignoran.
    if (Llamada.esDeLlamadaAnterior({ cidActual: state.remoteCid, cidMensaje: data.cid, esOferta })) return;
    if (data.cid) state.remoteCid = data.cid;
    if (!state.pc) return;
    const pc = state.pc;
    try {
      if (data.description) {
        await pc.setRemoteDescription(data.description);
        if (data.description.type === 'offer') {
          await pc.setLocalDescription();
          sendSignal(from, { description: pc.localDescription.toJSON() });
        }
        for (const c of state.pendingCandidates.splice(0)) await pc.addIceCandidate(c).catch(() => {});
      } else if (data.candidate) {
        if (pc.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {});
        else state.pendingCandidates.push(data.candidate);
      }
    } catch (err) { console.error('señalización', err); }
  }

  function setRemote(peer) {
    if (peer?.id !== state.remote?.id) state.remoteStatus = null;
    state.remote = peer;
    $('#remoteName').textContent = peer ? `${peer.name}${peer.device ? ` · ${peer.device}` : ''}` : '';
    $('#waiting').hidden = !!peer;
    $('#remoteState').textContent = peer ? 'conectando…' : '';
    if (!peer) { $('#remoteVideo').srcObject = null; state.remoteStatus = null; renderRemoteStatus(); }
  }

  // ------------------------------------------------------------------ grabación
  /*
   * Formato de la grabación. Edge y Chrome, en WebM con H.264: en MP4 su grabador cierra la página cuando el
   * archivo llega a 4 GB (unos 58 min a 1080p; así se cortaron varias grabaciones, y está reproducido con
   * prueba-4gb.html). El WebM no tiene ese límite y el editor lo pasa a MP4 sin recodificar al importar.
   * Safari (el iPad) sigue en MP4, que ahí no da problemas.
   */
  const esChromium = !isIOS && /Chrome\//.test(navigator.userAgent);
  function pickMime(kind) {
    const mp4 = [
      'video/mp4;codecs=avc1.640028,mp4a.40.2',
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/mp4;codecs=avc1,mp4a.40.2',
    ];
    const webm = [
      'video/webm;codecs=h264,opus',
      'video/webm;codecs=avc1,opus',
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
    ];
    const video = esChromium ? [...webm, ...mp4, 'video/mp4'] : [...mp4, ...webm, 'video/mp4'];
    const list = kind === 'video' ? video : ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'];
    return list.find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
  }

  async function requestRecord(action, extra = {}) {
    const r = await fetch(`/api/rooms/${encodeURIComponent(state.room)}/record`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, from: state.me.id, ...extra }),
    });
    const j = await r.json();
    if (!r.ok) throw Object.assign(new Error(j.error || 'Error'), { status: r.status });
  }

  /**
   * Empieza a grabar. Con `tarde` (retomar tras la caída de la página, o unirse a una grabación que ya estaba en
   * marcha) se graba ya mismo, sin cuenta atrás, sin pitido ni destello (sonarían en mitad de la conversación) y
   * como un tramo nuevo de la misma sesión. `retomada` dice que viene de una caída de la página.
   * La sincronía con el resto sigue saliendo de la hora de inicio de cada pista y de la grabación de la llamada.
   */
  async function startRecording(sessionServidor, { tarde = false, retomada = false } = {}) {
    if (state.rec) return;
    // Se libera el espacio de grabaciones anteriores ya subidas, sin esperar: borrar varios GB tarda, la segunda
    // toma podía perderse el pitido y, como `state.rec` aún no estaba puesto, otra orden (la comprobación de cada
    // 5 s, una reconexión) arrancaba una segunda grabación sobre los mismos archivos.
    const subidas = state.uploaders.filter((u) => u.finished);
    state.uploaders = state.uploaders.filter((u) => !u.finished);
    for (const u of subidas) u.deleteLocal().catch(() => {});

    const startLocal = tarde ? localNow() + 500 : sessionServidor.startAt - state.clock.offset;
    const beepLocal = tarde ? null : sessionServidor.beepAt - state.clock.offset;
    // Para este dispositivo la «hora de inicio programada» es la real; sin claqueta no hay pitido que medir.
    const session = tarde ? { ...sessionServidor, startAt: startLocal + state.clock.offset, beepAt: null } : sessionServidor;
    const res = RESOLUTIONS[$('#resolution').value] || RESOLUTIONS['1080'];
    const vs = state.localStream.getVideoTracks()[0].getSettings();
    const base = {
      room: state.room, session: session.id, participant: state.me.id, name: state.me.name, device: state.me.device,
      // Con qué se grabó, para saberlo al editar (session.json).
      micro: state.localStream.getAudioTracks()[0]?.label || '', camara: state.localStream.getVideoTracks()[0]?.label || '',
      ...(retomada ? { retomada: true } : tarde ? { tarde: true } : {}),
      ...(session.prueba ? { prueba: true } : {}),
    };
    const rec = { session, startLocal, recorders: [], worklet: null, canvasTimer: null, stopping: false, tarde };
    state.rec = rec;
    // Marca de recuperación: si esta página muere grabando, la siguiente podrá ofrecer retomar.
    const marca = () => marcarRecuperacion({ grabando: true, sala: state.room, nombre: state.me.name, sesion: session.id });
    if (!session.prueba) { marca(); rec.marcaTimer = setInterval(marca, 5000); }
    ocultarRevision();
    Registro.anotar('grabacion-inicio', { sesion: session.id, resolucion: `${vs.width}x${vs.height}`, fps: vs.frameRate, tarde, retomada });
    requestWakeLock();
    setRecordingUi('armed');
    try {
      await prepararGrabadores(rec, base, vs, res, beepLocal);
    } catch (err) {
      rec.fallo = true;
      Registro.anotar('error', { mensaje: String(err.message) });
      if (state.rec === rec && !rec.stopping) {
        setRecordingUi('recording'); // conservar el botón de parada
        timerLoop();
      }
      throw err;
    }
  }

  async function prepararGrabadores(rec, base, vs, res, beepLocal) {
    const { session, startLocal, tarde } = rec;

    // 1) Cámara + micrófono en alta calidad
    const camStream = new MediaStream([state.localStream.getVideoTracks()[0], state.audio.recDest.stream.getAudioTracks()[0]]);
    const vMime = pickMime('video');
    rec.recorders.push(makeRecorder(camStream, {
      ...base, kind: 'camara', mime: vMime, width: vs.width, height: vs.height, frameRate: vs.frameRate,
    }, { videoBitsPerSecond: res.bitrate, audioBitsPerSecond: 256_000 }));

    // 2) Audio WAV sin pérdida (con inicio exacto por muestra)
    const wav = new TrackUploader({ ...base, kind: 'audio', format: 'wav', mime: 'audio/wav', sampleRate: state.ctx.sampleRate, channels: 1 });
    addUploader(wav);
    const node = new AudioWorkletNode(state.ctx, 'pcm-recorder', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
    const sink = state.ctx.createGain(); sink.gain.value = 0;
    state.audio.recBus.connect(node); node.connect(sink).connect(state.ctx.destination);
    const pcm = { node, sink, uploader: wav, parts: [], samples: 0, total: 0, startedAtServer: null, startCtx: 0, session };
    rec.worklet = pcm;
    node.port.onmessage = (e) => onPcmMessage(pcm, e.data);
    await wav.start();
    if (state.rec !== rec || rec.stopping) return;
    const startCtx = ctxTimeFor(startLocal);
    pcm.startCtx = startCtx;
    node.port.postMessage({ cmd: 'start', at: startCtx });

    // 3) La llamada (las dos cámaras lado a lado + audio mezclado), como referencia
    if ($('#recordCall').checked) {
      const canvas = document.createElement('canvas');
      canvas.width = 1280; canvas.height = 720;
      const c2d = canvas.getContext('2d');
      const draw = () => drawComposite(c2d, canvas);
      draw();
      rec.canvasTimer = setInterval(draw, 1000 / 30);
      const cStream = canvas.captureStream(30);
      const mixed = new MediaStream([cStream.getVideoTracks()[0], state.audio.mixDest.stream.getAudioTracks()[0]]);
      rec.recorders.push(makeRecorder(mixed, { ...base, kind: 'llamada', mime: vMime, width: 1280, height: 720, frameRate: 30 },
        { videoBitsPerSecond: 4_000_000, audioBitsPerSecond: 192_000 }));
    }

    for (const r of rec.recorders) await r.uploader.start();
    if (state.rec !== rec || rec.stopping) return;

    // Claqueta digital: pitido de 1 kHz en todas las grabaciones a la misma hora del servidor.
    if (!tarde) scheduleBeep(ctxTimeFor(beepLocal));

    // Cuenta atrás y arranque sincronizado.
    const wait = startLocal - localNow();
    if (wait < 0 && !tarde) toast('La orden de grabar llegó tarde; se sincronizará con el pitido.', 'warn');
    if (!tarde) countdown(startLocal);
    setTimeout(() => {
      if (state.rec !== rec || rec.stopping) return;
      for (const r of rec.recorders) {
        r.startedAtServer = serverNow();
        try { r.recorder.start(1000); } catch (err) {
          r.error = true;
          Registro.anotar('error', { mensaje: String(err.message), pista: r.info.kind });
          toast(`No se pudo iniciar ${r.info.kind}. Revisá la grabación.`, 'error');
          continue;
        }
        r.uploader.anotarInicio(r.startedAtServer);   // queda en el servidor aunque esta página muera
      }
      setRecordingUi('recording');
      timerLoop();
    }, Math.max(0, wait));
    if (!tarde) setTimeout(flash, Math.max(0, beepLocal - localNow()));
  }

  function makeRecorder(stream, info, opts) {
    const uploader = new TrackUploader(info);
    addUploader(uploader);
    let recorder;
    try { recorder = new MediaRecorder(stream, { mimeType: info.mime, ...opts }); } catch {
      recorder = new MediaRecorder(stream, opts);
      info.mime = recorder.mimeType;
    }
    const r = { recorder, uploader, info, startedAtServer: null, endedAtServer: null, beepAt: state.rec.session.beepAt };
    recorder.ondataavailable = (e) => {
      if (e.data.size) r.ultimo = localNow();
      if (!info.mime && e.data.type) info.mime = e.data.type;
      uploader.push(e.data);
    };
    recorder.onstart = () => Registro.anotar('grabador-inicio', { pista: info.kind, mime: info.mime });
    recorder.onstop = () => {
      Registro.anotar('grabador-fin', { pista: info.kind });
      // Se espera a que se guarde el último trozo antes de cerrar la pista.
      setTimeout(() => uploader.finish(finishInfo(r.startedAtServer, r.endedAtServer, r.beepAt, r.endBeepAt)), 200);
    };
    recorder.onerror = (e) => {
      r.error = true;
      Registro.anotar('error', { mensaje: `grabador ${info.kind}: ${e.error?.message || e.error?.name || ''}` });
      toast(`Error del grabador (${info.kind}): ${e.error?.message || ''}`, 'error');
    };
    return r;
  }

  // Los tiempos son orientativos (el evento "start" de MediaRecorder puede llegar tarde);
  // la referencia exacta para sincronizar es el pitido.
  function finishInfo(startedAtServer, endedAtServer, beepAt, endBeepAt) {
    return {
      startedAtServer, endedAtServer,
      beepOffsetSec: beepAt && startedAtServer ? (beepAt - startedAtServer) / 1000 : null,
      endBeepOffsetSec: endBeepAt && startedAtServer ? (endBeepAt - startedAtServer) / 1000 : null,
      clockRttMs: state.clock.rtt,
      userAgent: navigator.userAgent,
    };
  }

  function onPcmMessage(pcm, msg) {
    if (msg.type === 'started') {
      // Mismo dominio de reloj que el pitido: el inicio exacto respecto a la hora programada.
      pcm.startedAtServer = pcm.session.startAt + (msg.time - pcm.startCtx) * 1000;
      pcm.uploader.anotarInicio(pcm.startedAtServer);
    } else if (msg.type === 'data') {
      if (pcm.cerrado) return;
      if (msg.samples.length) pcm.ultimo = localNow();
      pcm.parts.push(msg.samples);
      pcm.samples += msg.samples.length;
      if (pcm.samples >= state.ctx.sampleRate) flushPcm(pcm);   // ~1 s por trozo
    } else if (msg.type === 'stopped') {
      cerrarPcm(pcm);
    }
  }

  /** Cierra el WAV: sube lo que quede y lo da por terminado. Una sola vez. */
  function cerrarPcm(pcm) {
    if (pcm.cerrado) return;
    pcm.cerrado = true;
    flushPcm(pcm);
    const inicio = pcm.startedAtServer;
    const endedAtServer = inicio === null ? null : inicio + (pcm.total / state.ctx.sampleRate) * 1000;
    pcm.uploader.finish(finishInfo(inicio, endedAtServer, pcm.session.beepAt, pcm.endBeepAt));
    pcm.node.disconnect(); pcm.sink.disconnect();
    try { state.audio.recBus.disconnect(pcm.node); } catch { /* ya desconectado */ }
  }

  function flushPcm(pcm) {
    if (!pcm.samples) return;
    const out = new Int16Array(pcm.samples);
    let o = 0;
    for (const part of pcm.parts) {
      for (let i = 0; i < part.length; i++) {
        const v = Math.max(-1, Math.min(1, part[i]));
        out[o++] = v < 0 ? v * 0x8000 : v * 0x7fff;
      }
    }
    pcm.total += pcm.samples;
    pcm.parts = []; pcm.samples = 0;
    pcm.uploader.push(new Blob([out.buffer], { type: 'application/octet-stream' }));
  }

  function stopRecording(session) {
    const rec = state.rec;
    if (!rec || rec.stopping) return;
    rec.stopping = true;
    // Una parada normal no debe dejar marca de «se cerró grabando».
    clearInterval(rec.marcaTimer);
    marcarRecuperacion(null);
    Registro.anotar('grabacion-fin', { sesion: session.id });
    const stopLocal = (session.stopAt || serverNow()) - state.clock.offset;
    // Pitido final: con el inicial permite medir y corregir la deriva entre los relojes de los dispositivos.
    const endBeepLocal = session.endBeepAt ? session.endBeepAt - state.clock.offset : null;
    const endBeepAt = endBeepLocal && endBeepLocal - localNow() > 50 && stopLocal - endBeepLocal > 0.3 * 1000 ? session.endBeepAt : null;
    if (endBeepAt) {
      scheduleBeep(ctxTimeFor(endBeepLocal));
      setTimeout(flash, endBeepLocal - localNow());
    }
    for (const r of rec.recorders) r.endBeepAt = endBeepAt;
    if (rec.worklet) {
      rec.worklet.endBeepAt = endBeepAt;
      rec.worklet.node.port.postMessage({ cmd: 'stop', at: ctxTimeFor(stopLocal) });
    }
    setRecordingUi('stopping');
    setTimeout(() => {
      for (const r of rec.recorders) {
        if (r.recorder.state !== 'inactive') { r.endedAtServer = serverNow(); r.recorder.stop(); }
        else if (!r.uploader.finishInfo) r.uploader.finish(finishInfo(r.startedAtServer, null, null, null));   // no llegó a arrancar, o murió
      }
      clearInterval(rec.canvasTimer);
      state.rec = null;
      releaseWakeLock();
      setRecordingUi('idle');
      toast(rec.session.prueba ? 'Prueba terminada. Comprobando los archivos…' : 'Grabación terminada. Subiendo archivos…');
      seguirRevision(rec.session.id);
      // Con el audio detenido (en el iPad: una llamada, Siri…) el aviso de parada del WAV no llega nunca y la
      // pista se quedaba sin cerrar. Se le da un momento y se cierra con lo que haya.
      setTimeout(() => {
        if (!rec.worklet || rec.worklet.cerrado) return;
        Registro.anotar('wav-cerrado-sin-aviso', { audio: state.ctx?.state });
        cerrarPcm(rec.worklet);
      }, 3000);
    }, Math.max(0, stopLocal - localNow()));
  }

  function drawComposite(c, canvas) {
    const W = canvas.width; const H = canvas.height;
    c.fillStyle = '#111'; c.fillRect(0, 0, W, H);
    const tiles = [
      { video: $('#localVideo'), name: state.me.name },
      { video: $('#remoteVideo'), name: state.remote?.name || '' },
    ];
    const tw = W / 2; const th = (tw * 9) / 16; const ty = (H - th) / 2;
    tiles.forEach((t, i) => {
      const v = t.video; const x = i * tw;
      if (v && v.videoWidth && v.readyState >= 2) {
        // Recorte tipo "cover" para rellenar el recuadro 16:9.
        const vr = v.videoWidth / v.videoHeight; const tr = tw / th;
        let sw = v.videoWidth; let sh = v.videoHeight; let sx = 0; let sy = 0;
        if (vr > tr) { sw = sh * tr; sx = (v.videoWidth - sw) / 2; } else { sh = sw / tr; sy = (v.videoHeight - sh) / 2; }
        c.drawImage(v, sx, sy, sw, sh, x, ty, tw, th);
      }
      if (t.name) {
        c.font = '600 22px system-ui, sans-serif';
        const w = c.measureText(t.name).width + 20;
        c.fillStyle = 'rgba(0,0,0,.55)'; c.fillRect(x + 12, ty + th - 44, w, 32);
        c.fillStyle = '#fff'; c.fillText(t.name, x + 22, ty + th - 21);
      }
    });
  }

  // ------------------------------------------------------------------ interfaz de grabación
  function setRecordingUi(mode) {
    const btn = $('#btnRecord');
    btn.dataset.mode = mode;
    btn.classList.remove('confirm');
    btn.textContent = { idle: '● Grabar', armed: 'Preparando…', stopping: 'Terminando…' }[mode] || '■ Detener';
    btn.disabled = mode === 'armed' || mode === 'stopping';
    $('#btnPrueba').disabled = mode !== 'idle';
    if (mode !== 'recording') { $('#marcaTexto').hidden = true; renderGuion(); }
    $('#recBadge').hidden = mode !== 'recording' && mode !== 'stopping';
    document.body.classList.toggle('recording', mode === 'recording');
    sendStatus();
  }

  function countdown(startLocal) {
    const el = $('#countdown');
    el.hidden = false;
    const tick = () => {
      const left = startLocal - localNow();
      if (left <= 0) { el.hidden = true; return; }
      el.textContent = Math.ceil(left / 1000);
      setTimeout(tick, 100);
    };
    tick();
  }

  function flash() {
    const el = $('#flash');
    el.classList.remove('on'); void el.offsetWidth; el.classList.add('on');
  }

  function problemaDeGrabacion() {
    const rec = state.rec;
    if (!rec) return 'inactiva';
    if (rec.stopping) return 'terminando';
    return Llamada.saludGrabacion({
      ahora: localNow(), inicio: rec.startLocal, fallo: rec.fallo, audio: state.ctx.state,
      micro: state.localStream.getAudioTracks()[0], camara: state.localStream.getVideoTracks()[0],
      ultimoPCM: rec.worklet?.ultimo, videos: rec.recorders.map(r => ({
        tipo: r.info.kind === 'camara' ? 'cámara' : 'llamada',
        activo: r.recorder.state === 'recording', ultimo: r.ultimo, error: r.error,
      })),
    });
  }

  function timerLoop() {
    const rec = state.rec;
    if (!rec) { $('#timer').textContent = '00:00:00'; renderRemoteStatus(); renderMarcas(); return; }
    const problema = problemaDeGrabacion();
    if (rec.problema !== problema) {
      rec.problema = problema;
      $('#recBadge').textContent = problema ? (problema === 'comprobando' || rec.stopping ? problema : '⚠ ' + problema) : rec.session.prueba ? '● PRUEBA' : '● REC';
      if (problema && problema !== 'comprobando' && !rec.stopping) toast(`⚠ La grabación tiene un problema: ${problema}.`, 'error', 10000);
      Registro.anotar('salud-grabacion', { problema: problema || 'ok' });
      sendStatusSoon();
    }
    $('#timer').textContent = fmtTime(localNow() - rec.startLocal);
    renderRemoteStatus();
    renderMarcas();
    setTimeout(timerLoop, 250);
  }

  // ------------------------------------------------------------------ marcas en vivo
  // ✂ abre un tramo para cortar y lo cierra la siguiente pulsación (de cualquiera de los dos); ★ marca un buen
  // momento (lo de justo antes). Quedan en la sesión con la hora del servidor y el editor las convierte en
  // propuestas de corte y en guías del proyecto. En el PC, también con las teclas C y B.
  async function marcar(tipo) {
    if (!state.rec || state.rec.stopping) return;
    const cuerpo = { tipo, from: state.me.id, hora: serverNow() };
    if (tipo === 'corte') cuerpo.accion = state.corteAbierto ? 'cerrar' : 'abrir';
    try {
      const r = await fetch(`/api/rooms/${encodeURIComponent(state.room)}/marca`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cuerpo),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'Error');
      aplicarMarcas(j.session);
      const aviso = Llamada.avisoDeMarca(j.marca, { propia: true });
      if (aviso) toast(aviso.texto, aviso.tipo);
      Registro.anotar('marca', { tipo, accion: cuerpo.accion || '' });
      if (tipo === 'bueno' && j.marca) pedirTexto(j.marca.hora);
    } catch (err) {
      toast(`No se pudo marcar: ${err.message}`, 'error');
    }
  }

  function aplicarMarcas(sesion) {
    state.corteAbierto = (sesion && sesion.recording !== false && sesion.corteAbierto) || null;
    renderMarcas();
    const hechos = (sesion && sesion.recording !== false && sesion.temas) || [];
    if (hechos.join('\n') !== (state.temasHechos || []).join('\n')) { state.temasHechos = hechos; renderGuion(); }
  }

  async function mandarMarca(cuerpo) {
    const r = await fetch(`/api/rooms/${encodeURIComponent(state.room)}/marca`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ from: state.me.id, ...cuerpo }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || 'Error');
    return j;
  }

  /** Tras una ★, una casilla para decir en dos palabras qué fue. Se va sola a los 20 s si no se usa. */
  function pedirTexto(hora) {
    const campo = $('#marcaTextoCampo');
    // Si aún se está escribiendo lo de la ★ anterior, se guarda antes de pasar a esta.
    if (!$('#marcaTexto').hidden && campo.value.trim()) guardarTexto();
    state.marcaHora = hora;
    campo.value = '';
    $('#marcaTexto').hidden = false;
    clearTimeout(pedirTexto.t);
    pedirTexto.t = setTimeout(() => { if (document.activeElement !== campo && !campo.value) $('#marcaTexto').hidden = true; }, 20000);
  }
  async function guardarTexto() {
    const texto = $('#marcaTextoCampo').value.trim();
    const hora = state.marcaHora;
    $('#marcaTexto').hidden = true;
    $('#marcaTextoCampo').blur();
    if (!texto) return;
    try { await mandarMarca({ tipo: 'texto', hora, texto }); toast(`★ ${texto}`); } catch (err) { toast(`No se guardó el texto de la ★: ${err.message}`, 'error'); }
  }

  // ------------------------------------------------------------------ guion compartido
  async function cargarGuion() {
    try { ponerGuion(await fetch(`/api/rooms/${encodeURIComponent(state.room)}/guion`, { cache: 'no-store' }).then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); })); } catch { /* se queda el que había */ }
  }
  function ponerGuion(g) {
    state.guion = g;
    renderGuion();
    if (!$('#guionEditar').hidden) toast('La otra persona cambió el guion mientras lo editabas.', 'warn');
  }
  function renderGuion() {
    const { temas, notas } = state.guion;
    const graba = !!state.rec && !state.rec.stopping && !state.rec.session.prueba;
    const hechos = state.temasHechos || [];
    $('#guionAyuda').textContent = !temas.length && !notas ? 'Los temas del episodio, a la vista de los dos. Al grabar, marca cada uno cuando lo empiecen: salen como capítulos de YouTube.'
      : graba && temas.length ? 'Pulsa «Empezar» cuando pasen a cada tema.' : '';
    const lista = $('#guionTemas');
    lista.innerHTML = '';
    for (const t of temas) {
      const li = document.createElement('li');
      li.textContent = t;
      const hecho = hechos.includes(t);
      li.className = hecho ? (hechos[hechos.length - 1] === t ? 'ahora' : 'hecho') : '';
      if (graba && !hecho) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'secondary'; b.textContent = 'Empezar';
        b.onclick = async () => {
          b.disabled = true;
          try { aplicarMarcas((await mandarMarca({ tipo: 'tema', texto: t, hora: serverNow() })).session); } catch (err) { b.disabled = false; toast(`No se pudo marcar el tema: ${err.message}`, 'error'); }
        };
        li.appendChild(b);
      } else if (hecho) li.append(' ✓');
      lista.appendChild(li);
    }
    $('#guionNotas').textContent = notas;
  }
  function editarGuion(abrir) {
    $('#guionEditar').hidden = !abrir;
    $('#guionVer').hidden = abrir;
    $('#btnGuion').hidden = abrir;
    if (abrir) { $('#guionTemasCampo').value = state.guion.temas.join('\n'); $('#guionNotasCampo').value = state.guion.notas; }
  }
  async function guardarGuion() {
    const cuerpo = { from: state.me.id, version: state.guion.version, temas: $('#guionTemasCampo').value.split('\n'), notas: $('#guionNotasCampo').value };
    try {
      const r = await fetch(`/api/rooms/${encodeURIComponent(state.room)}/guion`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cuerpo) });
      const j = await r.json();
      if (r.status === 409) {
        // Lo escrito sigue en la casilla: al guardar otra vez ya va sobre la versión de ahora.
        state.guion = j.guion;
        renderGuion();
        toast('La otra persona cambió el guion antes. Tu texto sigue aquí: si vuelves a guardar, reemplaza el suyo.', 'warn', 10000);
        return;
      }
      if (!r.ok) throw new Error(j.error || 'Error');
      state.guion = j;
      editarGuion(false);
      renderGuion();
    } catch (err) { toast(`No se guardó el guion: ${err.message}`, 'error'); }
  }

  // ------------------------------------------------------------------ cómo quedó (al parar)
  function ocultarRevision() { state.revisando = null; $('#revision').hidden = true; $('#revisionPersonas').innerHTML = ''; }

  /** Pregunta cómo quedó la grabación hasta que está todo subido y revisado (y copiado, si hay copia). */
  async function seguirRevision(sesion) {
    ocultarRevision();
    state.revisando = sesion;
    let pintado = '';
    while (state.revisando === sesion) {
      try {
        const r = await fetch(`/api/rooms/${encodeURIComponent(state.room)}/revision?session=${encodeURIComponent(sesion)}`, { cache: 'no-store' });
        if (r.status === 404) return;
        if (r.ok && state.revisando === sesion) {
          const j = await r.json();
          const { despues, ...fijo } = j;
          // Solo se repinta si cambia: si no, se cortaría el vídeo que se esté escuchando.
          if (JSON.stringify(fijo) !== pintado) { pintado = JSON.stringify(fijo); renderRevision(j); }
          $('#revisionDespues').textContent = j.prueba ? '' : Llamada.textoDeDespues(despues);
          const acabado = j.estado !== 'esperando' && (j.prueba || (!['pendiente', 'copiando'].includes(despues.copia) && !['pendiente', 'preparando'].includes(despues.preparar)));
          if (acabado) return;
          await sleep(j.estado === 'esperando' ? 2000 : 10000);
          continue;
        }
      } catch { /* sin conexión: se vuelve a preguntar */ }
      await sleep(4000);
    }
  }

  function renderRevision(r) {
    const { titulo, detalle } = Llamada.textoDeRevision(r);
    const caja = $('#revision');
    caja.hidden = false;
    caja.className = `card revision ${r.estado}`;
    $('#revisionTitulo').textContent = titulo;
    $('#revisionDetalle').textContent = detalle;
    const box = $('#revisionPersonas');
    box.innerHTML = '';
    if (r.estado !== 'esperando') Registro.anotar('revision-vista', { sesion: r.sesion, estado: r.estado });
    for (const p of r.personas || []) {
      const cab = document.createElement('div');
      const nombre = document.createElement('strong');
      nombre.textContent = p.nombre;
      const pistas = p.pistas.map((t) => `${{ camara: 'cámara', audio: 'audio', llamada: 'llamada' }[t.tipo] || t.tipo} ${t.segundos === null ? '' : fmtTime(t.segundos * 1000)} (${fmtBytes(t.bytes)})`).join(' · ');
      cab.append(nombre, ` — ${pistas || 'sin archivos'}`);
      box.appendChild(cab);
      if (p.problemas.length) {
        const ul = document.createElement('ul');
        for (const x of p.problemas) { const li = document.createElement('li'); li.className = x.nivel; li.textContent = x.texto; ul.appendChild(li); }
        box.appendChild(ul);
      }
      if (r.prueba) for (const t of p.pistas.filter((x) => x.tipo === 'camara' && x.bytes)) ponerReproductor(box, p, t, r.sesion);
    }
  }

  /** La prueba se puede ver aquí mismo: la propia, de la copia de este dispositivo; la del otro, solo en el PC. */
  function ponerReproductor(box, persona, pista, sesion) {
    const mia = pista.participante === state.me.id;
    if (!mia && !enEstePc()) return;
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'secondary'; b.textContent = mia ? '▶ Verme y escucharme' : `▶ Ver y escuchar a ${persona.nombre}`;
    b.onclick = async () => {
      b.disabled = true;
      let src = `/grabaciones/${encodeURIComponent(state.room)}/${encodeURIComponent(sesion)}/${encodeURIComponent(pista.archivo)}`;
      if (mia) {
        const u = state.uploaders.find((x) => x.info.session === sesion && x.info.kind === 'camara');
        const c = u && await u.copia().catch(() => null);
        if (c?.blob) src = URL.createObjectURL(c.blob);
        else if (!enEstePc()) { toast('La copia de este dispositivo ya no está.', 'warn'); return; }
      }
      const v = document.createElement('video');
      v.controls = true; v.playsInline = true; v.src = src;
      v.onerror = () => toast('Este navegador no puede reproducir ese archivo aquí. El resultado de arriba sigue valiendo.', 'warn');
      b.replaceWith(v);
      v.play().catch(() => {});
    };
    box.appendChild(b);
  }

  function renderMarcas() {
    const btn = $('#btnCorte');
    btn.textContent = Llamada.textoBotonCorte(state.corteAbierto, serverNow());
    btn.classList.toggle('active', !!state.corteAbierto);
  }

  function addUploader(u) {
    state.uploaders.push(u);
    u.onchange = () => { renderUploads(); sendStatusSoon(); };
    renderUploads();
  }

  function uploadSummary(list) {
    return list.map((u) => ({
      label: u.label, finished: u.finished, error: u.error,
      pct: u.bytesTotal ? Math.round((u.bytesAcked / u.bytesTotal) * 100) : (u.finished ? 100 : 0),
      bytes: u.bytesTotal,
    }));
  }

  function renderUploads() {
    // Por internet la subida puede ir más lenta que la grabación: lo pendiente queda a salvo en el dispositivo.
    const pending = state.uploaders.filter((u) => !u.finished).reduce((a, u) => a + (u.bytesTotal - u.bytesAcked), 0);
    const warn = $('#uploadWarning');
    // En Edge y Chrome una pista en MP4 no puede pasar de 4 GB (la página se cierra). Ya graban en WebM; si alguno
    // solo supiera MP4, se avisa antes de llegar.
    const grande = state.rec && state.uploaders.filter((u) => !u.finished).sort((a, b) => b.bytesTotal - a.bytesTotal)[0];
    const limite = grande ? Llamada.avisoDeLimite({
      bytes: grande.bytesTotal, segundos: (localNow() - state.rec.startLocal) / 1000,
      mp4: (grande.info.mime || '').includes('mp4'), chromium: esChromium,
    }) : '';
    if (limite && !renderUploads.limiteAnotado) {
      renderUploads.limiteAnotado = true;
      Registro.anotar('limite-4gb-cerca', { pista: grande.info.kind, mb: Math.round(grande.bytesTotal / 1048576) });
      toast(limite, 'warn', 15000);
    }
    if (!state.rec) renderUploads.limiteAnotado = false;
    if (state.uploaders.some(u => !u.finished && u.sinRespaldo)) {
      warn.hidden = false;
      warn.textContent = '⚠ Sin copia local garantizada. Los datos pendientes pueden perderse al cerrar. Esperá a que se confirme la subida.';
    } else if (limite) {
      warn.hidden = false;
      warn.textContent = limite;
    } else if (pending > 8 * 1024 * 1024 || (!state.rec && state.uploaders.some((u) => !u.finished))) {
      warn.hidden = false;
      warn.textContent = state.rec
        ? `Pendiente de subir: ${fmtBytes(pending)}. Tu conexión sube más despacio de lo que grabas; no pasa nada, se guarda en este dispositivo y se terminará de subir al acabar.`
        : `Faltan ${fmtBytes(pending)} por subir. No cierres esta página ni bloquees el dispositivo hasta que todo esté ✓ guardado.`;
    } else warn.hidden = true;
    const box = $('#uploads');
    box.innerHTML = '';
    if (!state.uploaders.length) { box.innerHTML = '<p class="muted">Aún no hay grabaciones en esta sesión.</p>'; return; }
    for (const u of state.uploaders) {
      const pct = u.bytesTotal ? Math.round((u.bytesAcked / u.bytesTotal) * 100) : 0;
      const row = document.createElement('div');
      row.className = 'upload';
      const status = u.vacia ? '⚠ No se grabó nada en esta pista' : u.finished ? '✓ Guardado en el servidor' : u.error ? `⚠ ${u.error} (reintentando)` : state.rec ? 'Grabando y subiendo…' : 'Subiendo…';
      row.innerHTML = `
        <div class="upload-head"><strong>${u.label}</strong><span>${fmtBytes(u.bytesTotal)}</span></div>
        <div class="bar"><div style="width:${u.finished ? 100 : pct}%"></div></div>
        <div class="upload-foot"><span class="${u.error ? 'err' : ''}">${status}</span></div>`;
      if (!state.rec && u.count) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'link'; b.textContent = 'Descargar copia';
        b.onclick = () => descargarCopia(u);
        row.querySelector('.upload-foot').appendChild(b);
      }
      box.appendChild(row);
    }
  }

  /** «Descargar copia»: el archivo de este dispositivo, o lo que falte en el servidor, y siempre se dice qué es. */
  async function descargarCopia(u) {
    const c = await u.copia();
    if (c.aviso) toast(c.aviso, c.blob ? 'warn' : '', 12000);
    if (c.blob) downloadBlob(c.blob, c.nombre);
  }

  function downloadBlob(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }

  let statusTimer = null;
  function sendStatusSoon() {
    if (statusTimer) return;
    statusTimer = setTimeout(() => { statusTimer = null; sendStatus(); }, 1000);
  }
  function sendStatus() {
    if (!state.room) return;
    const problema = problemaDeGrabacion();
    fetch(`/api/rooms/${encodeURIComponent(state.room)}/status`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: state.me.id, status: { recording: !problema, problema: state.rec ? problema : null, sesion: state.rec?.session.id, uploads: uploadSummary(state.uploaders), mic: state.micEstado, eco: state.eco } }),
    }).catch(() => {});
  }

  function renderRemoteStatus() {
    const vigente = localNow() - state.remoteStatusAt < 15000;
    const st = vigente && (!state.rec || state.remoteStatus?.sesion === state.rec.session.id) ? state.remoteStatus : null;
    // Si la otra persona graba o no, bien visible sobre su imagen: si se perdió la orden de grabar, se ve en
    // segundos (y su página se corrige sola), no al acabar el episodio.
    const indicador = Llamada.estadoDelOtro({
      hayOtro: !!state.remote, yoGrabo: !!state.rec && !state.rec.stopping, otroGraba: st ? st.recording : false,
      msGrabando: state.rec ? localNow() - state.rec.startLocal : 0,
    });
    const rec = $('#remoteRec');
    rec.hidden = !indicador;
    rec.className = `rec-otro ${indicador || ''}`;
    rec.textContent = indicador === 'graba' ? '● REC' : !st ? '⚠ REC SIN CONFIRMAR'
      : st.problema ? '⚠ ' + st.problema : '⚠ NO ESTÁ GRABANDO';
    if (indicador === 'no-graba' && !renderRemoteStatus.avisado) {
      renderRemoteStatus.avisado = true;
      Registro.anotar('otro-no-graba', { nombre: state.remote?.name });
    }
    if (indicador !== 'no-graba') renderRemoteStatus.avisado = false;

    // Si el micro de la otra persona llega bajo o satura, también se ve aquí (sobre todo para quien dirige).
    const mic = $('#remoteMic');
    const nombre = state.remote?.name || 'la otra persona';
    mic.textContent = [Llamada.avisoDeMicro(st && st.mic, { nombre }), Llamada.avisoDeEco(st && st.eco, { nombre })].filter(Boolean).join(' · ');
    mic.hidden = !mic.textContent;

    const box = $('#remoteUploads');
    if (!st || !st.uploads?.length) { box.textContent = ''; return; }
    const pending = st.uploads.filter((u) => !u.finished);
    box.textContent = pending.length
      ? `${state.remote?.name || 'Invitado'}: subiendo ${pending.map((u) => `${u.label} ${u.pct}%`).join(' · ')}`
      : `${state.remote?.name || 'Invitado'}: todo subido ✓`;
  }

  async function requestWakeLock() {
    try { state.wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* no disponible */ }
  }
  function releaseWakeLock() { state.wakeLock?.release().catch(() => {}); state.wakeLock = null; }

  // ------------------------------------------------------------------ subidas pendientes de otra vez
  async function checkStoredUploads() {
    const todas = await TrackUploader.listStored().catch(() => []);
    // Lo que el servidor ya confirmó entero se borra del dispositivo. Antes se quedaba para siempre: unos
    // 10 GB por episodio de 90 min en el disco del PC (y en el iPad, con el enlace fijo).
    for (const u of todas.filter((x) => x.finished)) await u.deleteLocal().catch(() => {});
    const stored = [];
    for (const u of todas.filter((x) => !x.finished)) {
      // De una prueba de 10 s que quedó a medias no hay nada que rescatar.
      if (u.info.prueba && Date.now() - u.updatedAt > 10 * 60 * 1000) { await u.deleteLocal().catch(() => {}); continue; }
      // Lo de una página que se cerró grabando, si el servidor lo tiene entero, también se borra.
      if (await u.reclamar().catch(() => false)) Registro.anotar('almacen-reclamado', { sesion: u.info.session, pista: u.info.kind, mb: Math.round((u.bytesTotal || 0) / 1048576) });
      else stored.push(u);
    }
    if (!stored.length) return;
    const box = $('#pending');
    box.hidden = false;
    const list = $('#pendingList');
    list.innerHTML = '';
    for (const u of stored) {
      const li = document.createElement('li');
      li.innerHTML = `<span>${u.info.session} · ${u.label} · ${fmtBytes(u.bytesTotal || 0)}</span>`;
      const up = document.createElement('button'); up.type = 'button'; up.className = 'link'; up.textContent = 'Subir';
      const dl = document.createElement('button'); dl.type = 'button'; dl.className = 'link'; dl.textContent = 'Descargar';
      const rm = document.createElement('button'); rm.type = 'button'; rm.className = 'link danger'; rm.textContent = 'Borrar';
      up.onclick = async () => {
        await u.ponerAlDia().catch(() => {});
        u.onchange = () => { up.textContent = u.finished ? 'Subido ✓' : u.error ? 'Reintentando…' : `${Math.round((u.acked / Math.max(1, u.count)) * 100)}%`; };
        if (!u.finishInfo) u.finishInfo = { startedAtServer: null, endedAtServer: null, recovered: true };
        u._kick();
      };
      dl.onclick = () => descargarCopia(u);
      rm.onclick = async () => { if (confirm('¿Borrar esta grabación del dispositivo?')) { await u.deleteLocal(); li.remove(); } };
      li.append(up, dl, rm);
      list.appendChild(li);
    }
  }

  // ------------------------------------------------------------------ eventos de la interfaz
  function initStudio() {
    // Confirmación en dos pulsaciones dentro del propio botón. No se usa confirm(): mientras una ventana
    // modal está abierta el navegador pausa la página y la imagen grabada se queda congelada.
    let pending = null;
    const armConfirm = (action, label) => {
      const btn = $('#btnRecord');
      pending = action;
      btn.textContent = label;
      btn.classList.add('confirm');
      clearTimeout(armConfirm.t);
      armConfirm.t = setTimeout(() => { if (pending === action) { pending = null; btn.classList.remove('confirm'); setRecordingUi(btn.dataset.mode); } }, 4000);
    };
    $('#btnRecord').addEventListener('click', async () => {
      const btn = $('#btnRecord');
      const mode = btn.dataset.mode || 'idle';
      try {
        if (mode === 'idle') {
          if (!state.remote && pending !== 'start') { armConfirm('start', 'Estás solo: pulsa otra vez para grabar'); return; }
          pending = null; btn.classList.remove('confirm');
          await requestRecord('start');
        } else if (mode === 'recording') {
          if (pending !== 'stop') { armConfirm('stop', '¿Detener para los dos? Pulsa otra vez'); return; }
          pending = null; btn.classList.remove('confirm');
          try {
            await requestRecord('stop');
          } catch (err) {
            // El servidor no tiene esta grabación en marcha (se reinició, o ya se paró): se para aquí igualmente,
            // en vez de dejar esta página grabando sin poder detenerla.
            if (err.status !== 409 || !state.rec) throw err;
            if (state.rec.stopping) return;   // la otra persona la paró a la vez: ya se está parando
            Registro.anotar('parada-local', { sesion: state.rec.session.id, motivo: err.message });
            stopRecording({ ...state.rec.session, stopAt: serverNow(), endBeepAt: null });
            toast('El servidor no tenía esta grabación en marcha (¿se reinició?): se para en esta página. La otra persona debe pulsar Detener en la suya.', 'warn');
          }
        }
      } catch (err) { toast(err.message, 'error'); }
    });
    $('#btnCopy').addEventListener('click', async () => {
      // El enlace público puede haber llegado después de entrar (el túnel tarda unos segundos).
      const cfg = await fetch('/api/config').then((r) => r.json()).catch(() => null);
      if (cfg) { state.publicUrl = cfg.publicUrl || ''; state.accessKey = cfg.accessKey || ''; $('#inviteLink').value = inviteUrl(); }
      if (!$('#inviteLink').value) { toast('El enlace por internet aún no está listo. Espera unos segundos y vuelve a pulsar.', 'warn'); return; }
      try { await navigator.clipboard.writeText($('#inviteLink').value); toast('Enlace copiado'); } catch { $('#inviteLink').select(); }
    });
    $('#btnMute').addEventListener('click', () => {
      const t = state.localStream.getAudioTracks()[0];
      t.enabled = !t.enabled;
      $('#btnMute').textContent = t.enabled ? 'Silenciar' : 'Activar micro';
      $('#btnMute').classList.toggle('active', !t.enabled);
    });
    document.addEventListener('visibilitychange', () => {
      // El navegador suelta el bloqueo de pantalla al ocultarse la página: al volver se pide otra vez.
      if (!document.hidden && state.rec) requestWakeLock();
      if (document.hidden && state.rec && isIOS) toast('En iPad no salgas de Safari mientras grabas: la cámara se detiene.', 'warn');
    });
    $('#btnPrueba').addEventListener('click', async () => {
      $('#btnPrueba').disabled = true;
      toast('Prueba de 10 segundos: hablen los dos como en el episodio.', '', 8000);
      try { await requestRecord('start', { prueba: true }); } catch (err) { $('#btnPrueba').disabled = !!state.rec; toast(err.message, 'error'); }
    });
    $('#marcaTexto').addEventListener('submit', (e) => { e.preventDefault(); guardarTexto(); });
    $('#btnGuion').addEventListener('click', () => editarGuion(true));
    $('#btnGuionCancelar').addEventListener('click', () => editarGuion(false));
    $('#guionEditar').addEventListener('submit', (e) => { e.preventDefault(); guardarGuion(); });
    $('#btnCorte').addEventListener('click', () => marcar('corte'));
    $('#btnBueno').addEventListener('click', () => marcar('bueno'));
    // Teclas C (✂) y B (★) mientras se graba, salvo si se está escribiendo en un campo.
    document.addEventListener('keydown', (e) => {
      if (!state.rec || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable) return;
      const tecla = e.key.toLowerCase();
      if (tecla === 'c') marcar('corte');
      else if (tecla === 'b') marcar('bueno');
      else if (tecla === 'enter' && !$('#marcaTexto').hidden && e.target.tagName !== 'BUTTON') { e.preventDefault(); $('#marcaTextoCampo').focus(); }
    });
  }

  initSetup();
  initStudio();
})();
