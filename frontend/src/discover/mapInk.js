import { CLUSTERS, parseMs } from "./map.js";

/* Colores, fuente y duración del movimiento salen de los tokens de la app. Se
   leen al montar y cuando cambia el tema (el atributo data-theme de <html>). */
export function readTheme(el) {
  const cs = getComputedStyle(el);
  const v = (name, fallback) => cs.getPropertyValue(name).trim() || fallback;
  return {
    palette: Array.from({ length: CLUSTERS }, (_, i) => v(`--genre-${i}`, "#6182f8")),
    ink: v("--ink", "#11111c"),
    halo: v("--s1", "#ffffff"),
    /* Fondo opaco del lienzo: el contexto se crea con alpha:false, asi que
       hay que pintarlo aqui en vez de dejar ver el --s1 del .gmap a traves. */
    bg: v("--s1", "#ffffff"),
    font: v("--font-body", "system-ui, sans-serif"),
    moveMs: parseMs(v("--t-move", "360ms")),
  };
}
