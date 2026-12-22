/* ---------------------------------------------------------------------------
   FECHAS DE LAS LISTAS

   Las semanas empiezan en lunes, en hora local. Los nombres van escritos aqui:
   asi «21 de diciembre» sale igual en cualquier WebView y en los tests.
   ------------------------------------------------------------------------- */

export const MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto",
  "septiembre", "octubre", "noviembre", "diciembre"];
const DAY_MS = 86_400_000;

/* «2026-12-21» como dia local (new Date(texto) lo leeria en UTC). */
export function parseDay(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(text || "");
  return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
}

const pad = (n) => String(n).padStart(2, "0");
export const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export function mondayOf(date) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d;
}
export function nextMonday(date) {
  const d = mondayOf(date);
  d.setDate(d.getDate() + 7);
  return d;
}

/* «21 de diciembre» y «21 dic». */
export const longDay = (d) => (d ? `${d.getDate()} de ${MONTHS[d.getMonth()]}` : "");
export const shortDay = (d) => (d ? `${d.getDate()} ${MONTHS[d.getMonth()].slice(0, 3)}` : "");
export const changesOn = (d) => (d ? `cambia el lunes ${d.getDate()}` : "");

/* Dias enteros entre dos fechas, sin contar la hora. */
export const daysBetween = (a, b) =>
  Math.round((new Date(b.getFullYear(), b.getMonth(), b.getDate()) - new Date(a.getFullYear(), a.getMonth(), a.getDate())) / DAY_MS);

/* «actualizada hoy», «ayer», «el 14 de diciembre». `at`: segundos o ISO. */
export function checkedOn(at, now = new Date()) {
  const d = typeof at === "number" ? new Date(at * 1000) : at ? new Date(at) : null;
  if (!d || Number.isNaN(d.getTime())) return "";
  const days = daysBetween(d, now);
  return `actualizada ${days <= 0 ? "hoy" : days === 1 ? "ayer" : `el ${longDay(d)}`}`;
}

/* «Última vez en junio», con el año si no es el de ahora. `at`: segundos. */
export function lastTime(at, now = new Date()) {
  const d = new Date(at * 1000);
  const year = d.getFullYear() === now.getFullYear() ? "" : ` de ${d.getFullYear()}`;
  return `Última vez en ${MONTHS[d.getMonth()]}${year}`;
}
