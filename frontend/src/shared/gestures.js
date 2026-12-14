/* ---------------------------------------------------------------------------
   ARITMETICA DE GESTOS COMPARTIDA

   La de arrastrar una hoja para cerrarla: funciones puras, sin DOM. Las cifras
   son las de DESIGN.md: 35 % de la distancia o 0,5 px/ms confirman y, pasado
   ese umbral, solo cuenta un tercio de lo que se tira de mas.
   ------------------------------------------------------------------------- */

/* Cierre por arrastre: 35 % de la altura, o rapido hacia abajo (px/ms). */
export const CLOSE_FRACTION = 0.35;
export const CLOSE_SPEED = 0.5;
/* Pasado el 35 %, la tarjeta solo avanza un tercio de lo que se tira de mas. */
export const RESIST = 1 / 3;
/* El scrim se desvanece hasta el 70 % de la altura (mas alla, ya esta a 0). */
export const SCRIM_RANGE = 0.7;

/* El `dy` que de verdad se pinta: pasado el umbral, resiste. */
export function resistedDy(rawDy, height) {
  const threshold = height * CLOSE_FRACTION;
  return rawDy > threshold ? threshold + (rawDy - threshold) * RESIST : rawDy;
}

/* Opacidad del scrim para un `dy` ya resistido: 1 en reposo, 0 a partir de
   SCRIM_RANGE de la altura. */
export function scrimOpacity(dy, height) {
  const p = Math.min(1, Math.max(0, dy) / (height * SCRIM_RANGE));
  return 1 - p;
}

/* ¿Se suelta la tarjeta (cierra) o vuelve a su sitio? `dy` ya resistido. Un
   tiron hacia arriba la devuelve aunque haya pasado el 35 %: asi se rectifica
   a mitad de cierre. */
export function shouldDismiss(dy, velocity, height) {
  if (velocity < -CLOSE_SPEED) return false;
  return dy > height * CLOSE_FRACTION * 0.95 || velocity > CLOSE_SPEED;
}

/* `lostpointercapture` termina el gesto como `pointercancel`: el sistema puede
   quitar la captura (una llamada, un gesto del sistema, otra ventana) sin mandar
   `pointerup` ni `pointercancel`, y el arrastre se quedaba enganchado. Solo
   cuenta la que sale del propio elemento: al capturar un dedo que cayo sobre un
   hijo, el navegador suelta antes su captura implicita y ese aviso sube por el
   arbol hasta aqui. */
export const lostCapture = (end) => (e) => {
  if (e.target === e.currentTarget) end(e);
};

/* Movimiento minimo antes de decidir la direccion de un gesto. */
export const SLOP = 8;

/* Muestras recientes [valor, timeStamp]. Se guardan las cinco ultimas: con una
   muestra mas antigua la velocidad media se queda corta en un golpe rapido. */
export function pushSample(samples, value, time) {
  samples.push([value, time]);
  if (samples.length > 5) samples.shift();
  return samples;
}

/* px/ms entre la primera y la ultima muestra (0 si no hay tiempo). */
export function velocity(samples) {
  if (samples.length < 2) return 0;
  const [first, t0] = samples[0];
  const [last, t1] = samples[samples.length - 1];
  return t1 > t0 ? (last - first) / (t1 - t0) : 0;
}
