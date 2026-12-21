'use strict';
/*
 * Decisiones sobre la llamada cuando una persona pierde y recupera la conexión con la sala.
 *
 * Antes, cualquier corte del canal de la sala (un parpadeo del wifi del iPad, del túnel…) colgaba la
 * llamada de las dos personas y la montaba de nuevo, con 20-30 s de imagen congelada, aunque el
 * vídeo y el audio de la llamada (que van por otro camino) estuvieran bien. Ahora la llamada solo
 * se rehace si de verdad está muerta, o si la otra persona es una página nueva.
 *
 * Es código sin dependencias del navegador para poder probarlo en Node (tests/llamada.test.js).
 */
(function (root) {
  /** ¿La conexión de la llamada se puede seguir usando? («disconnected» a veces se recupera sola). */
  const viva = (estado) => !!estado && estado !== 'failed' && estado !== 'closed';

  /**
   * Quien se quedó en la sala ve entrar (evento peer-joined) a la otra persona.
   * - volvio: es la misma página que reconecta (mismo identificador), no una persona nueva.
   * Devuelve 'mantener' o 'rehacer-respondiendo'.
   */
  function alEntrarOtro({ volvio, mismoRemoto, estadoPc }) {
    if (volvio && mismoRemoto && viva(estadoPc)) return 'mantener';
    return 'rehacer-respondiendo';
  }

  /**
   * Quien se había caído vuelve a la sala (evento welcome) y ve a la otra persona dentro.
   * - volvio: el servidor confirma que reconectó DENTRO del plazo de gracia. Si no (se había dado por
   *   salida), la otra persona ya colgó su llamada y hay que ofrecer una nueva aunque la mía parezca viva.
   * Devuelve 'mantener' o 'rehacer-ofreciendo' (quien llega es quien ofrece la llamada).
   */
  function alVolver({ volvio, mismoRemoto, estadoPc }) {
    if (volvio && mismoRemoto && viva(estadoPc)) return 'mantener';
    return 'rehacer-ofreciendo';
  }

  /** ¿Llega una oferta de una llamada distinta de la que tengo (otra conexión nueva)? */
  function ofertaNueva({ cidActual, cidMensaje }) {
    return !!cidMensaje && !!cidActual && cidMensaje !== cidActual;
  }

  /** ¿Un mensaje de señal es de una llamada anterior que ya no existe? Hay que ignorarlo. */
  function esDeLlamadaAnterior({ cidActual, cidMensaje, esOferta }) {
    return !esOferta && !!cidMensaje && !!cidActual && cidMensaje !== cidActual;
  }

  /** Desempate si las dos personas rehacen la llamada a la vez: ofrece quien tenga el identificador mayor. */
  const ofreceYo = (yo, otro) => String(yo) > String(otro);

  /**
   * Quien rehízo la llamada como respondedor pide a la otra persona que ofrezca (mensaje «reiniciar»).
   * Devuelve 'ofrecer' o 'esperar'. `yoTambienRehago`: yo también estoy esperando una oferta (las dos
   * llamadas estaban muertas): entonces decide el desempate.
   */
  function alPedirReinicio({ yoTambienRehago, miId, otroId }) {
    if (!yoTambienRehago) return 'ofrecer';
    return ofreceYo(miId, otroId) ? 'ofrecer' : 'esperar';
  }

  /**
   * Vigilancia de la llamada, cada pocos segundos. Si lleva `esperaMs` sin estar conectada (la oferta o la
   * respuesta se perdieron por el camino, o la conexión se cayó y no se recupera sola), se rehace entera en vez
   * de quedarse en «conectando…» hasta que alguien recargue. No se rehace mientras la otra persona está ausente
   * de la sala o esta página no tiene sala: no habría por dónde negociar.
   * Devuelve 'bien', 'esperar' o 'rehacer'.
   */
  function alVigilarLlamada({ estadoPc, msSinConectar, esperaMs = 20000, otroAusente, salaConectada }) {
    if (estadoPc === 'connected') return 'bien';
    if (otroAusente || !salaConectada) return 'esperar';
    return msSinConectar >= esperaMs ? 'rehacer' : 'esperar';
  }

  /**
   * Recuperación tras la caída de la página en plena grabación. La página deja una marca (en el navegador)
   * mientras graba y la borra al parar a propósito: si al abrir sigue ahí y es reciente, es que se cerró grabando.
   * Devuelve la marca si es válida (con los segundos transcurridos) o null.
   */
  function recuperacionVigente(marca, ahora, vigenciaMs) {
    if (!marca || !marca.grabando || !marca.sala || !marca.nombre || !(marca.ts > 0)) return null;
    const pasado = ahora - marca.ts;
    if (pasado < 0 || pasado > vigenciaMs) return null;
    return { ...marca, segundos: Math.round(pasado / 1000) };
  }

  /**
   * ¿Qué hace esta página con la grabación de la sala? Se pregunta al entrar (welcome) y cada pocos
   * segundos, porque una orden de grabar o de parar se pierde si la conexión de esa página se corta
   * justo entonces. Antes, quien se perdía la orden de grabar no grababa nada en toda la sesión, y quien
   * se perdía la de parar seguía grabando sin poder pararlo.
   *  - grabando / miSesion: si esta página graba, y qué sesión.
   *  - sesion: la grabación de la sala según el servidor ({ id, recording }), o null si no sabe de ninguna.
   * Devuelve:
   *  - 'retomar': venimos de una caída de la página y la grabación sigue: se graba ya, como tramo nuevo.
   *  - 'unirse': hay una grabación en marcha y esta página no graba (no le llegó la orden, o entró después).
   *  - 'parar': esta página sigue grabando una sesión que ya se paró.
   *  - 'cambiar': graba una sesión vieja y hay otra en marcha: para la suya y se une a la nueva.
   *  - 'terminada': venimos de una caída pero la grabación ya acabó mientras tanto.
   *  - 'nada'.
   * Si el servidor no sabe de ninguna grabación (p. ej. se reinició), quien graba sigue grabando.
   */
  function alRecibirGrabacion({ recuperando, grabando, miSesion, sesion }) {
    const enCurso = !!(sesion && sesion.recording);
    if (grabando) {
      if (!sesion) return 'nada';
      if (sesion.id === miSesion) return enCurso ? 'nada' : 'parar';
      return enCurso ? 'cambiar' : 'parar';
    }
    if (enCurso) return recuperando ? 'retomar' : 'unirse';
    return recuperando ? 'terminada' : 'nada';
  }

  /**
   * En la comprobación periódica, ¿es pronto para actuar? La orden normal (con su cuenta atrás y su
   * pitido) puede estar aún en camino: se le da `margenMs` desde la hora de empezar o de parar.
   */
  function esPronto({ accion, sesion, ahora, margenMs = 2000 }) {
    if (!sesion) return false;
    if (accion === 'unirse' || accion === 'cambiar') return ahora < sesion.startAt + margenMs;
    if (accion === 'parar') return ahora < (sesion.stopAt || 0) + margenMs;
    return false;
  }

  /**
   * Indicador de si la otra persona graba, para quien está grabando. 'graba' o 'no-graba' (tras
   * `graciaMs` desde que empezó, para no avisar durante la cuenta atrás), o null si no hay nada que decir.
   */
  function estadoDelOtro({ hayOtro, yoGrabo, otroGraba, msGrabando, graciaMs = 5000 }) {
    if (!hayOtro || otroGraba === undefined || otroGraba === null) return null;
    if (otroGraba) return 'graba';
    return yoGrabo && msGrabando > graciaMs ? 'no-graba' : null;
  }

  /**
   * Aviso que se enseña cuando alguien pone una marca mientras se graba (✂ cortar un tramo, ★ buen
   * momento). `propia`: la puso esta página. Devuelve { texto, tipo } para el aviso.
   */
  function avisoDeMarca(marca, { propia } = {}) {
    if (!marca) return null;
    if (marca.tipo === 'bueno') {
      return { texto: propia ? '★ Buen momento marcado' : `★ ${marca.nombre} marcó un buen momento`, tipo: '' };
    }
    if (marca.tipo !== 'corte') return null;
    if (marca.fin == null) {
      return { texto: `✂ ${propia ? 'Tramo' : `${marca.nombre} abrió un tramo`} para cortar: pulsa ✂ cuando acabe`, tipo: 'warn' };
    }
    const s = Math.max(0, Math.round((marca.fin - marca.inicio) / 1000));
    return { texto: `✂ Tramo para cortar cerrado (${s} s)`, tipo: '' };
  }

  /** Texto del botón ✂: abrir un tramo, o cerrarlo y cuánto lleva abierto. */
  function textoBotonCorte(corteAbierto, ahora) {
    if (!corteAbierto) return '✂ Cortar';
    const s = Math.max(0, Math.floor((ahora - corteAbierto.inicio) / 1000));
    return `✂ Cerrar corte ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  /**
   * ¿Llega bien la voz al micro? `tramos`: el nivel de los últimos ~20 s, uno cada 100 ms, en dBFS
   * ({ rms, pico }). Solo cuenta la voz: lo que está claramente por encima del ruido de fondo. Devuelve
   * { estado, vozDb }: 'bajo' si lo normal de la voz (su percentil 90) no llega a −32 dBFS (al editar
   * habría que subirlo mucho, y con él el ruido); 'satura' si recorta (picos a 0 dBFS) varias veces;
   * 'bien'; o null si aún no hay voz bastante para saberlo (p. ej. mientras habla el otro).
   */
  function nivelDelMicro(tramos, opciones) {
    const o = { bajo: -32, recorte: -0.5, recortes: 3, vozMinima: 30, ...opciones };
    if (!tramos || !tramos.length) return { estado: null, vozDb: null };
    if (tramos.filter((t) => t.pico >= o.recorte).length >= o.recortes) return { estado: 'satura', vozDb: null };
    const niveles = tramos.map((t) => t.rms).sort((a, b) => a - b);
    const suelo = niveles[Math.floor(niveles.length * 0.1)];
    const voz = niveles.filter((x) => x > Math.max(-55, suelo + 12));
    if (voz.length < o.vozMinima) return { estado: null, vozDb: null };
    const vozDb = Math.round(voz[Math.floor(voz.length * 0.9)]);
    return { estado: vozDb < o.bajo ? 'bajo' : 'bien', vozDb };
  }

  /** Aviso del micro: el propio («Tu micro…») o el de la otra persona, con su nombre. */
  function avisoDeMicro(estado, { nombre } = {}) {
    if (estado === 'bajo') return nombre ? `🎙 El micro de ${nombre} llega bajo` : '🎙 Tu micro llega bajo: acércate o súbele el volumen';
    if (estado === 'satura') return nombre ? `🎙 El micro de ${nombre} satura` : '🎙 Tu micro satura: bájale el volumen o aléjate un poco';
    return '';
  }

  /**
   * Cuál de los dispositivos (los de `enumerateDevices`, de un tipo) es el que se eligió la última vez.
   * `guardado`: { id, etiqueta }. Primero por id; si el navegador lo cambió (pasa al reconectar algunos USB o al
   * borrar datos del sitio), por el nombre, sin el «Predeterminado - » que Edge y Chrome ponen delante. Devuelve el
   * deviceId, o null si ya no está.
   */
  const sinPrefijo = (etiqueta) => String(etiqueta || '').replace(/^(predeterminado|default|comunicaciones|communications)\s*-\s*/i, '').trim();
  function dispositivoGuardado(guardado, dispositivos) {
    if (!guardado || !dispositivos || !dispositivos.length) return null;
    // «default» y «communications» son alias de Windows: siguen al predeterminado, que puede cambiar.
    const reales = dispositivos.filter((d) => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
    if (guardado.id && reales.some((d) => d.deviceId === guardado.id)) return guardado.id;
    const nombre = sinPrefijo(guardado.etiqueta);
    const porNombre = nombre && reales.find((d) => sinPrefijo(d.label) === nombre);
    return porNombre ? porNombre.deviceId : null;
  }

  /**
   * ¿Es el micro de una webcam? Está lejos de la boca y recoge la sala: la voz sale con reverberación (pasó con la
   * C920 del PC). Por el nombre: «HD Pro Webcam C920», «Logitech BRIO», «Razer Kiyo», «Elgato Facecam»…
   */
  function esMicroDeWebcam(etiqueta) {
    return /webcam|\bcam(era)?\b|c9[0-9]{2}\b|\bbrio\b|\bkiyo\b|facecam|lifecam|c270|c310|streamcam/i.test(sinPrefijo(etiqueta));
  }

  /** ¿Es el micro integrado del PC (el de la placa o el del portátil)? Funciona, pero peor que uno de verdad. */
  function esMicroIntegrado(etiqueta) {
    return /realtek|high definition audio|integrad|internal|built-in|\barray\b|conexant|intel.*(smart|sst)/i.test(sinPrefijo(etiqueta));
  }

  /**
   * El micro que conviene de una lista de etiquetas (las de `enumerateDevices`, con sus alias «Predeterminado - …»).
   * Nunca el de una webcam. Primero el predeterminado de Windows, si no es integrado; si no, uno que no sea integrado
   * (USB, XLR…); y si no, el integrado. Devuelve la etiqueta sin prefijo, o null.
   */
  function mejorMicro(etiquetas) {
    const todas = (etiquetas || []).filter(Boolean);
    const predeterminado = todas.find((e) => /^(predeterminado|default)\s*-/i.test(e));
    const reales = [...new Set(todas.map(sinPrefijo))].filter((e) => e && !esMicroDeWebcam(e));
    if (predeterminado && reales.includes(sinPrefijo(predeterminado)) && !esMicroIntegrado(predeterminado)) return sinPrefijo(predeterminado);
    return reales.find((e) => !esMicroIntegrado(e)) || reales[0] || null;
  }

  /**
   * Para la primera vez (nada guardado): el deviceId real del predeterminado de Windows, si no es el de una webcam.
   * Edge a veces abre otro (la C920) aunque Windows tenga el ATR2100x como predeterminado. `dispositivos`: los
   * micros de `enumerateDevices`. Devuelve el deviceId o null.
   */
  function microPredeterminado(dispositivos) {
    const alias = (dispositivos || []).find((d) => d.deviceId === 'default' && d.label);
    if (!alias || esMicroDeWebcam(alias.label)) return null;
    return dispositivoGuardado({ etiqueta: alias.label }, dispositivos);
  }

  /** Quita de la lista los alias «Predeterminado - …» y «Comunicaciones - …»: repiten un micro que ya está. */
  function sinAlias(dispositivos) {
    const reales = (dispositivos || []).filter((d) => d.deviceId !== 'default' && d.deviceId !== 'communications');
    return reales.length ? reales : (dispositivos || []);
  }

  /**
   * Aviso si se va a grabar con el micro de una webcam habiendo otro mejor conectado. `elegido`: etiqueta del micro
   * en uso; `otros`: etiquetas de los demás micros. Devuelve el aviso, o '' si no toca.
   */
  function avisoDeMicroWebcam(elegido, otros) {
    if (!esMicroDeWebcam(elegido)) return '';
    const mejor = mejorMicro((otros || []).filter((e) => sinPrefijo(e) !== sinPrefijo(elegido)));
    if (!mejor) return '';
    return `⚠ Estás usando el micrófono de la webcam (${sinPrefijo(elegido)}): suena lejano y con eco. Elige «${mejor}» en Micrófono.`;
  }

  /**
   * Edge y Chrome, grabando en MP4, cierran la página cuando el archivo de una pista llega a 4 GiB (2^32 bytes):
   * a 1080p son unos 58 min, y así se cortaron las grabaciones del 2026-10-03 y del 2026-10-18. Por eso graban en
   * WebM (ver pickMime); este aviso queda para un navegador de esa familia que solo supiera MP4: da tiempo a parar
   * y volver a grabar (cada grabación es una parte al editar).
   * `bytes`: lo que lleva la pista; `segundos`: lo que lleva grabando. Devuelve el aviso, o '' si no toca.
   */
  const LIMITE_MP4 = 2 ** 32;
  function avisoDeLimite({ bytes, segundos, mp4, chromium, desde = 0.8 }) {
    if (!mp4 || !chromium || !(bytes > LIMITE_MP4 * desde)) return '';
    const gb = (bytes / 2 ** 30).toFixed(1).replace('.', ',');
    const ritmo = segundos > 0 ? bytes / segundos : 0;
    const min = ritmo ? Math.max(0, Math.floor((LIMITE_MP4 - bytes) / ritmo / 60)) : null;
    return `⚠ Tu vídeo lleva ${gb} GB y el navegador cierra la página al llegar a 4 GB${min === null ? '' : ` (quedan unos ${min} min)`}. `
      + 'Cuando puedan, pulsen Detener y vuelvan a Grabar: al editar se une como otra parte.';
  }

  /**
   * Aviso de espacio. `discoLibre`: bytes libres en el PC del estudio (null si no se sabe); `propio`: lo que dice
   * el navegador de este dispositivo ({ quota, usage }), donde espera lo que aún no se ha subido. Grabando solo
   * avisa si el disco del PC está a punto de llenarse. '' si hay de sobra.
   */
  function avisoDeEspacio({ discoLibre, propio, grabando }) {
    const GB = 2 ** 30;
    const gb = (n) => (n / GB).toFixed(1).replace('.', ',');
    if (Number.isFinite(discoLibre) && discoLibre < (grabando ? 3 : 20) * GB) {
      return `⚠ En el disco del PC del estudio quedan ${gb(discoLibre)} GB. ${grabando ? 'Libera espacio ya: si se llena, la grabación deja de guardarse ahí.' : 'Un episodio ocupa unos 10 GB: libera espacio antes de grabar.'}`;
    }
    const libre = propio && Number.isFinite(propio.quota) && Number.isFinite(propio.usage) ? propio.quota - propio.usage : null;
    if (!grabando && libre !== null && libre < 5 * GB) {
      return `⚠ A este dispositivo le quedan ${gb(libre)} GB para guardar la grabación mientras se sube. Libera espacio si puedes.`;
    }
    return '';
  }

  // Medir la producción local, independiente del ritmo de subida y del
  // nivel de voz. Un micro silenciado sigue generando muestras válidas.
  function saludGrabacion({ ahora, inicio, audio, micro, camara, ultimoPCM, videos, fallo }) {
    if (fallo) return 'fallo al iniciar';
    if (ahora < inicio) return 'preparando';
    if (audio !== 'running') return 'audio suspendido';
    if (!micro || micro.readyState !== 'live' || micro.muted) return 'micro sin señal';
    if (!camara || camara.readyState !== 'live' || camara.muted) return 'cámara sin señal';
    if (!videos.length) return 'sin grabador';
    const esperando = ahora - inicio < 6000;
    if (ultimoPCM == null || ahora - ultimoPCM > 3000) return esperando && ultimoPCM == null ? 'comprobando' : 'sin datos WAV';
    for (const v of videos) {
      if (v.error) return 'error de ' + v.tipo;
      if (!v.activo || v.ultimo == null || ahora - v.ultimo > 6000) {
        return esperando && v.ultimo == null ? 'comprobando' : 'sin datos de ' + v.tipo;
      }
    }
    return null;
  }

  /**
   * ¿Se cuela la voz del otro en este micro (sin auriculares)? `tramos`: cada 100 ms, { rms, otro } en dB: el nivel de
   * mi micro y el de lo que me llega de la otra persona. Si se cuela, mi micro repite su dibujo un instante después.
   * Que hablemos por turnos o a la vez no se parece a eso; y si lo que va primero es mi voz, el eco es suyo.
   */
  function fugaDeAudio(tramos) {
    const x = (tramos || []).filter((t) => Number.isFinite(t.otro));
    if (x.length < 100) return false;
    const otro = x.map((t) => Math.max(-60, t.otro));
    const mio = x.map((t) => Math.max(-75, t.rms));
    const suena = otro.filter((v) => v > -45).length;
    if (suena < 30 || suena > x.length * 0.95) return false;
    const suelo = [...mio].sort((a, b) => a - b)[Math.floor(mio.length * 0.1)];
    let mejor = { r: 0, retardo: 0 };
    for (let retardo = -6; retardo <= 6; retardo++) {
      let n = 0; let sa = 0; let sb = 0; let saa = 0; let sbb = 0; let sab = 0;
      for (let i = Math.max(0, -retardo); i < otro.length && i + retardo < mio.length; i++) {
        const a = otro[i]; const b = mio[i + retardo];
        n++; sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b;
      }
      const d = Math.sqrt((n * saa - sa * sa) * (n * sbb - sb * sb));
      const r = d > 0 ? (n * sab - sa * sb) / d : 0;
      if (r > mejor.r) mejor = { r, retardo };
    }
    if (mejor.r < 0.75 || mejor.retardo < 0) return false;
    let subida = 0; let n = 0;
    otro.forEach((v, i) => { if (v > -45 && i + mejor.retardo < mio.length) { subida += mio[i + mejor.retardo] - suelo; n++; } });
    return subida / n > 8;
  }

  /** El aviso de lo anterior: en la imagen propia, o en la del otro si se da su `nombre`. */
  function avisoDeEco(eco, { nombre } = {}) {
    if (!eco) return '';
    return nombre ? `🎧 Tu voz se cuela en el micro de ${nombre}: que se ponga auriculares` : '🎧 La voz de la otra persona se cuela en tu micro: ponte auriculares';
  }

  const MOMENTO = { esperando: 'Terminando de subir…', bien: '✓ Todo bien', avisos: '⚠ Hay algo que mirar', mal: '✗ Algo salió mal' };
  /** Lo que se enseña al parar: { titulo, detalle } a partir de la respuesta de /revision. */
  function textoDeRevision(r) {
    const que = r.prueba ? 'Prueba: ' : 'Grabación: ';
    let detalle = '';
    if (r.estado === 'esperando') {
      const porNombre = {};
      for (const f of r.faltan || []) (porNombre[f.nombre] = porNombre[f.nombre] || []).push(f.pista);
      detalle = Object.entries(porNombre).map(([n, p]) => `${n}: ${p.join(', ')}`).join(' · ');
      detalle = `${detalle ? `Falta ${detalle}. ` : ''}No cierren la página.`;
    } else if (r.prueba) {
      detalle = r.estado === 'bien' ? 'Se grabó imagen, voz y pitido de los dos. Escúchalo y, si suena bien, ya pueden grabar.' : 'Míralo antes de grabar el episodio.';
    } else {
      detalle = r.estado === 'bien' ? 'Está todo en el PC. Ya pueden cerrar esta página.' : 'Lo grabado está en el PC. Miren esto antes de cerrar.';
    }
    return { titulo: que + (MOMENTO[r.estado] || r.estado), detalle };
  }

  /** Lo que hace el PC después (copia y preparación del episodio), en una frase. '' si no hay nada que contar. */
  function textoDeDespues(d) {
    if (!d) return '';
    const copia = { pendiente: 'Copia de seguridad: en espera', copiando: 'Copia de seguridad: copiando…', hecha: '✓ Copia de seguridad hecha', error: `⚠ Copia de seguridad: ${d.error}` }[d.copia];
    const prep = { pendiente: 'el episodio se prepara solo cuando salgan de la sala', preparando: 'preparando el episodio para editar…', hecho: '✓ episodio preparado para editar', error: '⚠ el episodio no se pudo preparar solo (mira la carpeta logs)', 'a mano': 'el episodio hay que prepararlo a mano: hay pistas incompletas' }[d.preparar];
    const quedaTrabajo = ['pendiente', 'copiando'].includes(d.copia) || ['pendiente', 'preparando'].includes(d.preparar);
    return [copia, prep].filter(Boolean).join(' · ') + (quedaTrabajo ? '. El PC del estudio tiene que seguir encendido y con el estudio abierto.' : '');
  }

  const api = {
    fugaDeAudio, avisoDeEco, textoDeRevision, textoDeDespues,
    saludGrabacion, avisoDeEspacio,
    viva, alEntrarOtro, alVolver, ofertaNueva, esDeLlamadaAnterior, ofreceYo, alPedirReinicio, alVigilarLlamada,
    recuperacionVigente, alRecibirGrabacion, esPronto, estadoDelOtro, avisoDeMarca, textoBotonCorte,
    nivelDelMicro, avisoDeMicro, avisoDeLimite, dispositivoGuardado, esMicroDeWebcam, avisoDeMicroWebcam,
    esMicroIntegrado, mejorMicro, microPredeterminado, sinAlias,
  };
  root.Llamada = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
