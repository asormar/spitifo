import { fold } from "../listen/library.js";

/* ---------------------------------------------------------------------------
   ¿ESTA CANCION YA ES TUYA?

   Una cancion de las listas llega con un id de catalogo (`extra.mbid`), sin el
   de YouTube con el que se guarda. Se reconoce de dos formas: por el id que le
   dio /api/made/match en esta sesion (`matched`) o, si aun no se busco, por
   artista principal + titulo exactos y una duracion parecida («Tema» en directo
   dura otra cosa y no es la misma). Modulo puro y pequeno: lo lee el corazon,
   que va en el arranque.
   ------------------------------------------------------------------------- */

const SAME_S = 6;

export const isMade = (t) => t?.source === "listenbrainz";
export const madeId = (t) => String(t?.extra?.mbid || t?.source_id || "");

/* id de catalogo -> id guardable (`yt:…`). Lo llena made/match.js. */
export const matched = new Map();

const mainArtist = (name) => fold(name).split(/\s*(?:,|;|&|\/)\s*|\s+(?:feat|ft|featuring|with|con|y|and|x)\.?\s+/)[0].trim();
const nameKey = (t) => `${mainArtist(t.artist || "")}|${fold(t.title || "")}`;

/* Un indice por biblioteca: `entries` solo cambia de identidad con ella. */
const indexes = new WeakMap();
function indexOf(entries) {
  let index = indexes.get(entries);
  if (index) return index;
  index = new Map();
  for (const e of entries) {
    if (e.kind === "video") continue;
    const key = nameKey(e);
    const at = index.get(key);
    if (at) at.push(e);
    else index.set(key, [e]);
  }
  indexes.set(entries, index);
  return index;
}

export function ownedMade(t, entries, savedById, byKey) {
  const id = matched.get(madeId(t));
  if (id) {
    const file = savedById?.get?.(id)?.file_key;
    const hit = byKey ? (file && byKey.get(file)) || byKey.get(id) : entries?.find((e) => e.sid === id || e.key === id);
    if (hit) return hit;
  }
  if (!entries?.length || !t.title) return null;
  const secs = Number(t.duration_s) || 0;
  return indexOf(entries).get(nameKey(t))?.find((e) => {
    const d = Number(e.duration) || 0;
    return !secs || !d || Math.abs(secs - d) <= SAME_S;
  }) || null;
}
