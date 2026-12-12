/* ---------------------------------------------------------------------------
   GRUPOS DEL MENU DE UNA CANCION DE LA BIBLIOTECA

   La misma forma que resultMenuGroups: grupos con etiqueta y items, en este
   orden, y los que no tienen items no se pintan. Lo destructivo va separado al
   final y "Cerrar reproductor", solo desde "Ahora suena", detras de todo. Puro,
   sin React ni DOM: se prueba en Node.
   ------------------------------------------------------------------------- */

import { LIST_ITEM, REMOVE_ITEM, SHARE_ITEM, UNLIST_ITEM, menuGroups, mi } from "../download/resultMenuActions.js";

/* «Cambiar foto» es de la cancion y del album: un solo item. */
export const PHOTO_ITEM = mi("photo", "UploadSimple", "Cambiar foto");

const streamable = (song) => song?.id && /^(yt:|ia:)/.test(song.id);

/* `inList`: se abrio desde la pagina de una lista, que anade «Quitar de esta
   lista» justo antes de quitarla de la biblioteca. */
export function songMenuGroups(entry, { fmt = "m4a", closePlayer = false, pc = false, inList = false } = {}) {
  const library = [LIST_ITEM];
  const saved = !!entry?.sid;
  const downloaded = !!entry?.downloaded;
  if (saved && !downloaded && streamable(entry?.song)) {
    library.push(mi("download", "DownloadSimple", "Descargar", { sub: fmt }));
  } else if (saved && downloaded) {
    library.push(mi("undownload", "Prohibit", "Quitar descarga"));
  }
  library.push(SHARE_ITEM);

  const go = [];
  if (entry?.album) go.push(mi("album", "VinylRecord", "Ir al álbum"));
  if (entry?.artist) go.push(mi("artist", "User", "Ir al artista"));

  const file = [PHOTO_ITEM];
  /* La ficha del archivo solo existe cuando la cancion lo tiene descargado. */
  if (downloaded) file.push(mi("file", "File", pc ? "Ver los datos del archivo" : "Datos del archivo"));

  return menuGroups({
    library,
    go,
    file,
    remove: inList ? [UNLIST_ITEM, REMOVE_ITEM] : [REMOVE_ITEM],
    closePlayer,
  });
}
