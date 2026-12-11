import { fold } from "../listen/library.js";
import { splitArtistCredit } from "../player/npLinks.js";
import { songIdOf } from "../shared/songId.js";

/* ---------------------------------------------------------------------------
   LO QUE SUENA DESPUES DE UN RESULTADO DE BUSCAR

   Tocar una cancion en Buscar ya no llena la cola con los demas resultados
   (diez versiones de lo mismo): suena la elegida y, detras, las canciones del
   MISMO artista que ya estan en la biblioteca. Sin ninguna, la cola queda en
   la elegida y la reproduccion se detiene al final. modulo puro: las entradas
   (o las pistas ya armadas) solo necesitan artist, title, key y, si lo tienen,
   sid.
   ------------------------------------------------------------------------- */

const UNKNOWN = new Set(["", "artista desconocido", "unknown", "[unknown]"]);

/* El artista principal de un credito: "A feat. B" y "A & B" son A. */
export function mainArtist(name) {
  return (splitArtistCredit(name)[0]?.name || String(name ?? "")).trim();
}

/* El titulo sin las coletillas de la version: "(Official Video)", "[live]" o
   " - Remastered" no hacen otra cancion. Para excluir la que ya suena. */
const titleCore = (title) =>
  fold(title)
    .replace(/(\([^)]*\)|\[[^\]]*\])/g, " ")
    .replace(/\s+-\s+.*$/, "")
    .replace(/\s+/g, " ")
    .trim();

/* Las de la biblioteca que siguen a `played` (un resultado de Buscar): mismo
   artista principal, sin contar mayusculas ni tildes, y sin la cancion que ya
   suena —misma cancion guardada (sid) o mismo titulo con el mismo artista.
   Los demas resultados de la busqueda no entran aqui por construccion: quien
   llama pasa solo la biblioteca. */
export function libraryAfter(played, items) {
  const main = fold(mainArtist(played?.artist || played?.result?.artist));
  if (UNKNOWN.has(main)) return [];
  const sid = played?.sid || songIdOf(played) || songIdOf(played?.result);
  const core = titleCore(played?.title || played?.result?.title);
  return (items || []).filter((e) => {
    if (!e || fold(mainArtist(e.artist)) !== main) return false;
    if (sid && (e.sid === sid || e.key === sid)) return false;
    return !(core && titleCore(e.title) === core);
  });
}
