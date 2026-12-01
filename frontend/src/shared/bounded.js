/* ---------------------------------------------------------------------------
   CACHES CON TOPE

   Varios Map/Set a nivel de modulo (portadas, formatos, avisos de fallo...)
   viven toda la sesion y antes no tenian limite: una sesion larga los hacia
   crecer sin parar. Esto les pone un tope fijo con desalojo FIFO (se tira la
   clave mas vieja), que para un cache de "ya lo pedi" o "esto fallo" es
   suficiente: no hace falta un LRU real, solo dejar de crecer.

   Puras, sin window ni document: se prueban en Node.
   ------------------------------------------------------------------------- */

/* Pone `value` en `set` y, si se pasa de `cap`, saca la mas vieja. */
export function addBoundedSet(set, value, cap) {
  set.add(value);
  if (set.size > cap) set.delete(set.values().next().value);
}

/* Pone `key`/`value` en `map` y, si se pasa de `cap`, saca la mas vieja. */
export function setBoundedMap(map, key, value, cap) {
  map.set(key, value);
  if (map.size > cap) map.delete(map.keys().next().value);
}

/* Lo que dura una peticion de /api/stream/prepare antes de volver a hacerla: el
   backend olvida la URL al vencer (o al reiniciarse) y no avisa. Repetirla con
   la URL aun vigente sale de su cache, sin ir a YouTube. */
export const PREPARE_TTL_MS = 3_600_000;

/* Aviso que no espera respuesta (adelantar o preparar algo): `send` corre una
   vez por clave cada `ttl` ms. Si falla (rechazo, excepcion o respuesta no ok)
   la siguiente llamada lo repite, UNA sola vez por caducidad: sin bucles. */
export function askOnce(marks, key, send, ttl = Infinity, cap = Infinity) {
  const was = marks.get(key);
  const fresh = Boolean(was) && Date.now() - was.at < ttl;
  if (fresh && !was.again) return;
  const mark = { at: Date.now() };
  setBoundedMap(marks, key, mark, cap);
  const failed = () => {
    mark.again = !fresh;
  };
  new Promise((done) => done(send())).then((r) => r?.ok === false && failed(), failed);
}
