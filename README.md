# Estudio — grabación local de llamadas a dos (estilo Riverside)

Haz una videollamada entre **un PC y un iPad** —en la misma casa o **en ciudades distintas, con wifis distintas**— y
graba en cada dispositivo, **en local y en alta calidad**, su propia cámara y su propio micrófono (sin la compresión ni
los cortes de la llamada). Al mismo tiempo se graba **la llamada** como referencia. Todo se sube al PC mientras grabas y
queda listo para sincronizar en tu editor de vídeo.

Este repo trae también **el editor del podcast** (`edicion/`): toma lo grabado y monta el episodio en **Kdenlive**, sin
abrir el programa, hasta el vídeo final para YouTube. Ver [Edición del podcast](#edición-del-podcast-edicion).

## Cómo funciona

```
   Ciudad A (PC, anfitrión)                                  Ciudad B (iPad, invitado)
 ┌──────────────────────────┐                             ┌──────────────────────────┐
 │ servidor Estudio         │◄── enlace https público ────│ Safari                   │
 │  · guarda grabaciones    │    (túnel de Cloudflare)    │  · graba cámara + micro  │
 │ Chrome                   │     señalización, reloj,    │    en local, alta calidad│
 │  · graba cámara + micro  │     subida de archivos      │  · lo sube por trozos    │
 └──────────────────────────┘                             └──────────────────────────┘
              ▲                    videollamada (WebRTC)                ▲
              └──────────── directa, o por TURN si las redes lo bloquean┘
```

El **PC hace de estudio**: ejecuta un pequeño servidor que guarda los archivos de los dos. Con `npm run internet` crea
automáticamente un **enlace https público** (gratis, sin cuenta, mediante Cloudflare) que la otra persona abre desde
cualquier lugar. La calidad de la llamada no afecta a la grabación: cada dispositivo graba lo suyo en local y lo sube
aparte, aunque su conexión sea lenta.

## Qué se graba

Por cada persona, en `grabaciones/<sala>/<fecha_hora>/` del PC:

| Archivo | Qué es |
|---|---|
| `ana_camara.mp4` / `.webm` | Cámara + micrófono **del propio dispositivo**, hasta 1080p/4K (5–35 Mbps). Es la pista buena para editar. |
| `ana_audio.wav` | Micrófono **sin pérdida** (WAV PCM 16 bits, 48 kHz), empezando en la muestra exacta. |
| `ana_llamada.mp4` / `.webm` | La llamada tal como se vio: las dos cámaras lado a lado (720p) + el audio de ambos. Referencia opcional. |
| `session.json` | Tiempos de cada pista en el reloj común y datos para sincronizar. |

El iPad (Safari) graba en MP4 H.264/AAC; Chrome/Edge en el PC graban en **WebM con H.264** (`jc_camara.webm`): en MP4 su
grabador cierra la página cuando el archivo llega a 4 GB (ver «Resistencia a fallos»). El editor lo pasa a MP4 sin
recodificar al importar. La cámara se
pide a 30 fps como mucho (si la cámara lo admite): el montaje va a 30, y a 60 se gastan los bits en fotogramas que se tiran.

Al descargarlos desde **Grabaciones**, los archivos llegan con la sesión delante del nombre
(`2026-10-10_21-30-05_ana_camara.mp4`): si bajas varias sesiones a la misma carpeta no se confunden. Para editar en
este mismo PC no hace falta descargarlos: el editor (`edicion/`, con `node cli.js importar --copiar`) los copia
directamente de `grabaciones/`, con su `session.json`.

> **¿Usas Windows?** Sigue la guía paso a paso [INSTALAR-WINDOWS.md](INSTALAR-WINDOWS.md): se instala y se
> arranca con doble clic, sin escribir comandos.

## Requisitos

- **En el PC (anfitrión):** Windows, Mac o Linux con **Node.js 18 o superior** (https://nodejs.org) y Chrome o Edge.
- **En el iPad (invitado):** Safari, iPadOS 16.4 o superior recomendado. No hay que instalar nada.
- Para la mejor calidad de audio: **auriculares** en los dos lados.
- Conexión: para 1080p conviene que el invitado tenga **≥ 12 Mbps de subida**. Si tiene menos no se pierde nada: lo
  que no da tiempo a subir se guarda en su iPad y se termina de subir al acabar (o elige 720p).

## Uso desde ciudades distintas (por internet)

En el PC, la primera vez (en la carpeta del Estudio, la de este repositorio):

```bash
npm install
```

Cada vez que vayas a grabar:

```bash
npm run internet
```

Aparece algo así:

```
   En este PC:          http://localhost:8080
   ┌───────────────────────────────────────────────────┐
   │  🌍  https://palabras-al-azar.trycloudflare.com  │
   └───────────────────────────────────────────────────┘
```

1. **En el PC** abre `http://localhost:8080`, escribe tu nombre y pulsa **Entrar**.
2. Pulsa **Copiar enlace** (arriba) y envíaselo a la otra persona por WhatsApp, correo…; ya lleva el enlace público y
   la sala. El enlace cambia cada vez que arrancas `npm run internet`.
3. **En el iPad** la otra persona abre el enlace en Safari, pone su nombre, pulsa **Entrar** y permite cámara y micrófono.
4. Arriba verás **«sincronía ±N ms»** y **«llamada directa»** o **«llamada vía TURN»**.
5. Cualquiera de los dos pulsa **● Grabar**: cuenta atrás, destello, y a grabar.
6. **■ Detener** para los dos. Espera a que en *Archivos de este dispositivo* ponga **✓ Guardado en el servidor** en
   ambos (el PC muestra también el progreso del iPad). **El invitado no debe cerrar Safari hasta entonces.**
7. Abre **Grabaciones** (arriba a la derecha) o la carpeta `grabaciones/`. Para editar no hay que descargar nada (ver «Edición del podcast»).

> El PC tiene que estar encendido y con `npm run internet` en marcha durante toda la sesión (y hasta que termine la
> subida). No hace falta abrir puertos en el router.

### Si la llamada no conecta (servidor TURN)

Entre la mayoría de redes la llamada va directa. Algunas (datos móviles, redes de empresa o universidad, ciertos
routers) lo impiden; entonces el estudio avisa de que la llamada no conecta. **La grabación funciona igualmente**, pero
para verse y oírse hace falta un servidor TURN que retransmita la llamada. La opción más sencilla y gratuita
(1000 GB al mes) es **Cloudflare Realtime TURN**:

1. Crea una cuenta gratuita en https://dash.cloudflare.com → **Realtime** → **TURN Server** → *Create*.
2. Copia `.env.ejemplo` como `.env` (en la carpeta del Estudio) y pega el **Turn Token ID** y el **API Token**:
   ```
   CLOUDFLARE_TURN_KEY_ID=...
   CLOUDFLARE_TURN_API_TOKEN=...
   ```
3. Reinicia `npm run internet`. Al arrancar debe decir `TURN: configurado ✓`.
   Puedes comprobarlo antes con `npm run probar-turn`. En Windows, el doble clic en
   `Configurar TURN (Windows).bat` hace los pasos 2 y la comprobación por ti.

También sirve cualquier otro TURN (coturn propio, Metered, Twilio…) con `TURN_URL`, `TURN_USER` y `TURN_PASS`.
Recomendado configurarlo antes de una grabación importante.

### ¿Prefieres una dirección fija? (Tailscale Funnel) — recomendado para grabar episodios

Con `PUBLICO=tailscale` en `.env` (o `node server.js --tailscale`) el estudio se publica con **Tailscale Funnel** en
`https://<tu-pc>.<tu-red>.ts.net`, siempre la misma dirección. Requiere Tailscale instalado en el PC con sesión
iniciada; la primera vez pide activar Funnel en el navegador. Ver [INSTALAR-WINDOWS.md](INSTALAR-WINDOWS.md#8-opcional-enlace-fijo-con-tailscale-funnel).
El enlace solo responde mientras el estudio está abierto.

Es lo recomendado para los episodios por una razón más que la comodidad: lo que el iPad aún no ha subido se guarda
en Safari **para esa dirección**. Con el enlace de Cloudflare, si se cae el túnel y hay que arrancarlo de nuevo, el
enlace nuevo es otra dirección y Safari no le deja ver lo guardado con la anterior: lo pendiente solo se puede rescatar
con **Descargar copia** desde la página vieja. Con la dirección fija, al volver a abrirla aparece en «Grabaciones sin
terminar de subir» y se sube con un toque.

Otra opción: un túnel con nombre de Cloudflare o ngrok hacia `http://localhost:8090` y `PUBLIC_URL=https://…` en `.env`.

### Seguridad del enlace público

Los túneles apuntan a un puerto interno (8090, solo accesible desde el propio PC) que **exige la clave secreta** del
enlace de invitación (`&k=…`, guardada en `.env` como `CLAVE_ACCESO`) y **no da acceso a las grabaciones**: estas solo
se ven desde `http://localhost:8080` en el PC del estudio.

## Sin modo «misma wifi»

Se quitó (2026-11): el estudio arrancaba ofreciendo primero las direcciones de la wifi local y el enlace podía salir
con la IP de la casa, que no conectaba. Ahora `npm start` y `npm run internet` hacen lo mismo: abren siempre el enlace
por internet, aunque estéis en la misma casa. `http://localhost:8080` solo responde en el propio PC. Si el túnel tarda,
la casilla del enlace dice «Preparando el enlace por internet…» y se rellena sola.

## Cómo se sincroniza

1. **Reloj común**: ambos dispositivos miden continuamente su desfase con el reloj del PC y usan la medida más rápida
   del último minuto. El invitado además afina su reloj **directamente con el PC anfitrión** por la conexión de la
   llamada, que suele ser más rápida que pasar por el túnel. Así ambos empiezan a grabar a la misma hora programada.
2. **Claqueta digital**: 1 s después del inicio se inserta un **pitido de 1 kHz** directamente en todas las grabaciones
   (no se oye por los altavoces ni pasa por la llamada), a la misma hora en los dos dispositivos. Al detener hay un
   **segundo pitido**, 1 s antes del final. En pantalla verás un destello en cada uno.
3. **Al editar** (`edicion/`): el editor coloca cada pista en su sitio contra la grabación de la llamada y usa los
   pitidos para saber dónde empieza y acaba la conversación. Un tramo que empezó tarde (retomado tras una caída, o de
   una página que se unió con la grabación en marcha) no lleva pitido de inicio: se sitúa con la hora de inicio de su
   pista y la grabación de la llamada. No se corrige deriva entre los relojes: medida en el primer episodio, no la
   hay (1 ms en una hora).

## Consejos para una buena grabación

- **iPad**: conéctalo al cargador, activa *No molestar*, y **no salgas de Safari ni bloquees la pantalla** mientras
  grabas ni mientras sube (iPadOS pausa la cámara y la red en segundo plano). La app mantiene la pantalla encendida.
- Marca **«Uso auriculares»** si ambos lleváis auriculares: se desactivan la cancelación de eco y la reducción de ruido
  y el audio suena más natural. Sin auriculares, déjalo desmarcado para evitar eco.
- La **grabación de la llamada** viene activada por defecto en el PC y desactivada en el iPad para no cargarlo.
- Haz una prueba corta con la otra persona antes de la grabación real.
- **Micro bajo**: si tu voz llega baja, sobre tu imagen sale «🎙 Tu micro llega bajo: acércate o súbele el volumen»
  (o «satura», si recorta), y la otra persona lo ve sobre la tuya («🎙 El micro de DJ llega bajo»). Corrígelo antes
  de grabar: al editar habría que subirlo mucho, y con él el ruido. Se mide la voz de los últimos 20 s (lo que pasa
  claramente del ruido de fondo): «bajo» si lo normal no llega a −32 dBFS. Mientras hablas solo tú, la otra persona
  no cuenta. Queda en el registro (`micro`) y en cada latido.
- **Micro y cámara recordados**: el micro y la cámara que elijas se recuerdan en ese navegador y se vuelven a pedir
  al entrar (por id o, si cambió, por el nombre). Si no hay ninguno guardado se pide el predeterminado de Windows
  (salvo que sea una webcam): Edge, por su cuenta, llegó a dar el micro de la C920 (voz lejana y con eco). La lista no
  repite los alias «Predeterminado - …» / «Comunicaciones - …». Si el micro en uso es el de una webcam y hay otro
  conectado, se avisa debajo de «Micrófono» recomendando el predeterminado de Windows o, si es el integrado
  (Realtek…), uno externo. El nombre del micro y de la cámara queda en el registro (`sala`, `mic_etiqueta` en cada latido) y
  en `session.json` (`participants.<id>.micro` / `.camara`).

## Antes de grabar: la prueba de 10 segundos

**Probar 10 s** graba a los dos con todo lo de una grabación de verdad (claqueta, archivos, subida), se para sola y
dice si cada uno tiene imagen, voz y pitido. Se puede ver ahí mismo: cada uno lo suyo y, en el PC, también lo del
otro. No cuenta como episodio: el editor la ignora y se borra al arrancar el estudio pasado un día.

## Al parar: cómo quedó

Cuando todo está subido, los dos ven el resultado, leído de los archivos del PC (`lib/revision.js`): cuánto dura cada
uno, si hay voz, si falta un rato (y desde qué minuto) o si el micro estuvo mudo. Con **✓ Todo bien** ya se puede
cerrar la página. Después, el PC sigue solo (`lib/despues.js`), siempre que el estudio siga abierto:

- **Copia de seguridad** en la carpeta de `COPIA_DIR`, mejor en otro disco: doble clic en
  **«Elegir copia de seguridad (Windows).bat»**. Sin elegirla no se copia nada. La copia no se borra nunca sola, tampoco
  con `limpiar --estudio`: hay que vaciarla a mano.
- **Preparar el episodio** para editar (`edicion: preparar`), cuando salen de la sala o a los 10 min de parar. Junta las
  partes de la misma tanda, se interrumpe si se vuelve a grabar y se repite luego. No lo hace si queda alguna pista
  incompleta. Se quita con `PREPARAR_SOLO=0`. Lo que hace queda en `logs/preparar-*.log`.

## Guion compartido

Los temas y las notas los ven y editan los dos, y se guardan en `grabaciones/<sala>/guion.json`. Grabando, **Empezar**
marca cuándo se pasa a cada tema: salen como capítulos de YouTube si no se eligen otros al editar.

## Marcas mientras se graba

Mientras se graba aparecen dos botones junto a **■ Detener** (en el PC, también con teclas):

- **✂ Cortar** (tecla **C**): abre un tramo para cortar —llora la niña, se va la conexión, alguien se equivoca— y la
  siguiente pulsación, de cualquiera de los dos, lo cierra. Los dos ven que hay un tramo abierto y cuánto lleva. Si
  nadie lo cierra, se cierra al parar.
- **★ Bueno** (tecla **B**): marca un buen momento, lo que se acaba de decir. Debajo se puede escribir qué fue (**Enter**
  para ir a la casilla); si no, se va sola.

Se guardan en `session.json` (`marcas`) con la hora del servidor. El editor (`edicion/`) convierte los ✂ en
propuestas de corte y los ★ en una lista de momentos buenos, y los pone como guías en el proyecto de Kdenlive.

## Resistencia a fallos

- **El límite de 4 GB de Edge y Chrome** (2026-11-16): grabando en MP4, su grabador cierra la página cuando el archivo
  de una pista llega a 4 GB (2^32 bytes: unos 58 min de cámara a 1080p). Así se cortaron las grabaciones del 2026-10-03
  y del 2026-10-18, siempre en el PC y nunca en el iPad. Está reproducido con `http://localhost:8080/prueba-4gb.html`
  (graba ruido y lo tira: llega a 4 GB en unos minutos y dice si la página aguanta con cada formato): con MP4 se cae
  justo a los 4 GB; con WebM pasa de largo. Por eso el PC graba en WebM. Si un navegador de esa familia solo supiera
  MP4, la página avisa desde los 3,4 GB para parar y volver a grabar, y cada latido del registro lleva
  `pista_mayor_mb`.
- Cada segundo de grabación se guarda primero **en el propio dispositivo** (IndexedDB) y después se sube en orden.
  Si internet se corta, la grabación continúa y la subida se reanuda sola al volver la conexión.
- Si se cae la conexión con la sala (un parpadeo del wifi, de la red del iPad o del túnel), la otra persona **no cuelga
  la llamada**: se le da un **periodo de gracia de 45 s** para volver. Si vuelve con la misma página, la llamada
  (vídeo y audio, que van por otro camino) sigue como estaba, sin imagen congelada. Solo se rehace si la llamada
  murió de verdad o si la persona vuelve con una página nueva (p. ej. tras recargar). Un cierre a propósito de la
  pestaña apenas espera.
- **Si la llamada se queda sin conectar** (la oferta o la respuesta se perdieron por el camino, o se cayó y no vuelve
  sola), a los 20 s se rehace entera sin que nadie toque nada; antes se quedaba en «conectando…» hasta recargar. Cada
  intento espera el doble (hasta 2 min). La grabación local no se entera. En el registro: `llamada-atascada`.
- **Si la página se cierra o falla en plena grabación** (p. ej. un fallo del navegador), la otra persona **sigue
  grabando** sin tocar nada. Al volver a abrir el estudio (en los siguientes 15 min) aparece un aviso grande:
  **«La página se cerró mientras se grababa — Volver a entrar y seguir grabando»**. Con un clic entra en la sala y
  **empieza a grabar al instante**, como un **tramo nuevo de la misma grabación**: sin cuenta atrás, sin pitido ni
  destello (sonarían en mitad de la conversación) y con archivos propios (`jc-2_camara.mp4`, `jc-2_audio.wav`…).
  En `session.json` esa persona figura con `retomada: true` y `retomaDe: "jc"`. Hace falta el clic porque los
  navegadores no dejan arrancar el audio sin un gesto del usuario. La parte que se grabó antes de la caída se conserva
  (hasta el último trozo subido). Para sincronizar el tramo nuevo no hay pitido de inicio: se alinea con la grabación
  de la llamada y con la hora de inicio de cada pista.
- **Si una página se pierde la orden de grabar** (se cortó su conexión justo al pulsar ● Grabar) **o entra con la
  grabación ya en marcha**, empieza a grabar sola en unos segundos, como un tramo sin pitido (en `session.json`,
  `tarde: true`). **Si se pierde la de parar**, para sola. Cada página comprueba el estado de la sala cada 5 s, además
  de al volver a conectarse. Antes, quien se perdía la orden de grabar no grababa nada en toda la sesión.
- Sobre la imagen de la otra persona se ve si graba: **● REC**, o **⚠ NO ESTÁ GRABANDO** en ámbar si a los 5 s de
  empezar su página aún no graba.
- Si se cierra la pestaña a mitad de la subida, al volver a abrir el estudio aparece **«Grabaciones sin terminar de
  subir»** con opciones para subirlas, descargarlas o borrarlas. Lo que el servidor ya confirmó entero se borra del
  dispositivo al volver a abrir el estudio (antes se quedaba para siempre, unos 10 GB por episodio).
- Tras grabar, cada pista tiene un botón **Descargar copia** que la reconstruye desde el dispositivo. Si el navegador no
  deja usar IndexedDB (o se llenó el disco), los trozos van en memoria y se sueltan al subirse: entonces la copia es
  **el resto**, lo que aún no tiene el servidor (con la cabecera del vídeo, para que se pueda abrir), y lo dice: «Hasta
  el minuto 12:30 ya está en el servidor…». Se llama `…_camara.resto-<bytes>.mp4` y el editor la junta exacta con lo del
  servidor (`node cli.js juntar-copia`). Si todo está ya en el servidor, lo dice y no da un archivo vacío.
- Si el servidor se reinicia, las pistas continúan donde se quedaron (si se cayó justo entre guardar un trozo y
  apuntarlo, ese trozo no queda duplicado). Un trozo solo se confirma a la página cuando está guardado **y** apuntado:
  si falla apuntarlo (disco lleno, antivirus), se quita y el reintento lo guarda, así la página no lo borra antes de tiempo. Con `npm run internet` el enlace cambia: lo que el invitado tenga pendiente
  solo se puede rescatar desde su página vieja con **Descargar copia** (ver Tailscale, más arriba). **La grabación
  en marcha también se recupera** (es la última sesión de la sala, sin parada y con archivos que crecían hace menos de
  15 min; en el registro, `grabacion-recuperada`): se puede parar para los dos, marcar y retomar como si nada. Si aun
  así el servidor no la tuviera, **■ Detener** la para igualmente en esa página.
- `session.json` se escribe siempre entero (aparte, y se cambia de nombre): un corte de luz no lo deja a medias, y una
  sesión ilegible no tumba la lista de grabaciones.
- Los WAV valen en todo momento (su cabecera se actualiza con cada trozo), aunque la página muera antes de cerrarlos,
  y la hora de inicio de cada pista queda en `session.json` en cuanto se sabe.
- Si el audio del dispositivo se detiene en plena grabación (en el iPad: una llamada, Siri…), la página avisa para
  reanudarlo con un toque, y el registro lo anota (`audio-estado`, y `audio_retraso_ms` en los latidos).

## Si algo falla: el registro

El estudio anota lo que ocurre en `logs/estudio-AAAA-MM-DD.log` (un archivo por día, texto plano). El servidor y las
páginas de cada persona escriben ahí, con la hora:

```
21:36:41.003 cliente:jc latido grabando=si grabadores=recording+recording+... llamada=connected memoria_mb=212
21:36:50.412 servidor ws-cerrado sala=dtp peer=ce00… nombre=JC codigo=1006 conectado_s=3512
21:36:50.413 servidor peer-ausente sala=dtp peer=ce00… nombre=JC gracia_s=45
```

- **`latido`**: cada 30 s, el estado de cada página (grabando, estado de la llamada, memoria, subidas pendientes). Si una
  página muere de golpe, el **último latido** dice cuándo y cómo estaba.
- **`ws-cerrado` / `peer-ausente` / `ws-reconectado` / `peer-salio`**: la conexión con la sala, con el código de cierre
  (`1006` = corte sin aviso, que es lo típico de un fallo de red o de que el navegador se cierre de golpe).
- **`error`**: errores de la página, del grabador o de la cámara.
- **`registro-atasco`**: el registro de esa página estuvo un rato sin llegar (desde cuándo, cuántos intentos y por qué);
  lo de ese rato llega después, con su `hora_cliente`. Cada latido lleva `registro_cola` (lo que espera para salir).

Cómo llega el registro de las páginas: cada 5 s, con una petición normal, una a la vez y cortada a los 15 s si el
servidor no contesta (luego se reintenta, sin perder ni repetir nada). Solo al ocultarse o cerrarse la página va con
`sendBeacon`, en un paquete de menos de 30 KB que incluye lo que estuviera en camino. Antes los envíos normales iban
con `keepalive`: el navegador solo deja 64 KiB de esos en vuelo y, agotados, los rechaza todos; el 2026-10-18 el
registro del PC de JC (Edge) no llegó en 70 minutos (llegó de golpe cuando el paquete pasó de 60 000 caracteres y
salió sin `keepalive`) y se perdieron sus últimos 7 minutos al cerrarse la página.
- Al avisar de un problema, **guarda ese archivo** (y, en Windows, mira si Edge o Chrome dejaron un informe en
  `%LOCALAPPDATA%\Microsoft\Edge\User Data\Crashpad\reports`).

Ajustes opcionales en `.env`: `GRACIA_MS` (45000), `PINGS_SIN_RESPUESTA` (3 pings de 15 s) y `LOGS_DIR`.

## Edición del podcast (`edicion/`)

El editor monta el episodio a partir de lo que se grabó aquí: importa cada sesión de `grabaciones/` como una parte,
sincroniza cámaras y micros con la llamada, corta a quien habla, quita los silencios largos y lo que se marque, escribe
el proyecto de **Kdenlive** (sin abrir el programa) y lo renderiza con `melt` hasta el vídeo final para YouTube
(−14 LUFS, H.264). Las caídas se resuelven solas: los tramos retomados (`jc-2_…`) se juntan con su persona y una
llamada partida se une en una.

```
cd edicion
node cli.js preparar                  # crea el episodio, trae las sesiones del Estudio y propone cortes
node cli.js estado                    # por dónde va y cuál es el siguiente paso
node cli.js episodio --solo-montaje   # proyecto para revisarlo en Kdenlive
node cli.js revision                  # vídeo corto con cada empalme, para dar el visto bueno desde el móvil
node cli.js episodio --reanudar       # render + acabado + verificación
node cli.js youtube                   # subtítulos, capítulos y descripción
node cli.js shorts                    # shorts verticales de los ★
node cli.js limpiar --estudio         # qué se puede borrar ya (con --confirmar, lo borra)
```

Sin carpeta, cada comando trabaja sobre el episodio más reciente (o sobre el de la fecha que se le dé: `2026-11-15`).

Además cubre con la otra cámara los tramos en que una se congela o se queda en negro, pone a los dos en pantalla
partida cuando la conversación va y viene deprisa, y el nombre de cada uno la primera vez que sale.

Hace falta **ffmpeg** y, para renderizar, **Kdenlive** (trae `melt`). Para transcribir, whisper.cpp (opcional). Con
Claude Code, el skill `/episodio` lleva el proceso entero. Detalles: [`edicion/README.md`](edicion/README.md); lo vigente
y lo pendiente: [`edicion/ESTADO.md`](edicion/ESTADO.md); cómo se llegó a cada decisión: [`edicion/HISTORIAL.md`](edicion/HISTORIAL.md).

## Estructura

```
server.js                Servidor: web, sala por WebSocket, reloj común, recepción de grabaciones, TURN, túnel
lib/core.js              Utilidades (WAV, nombres, orden de trozos)
lib/env.js               Lectura de .env
lib/revision.js          Comprobación de los archivos al parar
lib/despues.js           Copia de seguridad y preparación del episodio al acabar
lib/guion.js             Guion compartido de la sala
public/index.html        Estudio (preparación + llamada + grabación)
public/grabaciones.html  Lista de sesiones y descargas
public/js/app.js         WebRTC, grabadores, claqueta, interfaz
public/js/uploader.js    Guardado local + subida en orden con reintentos
public/js/clock.js       Reloj común
public/js/pcm-worklet.js Captura de audio WAV con inicio exacto
tests/                   Pruebas de la grabación (npm test pasa también las de edicion/tests)
edicion/                 Editor del podcast: montaje en Kdenlive, render y acabado (ver edicion/README.md)
.claude/skills/episodio/ Proceso fijo para editar un episodio con Claude Code
```

Variables (en `.env` o en el entorno): `PORT` (8080), `GRABACIONES_DIR`, `PUBLIC_URL`, `PUBLICO` (`cloudflare`/`tailscale`), `CLAVE_ACCESO`, `PUBLIC_PORT` (8090),
`CLOUDFLARE_TURN_KEY_ID`, `CLOUDFLARE_TURN_API_TOKEN`, `TURN_URL`, `TURN_USER`, `TURN_PASS`, `COPIA_DIR`, `PREPARAR_SOLO` (1).
