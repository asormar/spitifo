import { createRequestSlot } from "../shared/requestSlot.js";

/* Pedido de busqueda desde otra pantalla (el mapa de generos de Descubrir, la
   barra de arriba). Buscar lo consume al montarse o en cuanto se avisa.
   `remember` marca el texto que escribio el usuario: es lo unico que va a
   busquedas recientes (un genero o un artista que se pulsa, no). */
const slot = createRequestSlot();
let marked = false;

export function requestSearch(text, { remember = false } = {}) {
  /* El hueco ignora un texto vacio: tampoco cambia la marca del pendiente. La
     marca va antes porque el aviso es sincrono. */
  if (!String(text ?? "").trim()) return;
  marked = remember;
  slot.request(text);
}

/* { text, remember } una sola vez, o null. */
export function takeSearch() {
  const text = slot.take();
  return text && { text, remember: marked };
}
export const subscribeSearch = slot.subscribe;
