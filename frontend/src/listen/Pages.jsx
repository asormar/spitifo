import { Fragment, memo, useEffect, useMemo, useRef, useState } from "react";
import { cx } from "../shared/ui.jsx";
import { usePc } from "../shared/viewport.js";
import "../shared/pinkPlay.css";
import { useHistory } from "./history.js";
import { Icon } from "./icons.jsx";
import VirtualList from "./VirtualList.jsx";
import { SelectButton, SortableHead } from "./PlaylistTools.jsx";
import { useSelectionScope } from "../app/selection.js";
import { cycleSort, sortRows } from "./libraryView.js";
import { openNewList } from "./newList.js";
import { AllSongs, Cards, DownloadChips } from "./cards.jsx";
import { artistId, emptyFilterNote, filterByDownload } from "./library.js";
import {
  SORTS,
  TOP_ALL,
  continueItems,
  plural,
  sortEntries,
  topItems,
} from "./home.js";
import { subscribeReveal, takeReveal } from "./revealRequest.js";

/* ---------------------------------------------------------------------------
   PAGINAS DE LA BIBLIOTECA

   Lo que se apila sobre una pestana (la pila de useNav): una pagina de "Ver
   todo" y Todas tus canciones (la ficha de un album, un artista o una lista es
   Detail.jsx). Todas llevan su "Volver". Las canciones van en una lista virtual
   (filas en el telefono, tabla en escritorio); artistas, albumes y listas, en una
   rejilla de tarjetas que se pinta de a poco.
   ------------------------------------------------------------------------- */

/* El foco entra en la pagina por su "Volver": con teclado se sigue desde ahi.
   En escritorio el de la pagina no se ve y el foco va al de la barra de arriba. */
export function useFocusBack(ref, on = true) {
  useEffect(() => {
    if (!on) return;
    const back = ref.current?.getClientRects().length ? ref.current : document.querySelector(".topbar .cbtn--soft");
    back?.focus({ preventScroll: true });
  }, [ref, on]);
}

export const Back = ({ bref, onClick, className = "hback", label = "Volver" }) => (
  <button ref={bref} type="button" className={className} aria-label={label} title={label} onClick={onClick}>
    <Icon name="CaretLeft" size="lg" />
  </button>
);

/* --- Ver todo ------------------------------------------------------------------------ */

const TITLES = {
  continue: "Seguir escuchando",
  recent: "Añadido hace poco",
  top: "Lo que más escuchas",
  artists: "Artistas",
  albums: "Álbumes",
  lists: "Tus listas",
  "r-songs": "Canciones",
  "r-artists": "Artistas",
  "r-albums": "Álbumes",
  "r-lists": "Listas",
};

