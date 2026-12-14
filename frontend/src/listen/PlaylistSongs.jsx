import { useMemo } from "react";
import VirtualList from "./VirtualList.jsx";
import { selection } from "../app/selection.js";
import { moveGroup, playlists, visibleToKeyIndex } from "./playlists.js";
import { useDragSort } from "./useDragSort.js";

/* ---------------------------------------------------------------------------
   CANCIONES DE UNA LISTA

   Las canciones de la lista que siguen en la biblioteca, en el orden de la
   lista. Las claves que ya no estan en la biblioteca se conservan en los datos
   pero no se ven, asi que la posicion de una fila NO es su posicion en
   `playlist.keys`: al soltar se traduce cada extremo a la clave que ocupa y se
   mueve por clave (visibleToKeyIndex). Las filas son las de ctx.song con el
   asa, el numero y "quitar" (rows.jsx).
   ------------------------------------------------------------------------- */

export default function PlaylistSongs({ playlist, rows, active, ctx, from, table, onRemove, draggable = true }) {
  const move = (from, to) => {
    if (to < 0 || to >= rows.length) return false;
    const keys = rows.map((e) => e.key);
    /* Arrastrar una elegida se lleva a todas las elegidas, juntas. */
    const group = keys.filter(selection.has);
    if (group.length > 1 && selection.has(keys[from])) {
      const next = moveGroup(playlist.keys, keys, new Set(group), from, to);
      return Boolean(next) && playlists.replaceKeys(playlist.id, next);
    }
    const [a, b] = visibleToKeyIndex(playlist.keys, keys, from, to);
    return playlists.move(playlist.id, a, b);
  };
  const sort = useDragSort({
    first: 0, last: rows.length - 1,
    onMove: draggable ? move : () => false,
    watch: rows,
  });

  /* El menu ⋯ de una fila sabe de que lista se abrio: asi ofrece «Quitar de esta
     lista». Estable mientras la lista y el contexto no cambien (la fila es memo). */
  const onMenu = useMemo(
    () => (key, el, type = "menu", extra) => ctx.openMenu(key, el, type, { ...extra, playlistId: playlist.id }),
    [ctx, playlist.id]
  );

  return (
    <VirtualList
      active={active}
      count={rows.length}
      className={sort.dragging ? "is-sorting" : undefined}
      getKey={(i) => rows[i].key}
      dragged={sort.isDragged}
      renderRow={(i, enter) =>
        ctx.song(rows[i], rows, {
          enter,
          num: i + 1,
          from,
          table,
          onRemove,
          onMenu,
          drag: draggable ? sort.dragFor(rows[i].key, i) : undefined,
        })
      }
    />
  );
}
