import { canOpenAlbumSheet } from "../player/npLinks.js";
import { autoDownload } from "../settings/autoDownload.js";
import { FORMATS, trackState } from "./constants.js";
import { dlText, dlWaiting } from "./dlState.js";
import { needsResolve } from "./resolveResult.js";

/* ---------------------------------------------------------------------------
   GRUPOS DEL MENU DE UN RESULTADO

   Que se ve y en que orden depende solo del resultado: los grupos con items
   van en este orden y los vacios no se pintan. El estado de descarga llega de
   la pantalla para no leer almacenes aqui. Puro, sin React ni DOM.
   ------------------------------------------------------------------------- */

/* Un item de menu: { kind, icon, text } mas lo que se anada (sub, disabled...). */
export const mi = (kind, icon, text, more) => ({ kind, icon, text, ...more });

const canDownload = (t) => trackState(t) === "full" || needsResolve(t);

/* «Escuchar» es igual en Buscar y en la biblioteca: una sola copia de las
   acciones y del texto, que comparten los dos menus. */
export const PLAY_ITEMS = [
  mi("next", "Playlist", "Reproducir a continuación"),
  mi("end", "Queue", "Añadir al final de la cola"),
];

/* «Cerrar reproductor» va siempre el ultimo, tanto en el menu de la biblioteca
   abierto desde "Ahora suena" como en el menu de resultados de un stream. */
export const CLOSE_PLAYER_GROUP = {
  label: "Reproductor",
  items: [mi("closePlayer", "X", "Cerrar reproductor")],
};

/* Las acciones de «Tu biblioteca» y «Quitar» tienen un solo texto y una sola
   clave en todos los menus de cancion (resultado, stream, biblioteca). */
export const LIST_ITEM = mi("list", "ListPlus", "Añadir a una lista…");
/* El subtítulo de Guardar depende del ajuste de descarga automática, así que
   se arma al abrir el menú y no una sola vez al cargar el módulo. */
export const saveItem = () =>
  mi("save", "Heart", "Guardar en tu biblioteca", {
    sub: autoDownload.get()
      ? "Sale en tu biblioteca y se descarga sola"
      : "Sale en tu biblioteca y se escucha con conexión",
  });
export const SAVE_ITEM = saveItem();
export const QUEUE_ITEM = mi("queue", "Queue", "Añadir a la cola");
export const SHARE_ITEM = mi("share", "Share", "Compartir");
export const UNLIST_ITEM = mi("unlist", "X", "Quitar de esta lista");
export const REMOVE_ITEM = mi("remove", "Trash", "Quitar de tu biblioteca", { danger: true });

/* El orden de todos los menus de una cancion: Escuchar, Tu biblioteca, Ir a,
   Archivo, Quitar y, solo desde "Ahora suena", Reproductor. Cada contexto
   rellena lo que le aplica; los grupos vacios no se pintan. */
export function menuGroups({ library = [], go = [], file = [], remove = [], closePlayer = false }) {
  const groups = [
    { label: "Escuchar", items: PLAY_ITEMS },
    { label: "Tu biblioteca", items: library },
    { label: "Ir a", items: go },
    { label: "Archivo", items: file },
    { label: "Quitar", items: remove },
  ].filter((g) => g.items.length);
  return closePlayer ? [...groups, CLOSE_PLAYER_GROUP] : groups;
}

/* `saved` y `canSave` salen de useSaveTarget (el mismo estado que el corazon):
   un resultado que solo suena 30 s no se puede guardar ni meter en una lista. */
export function resultMenuGroups(t, { fmt, downloaded = false, saved = false, canSave = false, closePlayer = false, dl } = {}) {
  const library = canSave ? [LIST_ITEM, ...(saved ? [] : [saveItem()])] : [];

  /* `dl` es el estado de la descarga (dlState): en curso se ofrece pararla. */
  if (dl && dlWaiting(dl)) {
    library.push(mi("cancel", "X", "Cancelar descarga", { sub: dlText(dl), disabled: dl.id === "direct" }));
  } else if (downloaded) {
    library.push(mi("downloaded", "Check", "Descargada", { disabled: true }));
  } else if (canDownload(t)) {
    /* El formato llega de la misma preferencia que usa Ajustes y la descarga;
       la etiqueta visible sale de FORMATS, no de un literal new. */
    const format = FORMATS.find((f) => f.value === fmt);
    library.push(
      mi(
        "download",
        "DownloadSimple",
        "Descargar",
        format && { sub: `Baja el archivo ${format.label.toUpperCase()} para escucharlo sin conexión` }
      )
    );
  }
  library.push(SHARE_ITEM);

  const go = [];
  if (canOpenAlbumSheet(t)) go.push(mi("album", "VinylRecord", `Ir al álbum «${t.album}»`));
  if (t?.artist) go.push(mi("artist", "User", `Ir a ${t.artist}`));

  return menuGroups({
    library,
    go,
    file: [mi("ficha", "File", "Ver datos del archivo")],
    remove: saved && canSave ? [REMOVE_ITEM] : [],
    closePlayer,
  });
}
