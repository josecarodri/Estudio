# Estudio v2 · Primera versión de prueba

> Ya está unido a la versión principal (2026-12-21). Queda como guía de validación.

La rama `estudio-v2` conserva los comandos y el formato de proyecto actuales. Para comparar resultados, usá una carpeta de episodio de prueba separada. Arrancá los dos navegadores con la misma versión. El servidor de esta rama conserva las grabaciones locales en su propia carpeta salvo que hayas configurado otra ruta.

## Durante la grabación

- Esperá a ver REC en los dos participantes. El indicador comprueba que llegan datos recientes de video y muestras WAV. No garantiza que haya movimiento en imagen ni que se entienda la voz.
- Si pasan 3 segundos sin muestras o 6 sin datos de video, revisá la pista indicada. Al iniciar hay 6 segundos de margen. Si el otro equipo no actualiza su estado en 15 segundos, el estudio deja de confirmar su grabación.
- Si aparece la alerta de almacenamiento, mantené la página abierta hasta confirmar la subida. Lo que quede en RAM se puede perder al cerrar.
- Los bloques de subida tienen un máximo de 8 MiB. El servidor compara secuencias y tamaños al cerrar. Esta comprobación no detecta daños que mantengan el mismo tamaño.

## Al editar

- Las pistas de nivel plano quedan fuera de la detección de turnos. Si el análisis no puede verificar el audio de un silencio, se conserva el tramo y aparece un aviso en la consola.
- Las inserciones se ubican respecto al original aunque haya varios cortes. El video VP8 se convierte a H.264 al importar. Otros videos siguen por copia directa.
- En un reparto nuevo con al menos cinco minutos de audio común se estima la variación entre cada WAV y el audio de su cámara. Una alerta de deriva requiere revisar el labial al principio y al final. Se mantiene el ajuste global para evitar modificar la velocidad sin validar el resultado. La medición no detecta desfases físicos entre imagen y audio dentro de la propia cámara.
- Para obtener el diagnóstico con material ya analizado, usá un montaje de prueba sin `--reanudar` ni `--recortar`.

## Validación antes de grabar un episodio

1. Ejecutá `npm ci` y `npm test`. Para las pruebas multimedia se necesitan FFmpeg, FFprobe y melt.
2. Probá primero una llamada corta entre Windows y el iPad con auriculares. Verificá la señal de los dos micrófonos y el cierre de todas las pistas.
3. En una sesión de prueba larga, superá 4 GB en la cámara del PC. Compará una palmada visible y audible al inicio, a mitad de sesión y al final en Kdenlive.
4. En otra prueba, interrumpí la red y restablecela. Confirmá que se reanude la subida, que los archivos se puedan decodificar y que la duración coincida con lo esperado. Conservá las copias originales hasta revisar el resultado.
