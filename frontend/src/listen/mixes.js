import { songs, recentEntries, topItems } from "./home.js";

/* ---------------------------------------------------------------------------
   MEZCLA DEL INICIO

   Las cuatro mezclas del disco de Inicio y que canciones entra en cada una.
   Todas dejan fuera los videos (no suenan en la cola). Solo se calcula la
   mezcla elegida, no las cuatro. Las cifras son constantes para poder
   cambiarlas en un sitio.
   ------------------------------------------------------------------------- */

export const MIXES = [
  ["all", "Toda tu biblioteca"],
  ["top", "Lo que más escuchas"],
  ["recent", "Añadido hace poco"],
  ["new", "Sin escuchar todavía"],
];

const RECENT_MIX = 30;
const TOP_MIX = 100;

export const mixName = (key) => (MIXES.find((m) => m[0] === key) || MIXES[0])[1];

/* Una cancion con algun reproducir u omitir ya se ha oido: omitir cuenta. */
const heard = (t) => Boolean(t) && ((Number(t.plays) || 0) > 0 || (Number(t.skips) || 0) > 0);

/* `hist` es la foto del historial ({ tracks }) y `byKey` el mapa clave -> entrada
   de la biblioteca. Sin historial, "nuevas" es todo y "mas escuchadas" no tiene
   nada. Una clave desconocida cae en "all". */
export function mixEntries(key, entries, hist, byKey) {
  if (key === "recent") return recentEntries(entries, RECENT_MIX);
  if (key === "top") return topItems(hist, byKey, TOP_MIX).map((t) => t.entry);
  const songs = entries.filter((e) => e.kind !== "video");
  /* Una guardada con archivo puede tener escuchas bajo las dos claves. */
  /* `plays` guarda la cuenta de toda pista, tambien de las que el tope del
     historial ya saco de `tracks`. */
  const played = (k) => heard(hist?.tracks?.[k]) || hist?.plays?.get?.(k) > 0;
  const listened = (e) => played(e.key) || (e.sid && played(e.sid));
  return key === "new" ? songs.filter((e) => !listened(e)) : songs;
}

/* ¿Tiene canciones esta mezcla? El chip solo cambia la cola si hay algo que
   sonar: una mezcla vacia no debe callar la musica que venia sonando. */
export const mixReady = (key, entries, hist, byKey) =>
  mixEntries(key, entries, hist, byKey).length > 0;

/* La linea bajo el titulo del disco. Una mezcla vacia dice por que. */
export function mixSub(key, n) {
  if (n > 0) return `${songs(n)} en orden aleatorio, sin fin`;
  if (key === "top") return "Todavía no hay canciones escuchadas.";
  if (key === "new") return "Ya has escuchado toda tu biblioteca.";
  return "Todavía no hay canciones.";
}
