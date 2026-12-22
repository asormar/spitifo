import { localSetting } from "../shared/localSetting.js";

/* Dos marcas locales de «Traer tu música» (T115): si ya se abrió (quita la
   etiqueta «Nuevo» de Ajustes) y si se dijo «Ahora no» a la tarjeta de la
   biblioteca. Solo este dispositivo; no viajan con la biblioteca. */
const flag = (key) =>
  localSetting(key, false, {
    read: () => localStorage.getItem(key) === "1",
    write: (v) => (v ? "1" : "0"),
    valid: (v) => typeof v === "boolean",
  });

export const importOpened = flag("spitifo.import.opened");
export const importPromoHidden = flag("spitifo.import.promo-hidden");

/* Miles con espacio fino: «1 518». */
export const nf = (n) => String(n ?? 0).replace(/\B(?=(\d{3})+(?!\d))/g, "\u00a0");

/* La tarjeta solo sale con poca música, sin importaciones y si no se cerró. */
export const PROMO_MAX_SONGS = 50;
export function showPromo({ songs, batches, hidden }) {
  return !hidden && songs < PROMO_MAX_SONGS && !(batches && batches.length);
}
