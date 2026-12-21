# Estado de la edición del podcast (edicion/)

Corto a propósito: lo vigente y lo pendiente. El proceso está en el skill `/episodio`; el detalle de cada pieza, en
`README.md`; cómo se llegó a cada decisión, en `HISTORIAL.md` (no hace falta leerlo: búscalo con `grep`).

Última sesión: 2026-11-16 (revisión general: estabilidad de la grabación, limpieza y edición más automática).

## Cómo está
- Cuatro episodios hechos con este proceso (2026-10-03, 10-10, 10-18 y 11-01). Kdenlive 26.8, documento 1.1, ffmpeg 9.
- Todo sale de dos archivos: `<raíz>/episodio.json` (equipo) y `<raíz>/AAAA-MM-DD/episodio.json` (ese episodio).
- Tiempos orientativos para 90 min: análisis ≈25 min, transcripción ≈10 min por hora, render ≈1 h 20 min, acabado
  con nvenc ≈40 min. `estado` da los reales de la última vez.

## Cambios del 2026-11-16
- **`preparar`**: crea el episodio (con la fecha de la grabación), trae las sesiones y las analiza, en una orden.
  Se para sin copiar nada si hay una sesión de menos de 2 min o pistas a medio subir; elegir con `--sesiones` es la
  confirmación. `episodio nuevo`, `importar` y `analizar` siguen existiendo por separado.
- **La carpeta del episodio ya no hay que escribirla**: sin ella, el más reciente (y lo dice); también vale solo la
  fecha (`2026-11-15`).
- **`estado` dice el siguiente paso**, mirando lo que hay en el episodio. Al montar se guarda una huella de los
  cortes y ajustes (`montaje/config.huella`): si cambian después, avisa de que toca montar otra vez; escribir el
  título o los capítulos no cuenta.
- **Quitado**: `calibrar` (no era fiable entre sesiones y el retardo quedó en 0), el alias `muestra`, el MP3 del
  podcast (decidido el 2026-10-19; `"podcast"` en el `episodio.json` del equipo ya no hace nada y se puede borrar) y,
  en la grabación, el alineador (`tools/alinear.js`, `lib/beep.js`): el editor sincroniza por su cuenta desde
  `grabaciones/`. `ajustar-audio --probar` sigue: es lo que sirve si un día cambia el equipo y hay que elegir el
  retardo a oído.
- **Vídeos del PC en WebM → MP4 al importar**: Edge y Chrome cerraban la página al llegar el MP4 a 4 GB (era la causa
  de las caídas de JC); ahora graban WebM con H.264 y `importarSesion` lo convierte sin recodificar (`webmAMp4`),
  apunta el tamaño del WebM en `.<nombre>.mp4.de-webm` para no repetirlo y renombra la pista en el `session.json`
  copiado (`archivoOriginal` guarda el nombre de antes). Un WebM suelto en `originales/` se convierte al analizar o
  montar y se aparta a `.webm/`. Probado de punta a punta con una grabación de Chromium (preparar, analizar y montar).
- Sin probar con material real: `preparar` solo se ha probado con sesiones de mentira (las pruebas) y aquí no hay
  `melt`; lo que hace por dentro (importar y analizar) es lo de siempre.

## Episodio del 2026-11-08: caídas por los 4 GB y negro sin cámara (2026-11-08)
- **Las caídas «a la hora» son el límite de 4 GB de Edge**: la página de JC se cerró dos veces, cada una a ~58:45 de
  grabar su tramo, con `jc_camara.mp4` en 4 291 MB y `jc-2_camara.mp4` en 4 294 MB (2³² = 4 295 MB). La del iPad de DJ
  pasó de 8,8 GB sin problema. La del 2026-11-01 (a los 59:02) fue casi seguro lo mismo. Arreglado después en el
  Estudio: el PC graba en WebM (ver Pendiente, punto 0). Lo de después de cada caída llegó entero; solo se pierden 1–2 s.
- **Negro de ~2 s antes de una caída**: la cámara de JC acaba unos segundos antes que su micro, el turno seguía siendo
  suyo y `buildRecipe` recortaba el plano a lo que hay sin poner nada en su lugar. Ahora cubre todo hueco sin plano
  con la cámara que tenga imagen ahí (también los 0,2 s del principio). Hace falta `--rehacer` para que un reparto
  ya hecho lo coja (la huella no mira el código).

