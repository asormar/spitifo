import { exactArtist, artistIdFromEntries } from "./artistLogic.js";
import { fold } from "../listen/library.js";
import { searchArtists } from "./artistApi.js";

/* ---------------------------------------------------------------------------
   «MAS DE <ARTISTA>» DESDE ESCUCHAR

   Con el id de iTunes guardado en alguna cancion se abre la pagina directa.
   Si no lo hay, se busca el nombre y solo vale una coincidencia exacta (sin
   tildes ni mayusculas). Sin coincidencia se cae a una busqueda normal.
   ------------------------------------------------------------------------- */

/* Puro: que hacer con una respuesta de /api/artists/search?q=<name>&limit=1. */
export function linkFromSearch(name, results) {
  const hit = exactArtist(name, results);
  return hit ? { type: "itunesartist", id: hit.id, name: hit.name, genre: hit.genre } : null;
}

/* La pagina del id de iTunes guardado en alguna cancion, o undefined. */
function resolveSaved(name, entries) {
  const id = artistIdFromEntries(entries, name);
  return id != null ? { type: "itunesartist", id, name } : undefined;
}

/* Async: id guardado -> pagina directa; si no, buscar el nombre. Devuelve la
   vista de la pagina o null cuando no se encontro una coincidencia exacta. */
export async function resolveArtistLink(name, entries, search = searchArtists) {
  const saved = resolveSaved(name, entries);
  if (saved) return saved;
  try {
    const results = await search(name, 1);
    return linkFromSearch(name, results);
  } catch {
    return null;
  }
}

/* ---------------------------------------------------------------------------
   UNA SOLA PAGINA DE ARTISTA

   La ficha de un artista de la biblioteca es la pagina del catalogo. Lo
   resuelto se guarda por nombre durante la sesion: volver a la ficha no
   repite la busqueda ni pinta otra vez la espera. Un «no hay» no se guarda
   (puede ser la red caida) y se vuelve a intentar en la siguiente visita.
   ------------------------------------------------------------------------- */

const known = new Map();

/* Sin esperar: la vista del id guardado en las canciones (manda sobre lo
   recordado por nombre) o la ya conocida, o undefined si hay que preguntar. */
export const peekArtistLink = (name, entries) => resolveSaved(name, entries) || known.get(fold(name));

/* Como resolveArtistLink, recordando lo encontrado. */
export const artistLinkFor = (name, entries, search) =>
  resolveArtistLink(name, entries, search).then((view) => {
    if (view) known.set(fold(name), view);
    return view;
  });
