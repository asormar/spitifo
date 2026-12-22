import { saved } from "../listen/saved.js";
import { saveResults } from "../listen/saveSong.js";
import { matchSong } from "./match.js";
import { saving } from "./saving.js";
import { ownedOf } from "./tracks.js";

/* ---------------------------------------------------------------------------
   GUARDAR MUCHAS

   Cada cancion que aun no es tuya necesita saber su version entera antes de
   guardarse, y eso tarda: se hace en segundo plano, por tandas cortas (las
   busquedas van de dos en dos, made/match.js), y la pantalla sigue libre. El
   avance se pinta en StreamErrors («Guardando 3 de 12…»).
   ------------------------------------------------------------------------- */

const BATCH = 4;

export const failedText = (n) => (n ? ` ${n === 1 ? "Una no se pudo" : `${n} no se pudieron`} guardar.` : "");

/* { keys, fresh, failed }: claves de biblioteca en el orden de la lista (las
   que ya eran tuyas tambien), ids que guardo esta llamada y cuantas faltan. */
export async function saveMany(songs, lib, { save = saveResults, match = matchSong } = {}) {
  const keys = new Array(songs.length).fill(null);
  const todo = [];
  songs.forEach((t, i) => {
    const own = ownedOf(t, lib);
    if (own) keys[i] = own.key;
    else todo.push(i);
  });
  const fresh = [];
  if (todo.length) saving.add(todo.length);
  for (let n = 0; n < todo.length; n += BATCH) {
    const batch = todo.slice(n, n + BATCH);
    const tried = await Promise.all(batch.map((i) => match(songs[i]).then(() => i, () => -1)));
    const found = tried.filter((i) => i >= 0);
    /* Una sola escritura por tanda, ya con todas encontradas: una clave por
       cancion y en el mismo orden. */
    const out = found.length ? await save(found.map((i) => songs[i]), "", lib).catch(() => null) : null;
    if (out) {
      found.forEach((i, k) => (keys[i] = out.keys[k] ?? null));
      fresh.push(...out.fresh);
    }
    saving.step(batch.length);
  }
  const got = keys.filter(Boolean);
  return { keys: [...new Set(got)], fresh, failed: songs.length - got.length };
}

export const undoSaved = (fresh, show, title = "las canciones") => async () => {
  if (!(await saved.remove(fresh))) show(`No se pudo quitar ${title} de tu biblioteca`);
};

export function savedText({ fresh, failed }) {
  const n = fresh.length;
  if (!n && !failed) return "Ya estaban en Tu biblioteca.";
  if (!n) return failed === 1 ? "No se pudo guardar." : `No se pudo guardar ninguna de las ${failed}.`;
  return (n === 1 ? "Guardada en Tu biblioteca." : `${n} canciones guardadas en Tu biblioteca.`) + failedText(failed);
}