export const AllPage = memo(function AllPage({ view, index, byKey, lists, listsReady, r, active, ctx }) {
  const { what } = view;
  const pc = usePc();
  const hist = useHistory();
  const backRef = useRef(null);
  const [download, setDownload] = useState("all");
  const [colSort, setColSort] = useState(null);
  useFocusBack(backRef);

  /* Lo que se lista, sin depender de `ctx`: ordenar miles de canciones no puede
     repetirse por eso. El historial solo cuenta en "top": las demas no se
     reordenan con cada escucha. */
  const items = useMemo(() => {
    switch (what) {
      case "continue":
        return continueItems(hist, byKey, TOP_ALL).map((i) => i.entry);
      case "recent":
        return sortEntries(index.entries, "recent");
      case "r-songs":
        return r.songs;
      case "top":
        return topItems(hist, byKey, TOP_ALL);
      case "artists":
        return index.artists;
      case "r-artists":
        return r.artists;
      case "albums":
        /* Desde la ficha de un artista: solo sus álbumes. */
        return view.artist ? index.albums.filter((g) => artistId(g.entries[0]) === view.artist) : index.albums;
      case "r-albums":
        return r.albums;
      case "lists":
        return lists;
      default:
        return r.lists;
    }
  }, [what, view.artist, index, byKey, lists, r, hist]);
  /* Artistas, albumes o listas: una tarjeta cada uno. */
  const kind = what.replace("r-", "").slice(0, -1);
  const cards = useMemo(() => items.map((item) => ({ kind, item })), [items, kind]);

  const owner = what === "albums" && view.artist ? index.artists.find((a) => a.id === view.artist)?.name : null;
  const title = owner ? `Álbumes de ${owner}` : TITLES[what];
  const isTop = what === "top";
  const isContinue = what === "continue";
  const isSongs = isTop || isContinue || what === "recent" || what === "r-songs";
  const shown = useMemo(
    () => sortRows(isSongs ? filterByDownload(items, download) : items, isSongs ? colSort : null),
    [isSongs, items, download, colSort]
  );
  /* La cola de "top" son las canciones sin su cuenta: una sola lista, no una
     por fila, para que SongRow siga siendo memo. */
  const topList = useMemo(() => (isTop ? shown.map((t) => t.entry) : null), [isTop, shown]);
  useSelectionScope(active && isSongs, topList ?? shown);
  /* Origen de la cola: la etiqueta de la lista o lo que se busco. */
  const from = isTop
    ? "library:Lo que más escuchas"
    : isContinue
      ? "library:Seguir escuchando"
      : what === "recent"
        ? "library:Añadido hace poco"
        : `search:${view.q ?? ""}`;
  const row = (i, enter) =>
    isTop
      ? ctx.song(shown[i].entry, topList, {
          enter,
          rank: i + 1,
          from,
          table: pc,
          sub: `${shown[i].entry.artist} · ${plural(shown[i].plays, "reproducción", "reproducciones")}`,
          /* Con `sub` no hay enlaces, y el de ctx.song es nuevo en cada
             llamada: repintaria la fila. */
          onEntity: undefined,
        })
      : ctx.song(shown[i], shown, { enter, from, table: pc && "lib" });

  const isLists = what === "lists";
  return (
    <div className="lpage lpage--lib">
      <div className="phead">
        <Back bref={backRef} onClick={ctx.back} label={ctx.backLabel?.()} />
        <h1 className="phead__h">{title}</h1>
        <span className="count">{isSongs ? shown.length : items.length}</span>
      </div>

      {isLists && (
        <div className="phead__act">
          <button type="button" className="lbtn lbtn--go" onClick={() => openNewList(null, ctx)}>
            <Icon name="Plus" size="sm" />
            Nueva lista
          </button>
        </div>
      )}

      {isSongs && <DownloadChips filter={download} onChange={setDownload} />}
      {isLists && !listsReady ? (
        <p className="lnote">Cargando listas…</p>
      ) : !items.length ? (
        <p className="lnote">{isLists ? "Todavía no tienes listas." : "No hay nada que mostrar."}</p>
      ) : !shown.length ? (
        <p className="lnote">{emptyFilterNote(download)}</p>
      ) : isSongs ? (
        <>
          {pc && <SortableHead kind={isTop ? "top" : "lib"} rows={topList ?? shown} sort={colSort}
            onSort={(key) => setColSort((cur) => cycleSort(cur, key))} sticky />}
          <VirtualList
            active={active}
            count={shown.length}
            getKey={(i) => (isTop ? shown[i].entry.key : shown[i].key)}
            renderRow={row}
          />
        </>
      ) : (
        <div className={cx("grid", kind === "artist" && "grid--6")}>
          <Cards cards={cards} byKey={byKey} ctx={ctx} />
        </div>
      )}
    </div>
  );
});

/* --- Todas tus canciones ----------------------------------------------------------------- */

/* "Ver en tu biblioteca" (requestReveal): la pagina centra la fila pedida en
   cuanto esta a la vista. Se espera un momento: si el pedido llego al cerrar
   "Ahora suena" (un atras del historial), el navegador restaura despues el
   scroll de la entrada y pisaria este. */
function useReveal(rows, active, listRef) {
  useEffect(() => {
    if (!active) return undefined;
    let timer = 0;
    const run = () => {
      const key = takeReveal();
      if (key == null) return;
      const i = rows.findIndex((e) => e.key === key);
      if (i < 0) return;
      clearTimeout(timer);
      timer = setTimeout(() => listRef.current?.scrollToIndex(i), 120);
    };
    run();
    const off = subscribeReveal(run);
    return () => {
      off();
      clearTimeout(timer);
    };
  }, [active, rows, listRef]);
}

