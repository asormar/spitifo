import { reducedMotion } from "./motion.js";

/* Relanza `.nudge` sobre un elemento: quitar la clase, forzar reflow y
   volverla a poner. Con movimiento reducido no se toca: no hay animacion
   que relanzar ni reflow que pagar. Lo comparten los avisos de descarga,
   busqueda y listas. */
export function nudge(el) {
  if (!el || reducedMotion()) return;
  el.classList.remove("nudge");
  void el.offsetWidth;
  el.classList.add("nudge");
}

export default nudge;