## Episodio del 2026-11-15 (2026-11-16)
- **Otra caída por los 4 GB** (página de JC cerrada a las 22:35:42, `jc_camara.mp4` en 4 293 959 192 bytes; retomada a
  los 7 s). Se unió sola (`jc-2` en 3573,35 s de la llamada; confianza 55/59,9) y Jose dio el labial por bueno en la
  revisión. El corte de la caída se alargó por texto hasta antes de «Porque sabían que él iba a salir adelante»
  (59:23 → 59:50) para quitar el «a la hora se te corta siempre». Arreglado después en el Estudio: el PC graba en
  WebM (PR #16; falta la primera grabación larga, ver Pendiente, punto 0).
- **Pico −0,4 dBTP otra vez** pese a `MARGEN_AAC_DB` (1 dB): de −22 LUFS a −14 (+8 dB) y un golpe de 10 ms en
  1:35:05 que el AAC dispara; el resto ≤ −1,3. Jose decidió **dejarlo así** (YouTube y Spotify solo bajan el volumen,
  inaudible). Si se repite y molesta: más margen solo para picos aislados, o atenuar el instante antes de loudnorm.
  Para localizarlo: `astats` con `reset` por ventanas de 0,1 s sobre el audio de la entrega.
- **12 GB del Estudio olvidados en el IndexedDB de Edge** (origen `http://localhost:8080`, perfil Default, 11 158
  blobs, todos del 2026-11-08, el episodio de las caídas). La limpieza «al volver a abrir el estudio» no los quitó;
  probablemente los tramos de páginas cerradas (`jc`, `jc-2`) no se reclaman al reabrir. Borrados a mano el
  2026-11-18 con el episodio ya publicado. El arreglo de los 4 GB no lo cubre: ver Pendiente, punto 8.

## Pendiente
0. **Primera grabación larga con el PC en WebM**: comprobar que la página de JC pasa de los 58 min sin cerrarse, que
   en `grabaciones/` salen `jc_camara.webm` y `jc_llamada.webm`, y que el latido dice `grabadores=recording+recording`.
   Antes, 10 min en el PC de JC con `http://localhost:8080/prueba-4gb.html`: debe salir «WebM con H.264: pasó de 4 GB».
   Si ese botón sale desactivado, Edge grabaría en VP9 (más carga de procesador): avisar.
1. En el próximo episodio: empezar con `node cli.js preparar` y comprobar que la carpeta sale con la fecha de la
   grabación y que `estado` acierta el siguiente paso en cada momento.
2. Primer caso real de caída (2026-10-18): que Jose revise en la revisión el empalme jc → jc-2 y el labial de jc-2.
3. Que Jose vea la notificación de Windows al terminar, el tiempo real del acabado con nvenc en `estado`, que la
   revisión llega bien al móvil y que el plano del otro de 1,5 s en los empalmes queda natural (si no,
   `disimularCortes.segundos`).
4. (Opcional) Aviso en el móvil: instalar ntfy y poner el tema en `avisos.ntfy` del `episodio.json` del equipo.
5. Preguntar el pie de YouTube (equipo) si aún falta; mirar `estado` tras el render para decidir si subir
   `render.hilos`; comprobar que no salen avisos ⚠ de cámara en material bueno.
6. Color base por cámara; quitar ruido (opción `quitarRuido`, sin probar). El encuadre de los shorts ya va
   por persona (2026-12-21): solo por el movimiento de la imagen, o fijo con `encuadre: { "jc": 0.42 }` en el
   `episodio.json` del equipo. Falta verlo con material real.
7. Que Jose mire el color en la revisión (matriz BT.709 bien desde el 2026-10-08; si lo ve menos cálido, se ajusta
   `color`).
8. Hecho el 2026-12-21 (probado en Chromium, falta verlo en Edge): la página borra sola de IndexedDB los tramos de
   páginas cerradas que el servidor ya tiene. Tras la próxima caída, mirar `almacen-reclamado` en el registro.
9. Estrenar lo del 2026-12-21 en Edge + iPad: prueba de 10 s, resultado al parar, guion, aviso de auriculares, copia
   (`COPIA_DIR`) y `preparar` solo. En el registro: `revision`, `eco-en-micro`, `copia-hecha`, `preparar-fin`.