/* Un solo orden para los chips y las cabeceras: cada chip es una columna ya
   ordenada, asi que los dos dicen siempre lo mismo. «Recientes» es el de
   partida, y al que vuelve el tercer clic de una columna. */
export const CHIP_SORT = {
  az: { key: "title", dir: 1 },
  recent: { key: "added", dir: -1 },
  artist: { key: "artist", dir: 1 },
};
export const chipOf = (sort) =>
  Object.keys(CHIP_SORT).find((id) => CHIP_SORT[id].key === sort.key && CHIP_SORT[id].dir === sort.dir);
export const nextSort = (sort, key) => {
  const next = cycleSort(sort, key);
  return next.key ? next : CHIP_SORT.recent;
};
export const sortLibrary = (entries, sort) => {
  const chip = chipOf(sort);
  return chip ? sortEntries(entries, chip) : sortRows(sortEntries(entries, "az"), sort);
};

export function LibraryPage({ view, index, storage, check, active, ctx }) {
  const pc = usePc();
  const backRef = useRef(null);
  const listRef = useRef(null);
  const [sort, setSort] = useState(CHIP_SORT[view.sort] ?? CHIP_SORT.recent);
  const [download, setDownload] = useState("all");
  useFocusBack(backRef);
  const rows = useMemo(() => sortLibrary(index.entries, sort), [index, sort]);
  const shown = useMemo(() => filterByDownload(rows, download), [rows, download]);
  const chip = chipOf(sort);
  useSelectionScope(active, shown);
  useReveal(shown, active, listRef);

  const play = () => ctx.playGroup(shown, false, "library:");
  const shuffle = () => ctx.playGroup(shown, true, "library:");

  return (
    <div className="lpage lpage--lib">
      {pc ? (
        <div className="ph1">
          <div>
            <h1 className="phead__h">Todas tus canciones</h1>
            <p className="dmeta">
              {plural(shown.length, "tema", "temas")} · En {storage}
              {check && ` · ${check}`}
            </p>
          </div>
          <div className="ph1__act">
            <SelectButton disabled={!shown.length} />
            <button
              type="button"
              className="cbtn cbtn--soft"
              aria-label="Reproducir en aleatorio"
              title="Reproducir en aleatorio"
              onClick={shuffle}
            >
              <Icon name="Shuffle" size="lg" />
            </button>
            <button type="button" className="pk pk--l" aria-label="Reproducir todo" title="Reproducir todo" onClick={play}>
              <Icon name="Play" weight="fill" size="xl" />
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="phead">
            <Back bref={backRef} onClick={ctx.back} label={ctx.backLabel?.()} />
            <h1 className="sr-only">Todas tus canciones</h1>
            <SelectButton disabled={!shown.length} />
          </div>
          <AllSongs n={shown.length} storage={storage} check={check} onPlay={play} onShuffle={shuffle} />
        </>
      )}
      <div className="chips chips--sort" role="group" aria-label="Ordenar por">
        <span className="lbl" aria-hidden="true">
          Ordenar
        </span>
        {SORTS.map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={cx("chip", chip === id && "is-on")}
            aria-pressed={chip === id}
            onClick={() => setSort(CHIP_SORT[id])}
          >
            {label}
          </button>
        ))}
      </div>
      <DownloadChips filter={download} onChange={setDownload} />
      {shown.length ? (
        /* Con clave: al pasar de PC al movil la cabecera de arriba se vuelve un
           fragmento y, sin ella, Preact le daria ESTE (el mismo tipo) y la lista
           se montaria de nuevo, ya con el alto nuevo: no podria quedarse en la
           fila de arriba (VirtualList.jsx). */
        <Fragment key="rows">
          {pc && <SortableHead kind="lib" rows={shown} sort={sort} onSort={(key) => setSort((cur) => nextSort(cur, key))} sticky />}
          <VirtualList
            key={`${sort.key}:${sort.dir}:${download}`}
            ref={listRef}
            active={active}
            count={shown.length}
            getKey={(i) => shown[i].key}
            renderRow={(i, enter) => ctx.song(shown[i], shown, { enter, from: "library:", table: pc && "lib" })}
          />
        </Fragment>
      ) : (
        <p className="lnote">{emptyFilterNote(download)}</p>
      )}
    </div>
  );
}
