import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import DetailHero from "./DetailHero.jsx";
import { loadAlbumChunk } from "../download/albumChunk.js";
import { loadArtistChunk } from "../download/artistChunk.js";
import { resolveArtistLink } from "../download/artistLink.js";
import { requestSearch } from "../download/searchRequest.js";
import { Icon } from "./icons.jsx";
import { share } from "../shared/share.js";
import { usePc } from "../shared/viewport.js";
import "../shared/pinkPlay.css";
import { useNav } from "../app/useNav.js";
import { selection, useSelecting, useSelectionScope } from "../app/selection.js";
import { pageOf, popThroughPage } from "../app/navigation.js";
import { keyUrl } from "../shared/api.js";
import { crossGo } from "../app/crossMode.js";
import { artistView, fetchArtistGenres, relatedArtists } from "./entityLinks.js";
import { albumSource, artistSource, sameSource } from "./library.js";
import { useReco } from "../discover/reco.js";
import { AlbumCard, Cover, ListCard, Mosaic, SectionHead, Shelf, coverOf, distinctCovers } from "./cards.jsx";
import { detailMeta, detailOf } from "./detail.js";
import { ArtistAvatar, DetailBar, MetaLine, PlayActions, useHeaderTint } from "./DetailActions.jsx";
import { engine } from "../player/engine.js";
import { useEngine } from "../player/useEngine.js";
import { loadAlbumTracklist, mergeAlbumTracks, mostCommonAlbumId, songsOfRows } from "./albumTracks.js";
import { mosaicTones, songs } from "./home.js";
import { skeleton } from "./LibraryGate.jsx";
import { albumDeleteCopy } from "./deletion.js";
import { AlbumMenu, DeleteAlbumSheet, ListMenu } from "./Overlays.jsx";
import { deferredDelete } from "./deleteSong.js";
import { Back, useFocusBack } from "./Pages.jsx";
import { NameField } from "./PlaylistPicker.jsx";
import { ArtistMenu } from "./Overlays.jsx";
import { CoverSheet, DescriptionField, DuplicateSheet, FolderSheet, ImportSheet, PlaylistToolbar, SortableHead, ToolsToggle, coverCandidates } from "./PlaylistTools.jsx";
import { cycleSort, filterRows, foldersOf, libraryOrder, mosaicSources, sortRows, withOrder } from "./libraryView.js";
import { duplicatesIn } from "./playlists.js";
import PlaylistSongs from "./PlaylistSongs.jsx";
import ListAdd from "./ListAdd.jsx";
import { closeAdding, wantsAdding } from "./newList.js";
import MissingRow from "./MissingRow.jsx";
import VirtualList from "./VirtualList.jsx";
import { playlists, usePlaylists } from "./playlists.js";
import { downloadPlaylist } from "./playlistExport.js";
import { queueStore } from "../download/queueStore.js";
import { nudge } from "../shared/nudge.js";
import { trackSpec } from "../download/albumText.js";
import { resultOf } from "../player/savedTrack.js";
import { formatForQuality, readDownloadQuality } from "../settings/downloadPrefs.js";
import "../shared/sheet.css";
import "./libraryTools.css";
/* La ficha de Escuchar ya es un chunk perezoso: el top y sus filas se piden
   aparte al pintar, sin meter nada en el chunk de arranque. */
import ArtistPopulares from "../download/ArtistPopulares.jsx";

/* ---------------------------------------------------------------------------
   FICHA DE UN ALBUM, UN ARTISTA O UNA LISTA

   Telefono: barra con "Volver" (y los puntos de la lista), portada, titulo,
   acciones y las canciones en una tarjeta. Escritorio: una columna pegajosa con
   lo mismo a la izquierda y la tabla a la derecha; "Volver" lo pone la barra de
   arriba. El artista lleva portada grande (telefono) o un banner (escritorio),
   y sus albumes ENCIMA de las canciones: con cientos de filas virtuales unas
   canciones por encima dejarian los albumes fuera de alcance.

   Lo que hay que saber de cada pagina sale de detail.js (puro). Aqui viven el
   renombrar, el menu de la lista (que es la entrada `lmenu` de la pila), borrar
   y quitar, los dos con "Deshacer".
   ------------------------------------------------------------------------- */

/* Una pagina que no puede pintarse: esperando a las listas, sin ellas o ya sin
   su contenido. */
function Gone({ d, backRef, ctx, nav, pc }) {
  const { state, kind } = d;
  const code = usePlaylists((s) => s.errorCode);
  return (
    <div className="lpage dpage">
      {!pc && (
        <div className="dbar">
          <Back bref={backRef} onClick={ctx.back} label={ctx.backLabel?.()} className="hback cbtn--soft" />
        </div>
      )}
      {state === "loading" ? (
        <div className="lpanel" aria-busy="true">
          <p className="sr-only">Cargando la lista…</p>
          {skeleton(6)}
        </div>
      ) : (
        <p className="lnote" role={state === "error" ? "alert" : undefined}>
          {state === "error" ? (
            code === "reconnect_required" ? (
              <>
                Tu sesión de Google Drive ha caducado.
                <br />
                <button type="button" className="vf" onClick={() => nav.openSettings("storage")}>
                  Volver a conectar
                </button>
              </>
            ) : (
              <>
                No se pudieron cargar las listas.
                <br />
                <button type="button" className="vf" onClick={() => playlists.load(true)}>
                  Reintentar
                </button>
              </>
            )
          ) : kind === "list" ? (
            <>
              Esta lista ya no existe.
              <br />
              <button type="button" className="vf" onClick={ctx.back}>
                Volver
              </button>
            </>
          ) : (
            <>
              Ya no está en tu biblioteca.
              <br />
              <button type="button" className="vf" onClick={() => nav.goTab("search")}>
                Búscala de nuevo
              </button>
            </>
          )}
        </p>
      )}
    </div>
  );
}
/* "Descargar lista": todas las pistas (yt-dlp e Internet Archive) entran en
   un solo grupo de la cola, asi el aviso cuenta la tanda completa. */
export function ListDownload({ rows, pl, ctx, disabled }) {
  const [phase, setPhase] = useState("");
  const btn = useRef(null);
  const run = async () => {
    if (phase === "busy") return;
    setPhase("busy");
    btn.current?.classList.remove("nudge");
    const fmt = formatForQuality(readDownloadQuality());
    const items = [];
    for (const r of rows) {
      const s = r.song;
      if (!s || s.file_key) continue;
      const q = `${s.title || ""} ${s.artist || ""}`.trim();
      items.push(trackSpec(resultOf(s), q, fmt));
    }
    if (!items.length) {
      setPhase("");
      ctx.show("Todas las canciones de esta lista ya están descargadas");
      return;
    }
    try {
      await queueStore.enqueue({
        items,
        group: { id: `playlist:${pl.id}`, title: pl.name, artwork_url: null },
      });
      setPhase("");
    } catch {
      nudge(btn.current);
      setPhase("fail");
    }
  };
  return (
    <span className="dacts__dl">
      <button ref={btn} type="button" className="cbtn" aria-label="Descargar lista" title="Descargar lista"
        disabled={disabled || phase === "busy"} onClick={run}>
        {phase === "busy"
          ? <Icon name="CircleNotch" size="lg" weight="bold" className="spin" />
          : <Icon name="DownloadSimple" size="lg" />}
      </button>
      {phase === "fail" && <p className="lhelp" role="alert">No se pudo descargar la lista. Vuelve a intentarlo.</p>}
    </span>
  );
}

/* Las vistas cuyo `act` ya se abrio. */
const acted = new WeakSet();

export default memo(function DetailPage({ view, index, byKey, savedById, lists, listsReady, storage, active, ctx }) {
  const nav = useNav();
  const pc = usePc();
  const listsError = usePlaylists((s) => s.error);
  const backRef = useRef(null);
  const moreRef = useRef(null);
  const [naming, setNaming] = useState(false);
  /* Herramientas de la ficha: la barra se pega al bajar, la tabla ordena,
     la lista se busca y se filtra. Lo elegido vive en app/selection.js. */
  const [scrolled, setScrolled] = useState(false);
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState([]);
  /* El orden de las columnas se recuerda por coleccion: al salir y volver sigue. */
  const [orders, setOrders] = libraryOrder.use();
  const sort = orders[view.id] ?? null;
  const setSort = (next) => setOrders(withOrder(orders, view.id, next));
  const [sheet, setSheet] = useState(null);
  const [dup, setDup] = useState(null);
  const [descEdit, setDescEdit] = useState(false);
  /* El buscador para llenar la lista, abierto (la lista a la que pertenece):
     «Nueva lista» lo pide en su vista (hasta que se cierre con «Listo»);
     «Añadir canciones» lo abre a mano en una lista que ya tiene. */
  const [addingId, setAddingId] = useState(() => (wantsAdding(view) ? view.id : null));
  useEffect(() => {
    if (wantsAdding(view)) setAddingId(view.id);
  }, [view]);
  /* Telefono (F6): el panel de buscar, filtrar y ordenar, abierto en esta lista. */
  const [toolsId, setToolsId] = useState(null);
  const listSelecting = useSelecting();

  useEffect(() => {
    setQuery("");
    setFilters([]);
    setSheet(null);
    setDup(null);
    setDescEdit(false);
    setScrolled(false);
  }, [view.id]);

  /* Lo que abre cada opcion del menu. Desde el riel la vista llega con ella
     (`act`), una sola vez: volver a la pagina no la repite. */
  const runAct = (kind) => {
    if (kind === "rename") setNaming(true);
    else if (kind === "description") setDescEdit(true);
    else setSheet(kind);
  };
  useEffect(() => {
    if (!view.act || acted.has(view)) return;
    acted.add(view);
    runAct(view.act);
  }, [view]);

  /* «Nueva lista» abre la pagina sin esperar al servidor: si este no la crea, se
     vuelve adonde se estaba (el aviso lo pone el almacen). */
  useEffect(() => {
    if (!view.adding) return undefined;
    let live = true;
    playlists.settled(view.id).then((ok) => {
      const stack = nav.getStack();
      const at = stack.indexOf(view);
      if (ok || !live || at < 0) return;
      nav.pop(stack.length - at);
      if (view.back && view.back !== "library") nav.goTab(view.back);
    });
    return () => {
      live = false;
    };
  }, [view]);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 160);
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  /* Con el buscador pedido («Nueva lista») el foco es del campo, no de «Volver». */
  useFocusBack(backRef, addingId !== view.id);

  /* Un album o un artista no dependen de las listas: no se recalcula con cada
     cambio de ellas. */
  const forList = view.type === "list";
  const ls = forList ? lists : null;
  const ready = forList && listsReady;
  const failed = forList && listsError;
  const d = useMemo(
    () => detailOf(view, { index, byKey, savedById, lists: ls, listsReady: ready, listsError: failed }),
    [view, index, byKey, savedById, ls, ready, failed]
  );

  /* Solo una ficha de album con id de iTunes pide la lista real. El pedido se
     guarda en albumTracks (una vez por album y sesion) y se comparte: al
     desmontar no se aborta, solo se ignora la respuesta. */
  const tracklistId = d.state === "ok" && d.kind === "album" ? mostCommonAlbumId(d.rows) : null;
  /* undefined = el pedido sigue en marcha; null = ya llego y no trajo nada. */
  const [tracklist, setTracklist] = useState();
  useEffect(() => {
    setTracklist(undefined);
    if (!tracklistId) return undefined;
    let live = true;
    loadAlbumTracklist(tracklistId).then((data) => {
      if (live) setTracklist(data);
    });
    return () => {
      live = false;
    };
  }, [tracklistId]);
  const merged = useMemo(
    () => (d.state === "ok" && d.kind === "album" ? mergeAlbumTracks(d.rows, tracklist?.tracks) : null),
    [d, tracklist]
  );

  /* El boton de una fila que falta abre la misma ficha que Buscar. El album
     sale de la respuesta de /api/album, con la forma que AlbumSheet espera. */
  const openAlbumSheet = useCallback(
    (anchor) => {
      const a = tracklist?.album;
      const id = String(a?.id ?? tracklistId ?? "");
      if (!a || !id) return;
      loadAlbumChunk();
      nav.open({
        type: "albumsheet",
        id,
        anchor,
        from: "listen",
        album: {
          id,
          title: a.title || (d.state === "ok" ? d.name : ""),
          artist: a.artist,
          year: a.year,
          track_count: a.track_count,
          artwork_url: a.artwork_url,
        },
      });
    },
    [nav.open, tracklist, tracklistId, d]
  );

  /* «Ver en el catálogo» puede tardar (busca el nombre en iTunes). Mientras
     tanto el boton queda ocupado, y si cambias de ficha o de pestana la
     respuesta vieja se ignora: nunca te arrastra a Buscar sin pedirlo. */
  const [linking, setLinking] = useState(false);
  const linkSeq = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const linkKey = d.state === "ok" ? d.name : "";
  useEffect(
    () => () => {
      linkSeq.current += 1;
      setLinking(false);
    },
    [linkKey]
  );

  /* El id de iTunes para Populares se resuelve con la MISMA funcion de «Ver en
     el catálogo»: id guardado en las canciones o busqueda por nombre. Sin id no hay
     seccion; el resultado se ignora si mientras tanto cambiamos de ficha. La
     promesa se guarda en un ref para que ese boton la reuse en vez de pedir lo
     mismo otra vez: una sola llamada a /api/artists/search por artista y
     visita, aunque se pulse el boton antes de que esta termine. */
  const linkPromiseRef = useRef(null);
  const [artistLinkId, setArtistLinkId] = useState(null);
  /* Artistas similares: se usan los datos que Descubrir ya dejo en el
     dispositivo. La vista es estable (el selector devuelve la foto entera). */
  const recoArtists = useReco((s) => s.artists);
  /* linkKey y no `name`: `name` se declara mas abajo (tras el return de
     Gone), y leerlo aqui, en las dependencias, rompe la ficha entera. */
  const isArtist = d.state === "ok" && d.kind === "artist";
  /* Sin recomendaciones no hay con que comparar: ni se piden los generos. */
  const askGenres = isArtist && recoArtists.length > 0;
  const [ownGenres, setOwnGenres] = useState({ name: "", list: [] });
  useEffect(() => {
    if (!askGenres) return undefined;
    let vivo = true;
    fetchArtistGenres(linkKey).then((list) => {
      if (vivo) setOwnGenres({ name: linkKey, list });
    });
    return () => {
      vivo = false;
    };
  }, [askGenres, linkKey]);
  const similar = useMemo(
    () => (ownGenres.name === linkKey ? relatedArtists(linkKey, ownGenres.list, recoArtists) : []),
    [ownGenres, linkKey, recoArtists]
  );
  useEffect(() => {
    if (d.state !== "ok" || d.kind !== "artist") {
      linkPromiseRef.current = null;
      setArtistLinkId(null);
      return undefined;
    }
    let vivo = true;
    const promise = resolveArtistLink(d.name, d.rows);
    linkPromiseRef.current = promise;
    promise.then((vista) => {
      if (vivo) setArtistLinkId(vista?.id ?? null);
    });
    return () => {
      vivo = false;
    };
  }, [d.state, d.kind, d.name]);

  const found = d.state === "ok";
  /* «Pausar» mientras suena lo de esta ficha: su origen en la cola. */
  const source = !found ? null
    : d.kind === "list" ? `list:${d.name}`
    : d.kind === "album" ? albumSource(d.artist, d.name)
    : artistSource(d.name);
  const onAir = useEngine((s) => found && s.playing && sameSource(s.source, source));
  /* El color sale de la portada que se ve; en una lista sin portada propia, de
     la primera del mosaico. */
  const tint = useHeaderTint(
    d.tone,
    !found ? null
      : d.kind !== "list" ? coverOf(d.rows)
      : d.pl.is_folder ? null
      : d.pl.cover_key ? keyUrl(d.pl.cover_key)
      : mosaicSources(d.pl.keys, byKey, savedById, keyUrl)[0],
    found && d.kind !== "list" ? view.id : null
  );

  if (d.state !== "ok") return <Gone d={d} backRef={backRef} ctx={ctx} nav={nav} pc={pc} />;

  const { kind, name, rows, pl, tone } = d;
  const album = kind === "album";
  const artist = kind === "artist";
  const isList = kind === "list";
  const folder = isList && pl.is_folder;
  const inFolder = isList && lists.find((p) => p.id === pl.folder_id);
  const albumRows = merged?.rows ?? null;
  const noSongs = !rows.length;
  const empty = album ? !albumRows?.length : !rows.length;
  /* R46: mientras llega la lista del disco se reservan las filas que faltan
     (como mucho 8; sin saber cuantas, 3). El anuncio es solo para lectores. */
  const loadingTracks = Boolean(tracklistId) && tracklist === undefined;
  const pendingRows = Math.min(8, Math.max(0, (view.track_count || rows.length + 3) - rows.length));
  /* Con la lista conocida, la linea de la ficha dice cuantas pistas del disco
     estan en la biblioteca, sin perder los minutos ni el veredicto. */
  const { who, much, liner: shownLiner } = detailMeta(d, storage, merged);

  /* Origen de la cola: "Sonando desde" el album, el artista o la lista. */
  const from = source;
  const play = () => (onAir ? engine.toggle() : ctx.playGroup(shownSongs.length ? shownSongs : rows, false, from));
  const shuffle = () => ctx.playGroup(shownSongs.length ? shownSongs : rows, true, from);

  /* Buscar, filtrar y ordenar dentro de la pagina. El orden personalizado no
     ordena: deja las filas como las puso el usuario con el arrastre. */
  const shownRows = useMemo(() => {
    const base = album ? (albumRows || rows) : rows;
    const filtered = isList ? filterRows(base, { query, filters }) : base;
    return sortRows(filtered, sort);
  }, [album, albumRows, rows, isList, query, filters, sort]);
  /* La cola son canciones: un album pinta filas envueltas. Estable, porque
     SongRow es memo. */
  const shownSongs = useMemo(() => (album ? songsOfRows(shownRows) : shownRows), [album, shownRows]);
  const onSortColumn = (key) => setSort(cycleSort(sort, key));
  const onSortMenu = (key) => setSort(key === "custom"
    ? null
    : { key, dir: 1 });

  /* Quitar las elegidas (la barra y Supr): una sola escritura con el keys final.
     Deshacer solo devuelve las quitadas (con su sitio), sin pisar lo que se
     haya añadido o reordenado entre medias. */
  const removePicked = () => {
    const picked = selection.get().map((e) => e.key);
    const stopped = pl.keys
      .map((key, at) => ({ key, at }))
      .filter(({ key }) => picked.includes(key));
    const n = playlists.removeKeys(pl.id, picked);
    selection.clear();
    if (n) ctx.show(`${n} ${n === 1 ? "canción quitada" : "canciones quitadas"} de «${pl.name}»`, {
      label: "Deshacer", run: () => playlists.restoreKeys(pl.id, stopped),
    });
  };
  useSelectionScope(active, shownSongs, isList ? removePicked : undefined);

  /* Un aviso ANTES de escribir cuando algo ya estaba en la lista de destino. */
  const writeWithDuplicates = (target, keys, apply, message) => {
    const dups = duplicatesIn(target, keys);
    if (!dups.length) {
      apply(keys.filter((k) => !duplicatesIn(target, [k]).length));
      ctx.show(message);
      return;
    }
    setDup({
      duplicates: keys.filter((k) => dups.includes(k))
        .map((k) => shownRows.find((e) => e.key === k) || { key: k, title: k }),
      name: target?.name,
      onSkip: () => {
        apply(keys.filter((k) => !dups.includes(k)));
        setDup(null);
        ctx.show(message);
      },
      });
    };

  /* El menu de la lista es lo de arriba de la pila: atras lo cierra. Borrar es
     inmediato y se puede deshacer unos segundos (la lista vuelve con el mismo
     id, nombre y canciones); cierra el menu y la pagina de una vez. */
  const top = isList && nav.stack.at(-1);
  const deleteList = () => {
    playlists.drop(pl.id, ctx.show);
    nav.forget({ type: "list", id: pl.id });
    /* El menu y la pagina, y lo que haya entre medias (un Ajustes abierto). */
    const page = pageOf(nav.stack);
    nav.pop(popThroughPage(nav.stack, page?.type === "list" && page.id === pl.id ? page : null));
  };

  /* Quitar una cancion se deshace: vuelve a su sitio de antes en la lista. */
  const removeSong = (entry) => {
    if (selection.has(entry.key)) selection.toggle(entry);
    playlists.dropKey(pl.id, entry.key, ctx.show);
  };

  /* En escritorio "Volver" no se ve: el foco vuelve a los puntos. */
  const endNaming = () => {
    setNaming(false);
    requestAnimationFrame(() => moreRef.current?.focus({ preventScroll: true }));
  };

  /* Compartir vive en la cabecera: un álbum y un artista mandan un enlace de
     búsqueda, una lista manda su tracklist porque no tiene equivalente público.
     El aviso de PC sale por el mismo toast que el resto de la app. */
  const doShare = () => {
    if (isList) {
      share({ kind: "list", title: pl.name, songs: rows.map((r) => ({ title: r.title, artist: r.artist })) }, ctx.show);
    } else if (album) {
      share({ kind: "album", title: name, artist: rows[0]?.artist }, ctx.show);
    } else {
      share({ kind: "artist", title: name, artist: null }, ctx.show);
    }
  };

  /* Cada ficha abre su menu ⋯; renombrando una lista no sale. */
  const openMore = (anchor) =>
    ctx.openMenu(isList ? pl.id : view.id, anchor, isList ? "lmenu" : album ? "almenu" : "artmenu");
  const bar = (
    <DetailBar
      className={scrolled ? "dbar is-scrolled" : "dbar"}
      back={!pc && <Back bref={backRef} onClick={ctx.back} label={ctx.backLabel?.()} className="hback cbtn" />}
      title={name}
      play={artist && scrolled && !pc && (
        <button type="button" className="pk dbar__play" disabled={noSongs}
          aria-label={`${onAir ? "Pausar" : "Reproducir"} ${name}`} onClick={play}>
          <Icon name={onAir ? "Pause" : "Play"} size="md" weight="fill" />
        </button>
      )}
      slot={isList && !folder && <ListDownload rows={rows} pl={pl} ctx={ctx} disabled={noSongs} />}
      name={name}
      onShare={folder ? null : doShare}
      onMore={naming ? null : openMore}
      moreRef={moreRef}
    />
  );
  const acts = !folder && <PlayActions playing={onAir} onPlay={play} onShuffle={shuffle} disabled={noSongs} />;
  /* El album nombra a su artista (con su foto, si la hay) y el ano del disco. */
  const meta = (
    <MetaLine
      avatar={album && <ArtistAvatar name={d.artist} artists={index.artists} />}
      who={album ? (
        <button type="button" aria-label={`Abrir artista ${d.artist}`}
          onClick={() => ctx.open({ type: "artist", id: d.artistId })}>
          {d.artist}
        </button>
      ) : who}
      parts={[tracklist?.album?.year, much]}
    />
  );

  const kindOf = isList ? "lst" : album ? "alb" : "trk";
  const tableKind = pc ? kindOf : undefined;
  const searchSongs = () => nav.goTab("search");
  /* Una lista vacia es solo el buscador (nada que filtrar ni ordenar); con
     canciones, el buscador se abre con «Añadir canciones». */
  const adding = addingId === view.id;
  const addOpen = (
    <button type="button" className="lbtn ladd__open" onClick={() => setAddingId(view.id)}>
      <Icon name="Plus" size="sm" />
      Añadir canciones
    </button>
  );
  /* En PC las herramientas estan siempre; en el telefono, tras «Buscar y
     ordenar», y abiertas mientras se selecciona (ahi esta «Listo»). */
  const toolsShown = pc || toolsId === view.id || listSelecting;
  const toolsCount = (query ? 1 : 0) + filters.length + (sort?.key ? 1 : 0);
  const toolsDom = `ltools-${view.id}`;
  /* Un solo sitio para el buscador: al entrar la primera cancion la lista deja
     de estar vacia y el buscador sigue montado (con su texto y sus resultados). */
  const tracks = isList && (
    <>
      {empty || adding ? (
        <ListAdd pl={pl} index={index} byKey={byKey} savedById={savedById} show={ctx.show}
          onAdded={() => setAddingId(view.id)} onClose={empty ? undefined : () => { closeAdding(view); setAddingId(null); }} />
      ) : !pc && (
        <div className="lacts">
          {addOpen}
          <ToolsToggle open={toolsShown} count={toolsCount} controls={toolsDom} locked={listSelecting}
            onToggle={() => setToolsId(toolsId === view.id ? null : view.id)} />
        </div>
      )}
      {!empty && toolsShown && (
        <PlaylistToolbar
          id={toolsDom}
          lead={pc && !adding && addOpen}
          query={query} onQuery={setQuery}
          filters={filters} onFilter={setFilters}
          sort={sort} onSort={onSortMenu}
        />
      )}
    </>
  );
  const body = empty ? (
    isList ? (
      d.gone && <p className="lnote">Ninguna canción de esta lista sigue en tu biblioteca.</p>
    ) : (
      <div className="lnote">
        <p>No hay canciones.</p>
        {/* U11: el texto explica y ademas ofrece una salida real. */}
        <button type="button" className="btn btn--acc" onClick={searchSongs}>
          <Icon name="MagnifyingGlass" size="md" />
          Buscar canciones
        </button>
      </div>
    )
  ) : !shownRows.length ? (
    <p className="lnote">Ninguna canción coincide con la búsqueda o los filtros.</p>
  ) : (
    <>
      {pc && (
        <SortableHead kind={kindOf} rows={shownSongs} sort={sort} onSort={onSortColumn} sticky />
      )}
      <div className={album ? "tcard tcard--album" : "tcard"} aria-busy={loadingTracks || undefined}>
        {tracklistId && (
          <p className="sr-only" aria-live="polite">
            {loadingTracks ? "Cargando canciones…" : ""}
          </p>
        )}
        {isList ? (
          <PlaylistSongs
            playlist={pl}
            rows={shownRows}
            active={active}
            ctx={ctx}
            from={from}
            table={tableKind}
            onRemove={removeSong}
            draggable={!sort?.key}
          />
        ) : album ? (
          <VirtualList
            active={active}
            count={shownRows.length}
            getKey={(i) => shownRows[i].key}
            renderRow={(i, enter) => {
              const row = shownRows[i];
              if (row.type === "missing") {
                return (
                  <MissingRow
                    num={i + 1}
                    title={row.title}
                    table={tableKind}
                    onOpen={openAlbumSheet}
                    prefetch={loadAlbumChunk}
                  />
                );
              }
              return ctx.song(row.entry, shownSongs, {
                enter,
                num: i + 1,
                from,
                table: tableKind,
                sub: "",
              });
            }}
          />
        ) : (
          <VirtualList
            active={active}
            count={shownRows.length}
            getKey={(i) => shownRows[i].key}
            renderRow={(i, enter) =>
              ctx.song(shownRows[i], shownRows, {
                enter,
                num: i + 1,
                from,
                table: tableKind,
                sub: artist ? shownRows[i].album || "" : "",
              })
            }
          />
        )}
        {loadingTracks && skeleton(pendingRows)}
      </div>
    </>
  );

  const menu = top?.type === "lmenu" && top.key === pl.id && (
    <ListMenu
      name={pl.name}
      folder={folder}
      anchor={top.anchor}
      onClose={nav.back}
      onPick={(kindPicked) => {
        if (kindPicked === "delete") return deleteList();
        nav.back();
        if (kindPicked === "export") downloadPlaylist(pl.id, ctx.show);
        else runAct(kindPicked);
      }}
    />
  );

  /* Borrar un album es como borrar una lista, pero con confirmacion: el menu
     y la hoja son entradas de la pila, asi que atras y Escape los cierran. */
  const stackTop = nav.stack.at(-1);
  const albumMenu = album && stackTop?.type === "almenu" && stackTop.key === view.id && (
    <AlbumMenu
      name={name}
      anchor={stackTop.anchor}
      onClose={nav.back}
      onPick={(kindPicked) => {
        if (kindPicked === "queue") {
          nav.back();
          ctx.enqueueGroup(d.rows);
        } else if (kindPicked === "list") {
          /* La hoja de listas sustituye al menu, como en el menu de una cancion. */
          ctx.openMenu(view.id, stackTop.anchor, "picker", { keys: d.rows.map((r) => r.key), title: name });
        } else {
          nav.replace({ type: "aldel", key: view.id, anchor: stackTop.anchor });
        }
      }}
      onPhoto={() =>
        ctx.replaceArt(view.id, "album", name, stackTop.anchor, `${d.artist} ${name}`)
      }
    />
  );

  const artistMenu = artist && stackTop?.type === "artmenu" && stackTop.key === view.id && (
    <ArtistMenu
      name={name}
      anchor={stackTop.anchor}
      onClose={nav.back}
      onPhoto={() => ctx.replaceArt(view.id, "artist", name, stackTop.anchor, name)}
    />
  );

  /* Las filas del album son las que agrupa esta pagina. El tamano solo se dice
     si todas las filas lo traen: nunca inventamos un MB. */
  const albumKeys = album ? d.rows.filter((r) => r.downloaded).map((r) => r.key) : [];
  const albumSids = album ? d.rows.filter((r) => r.sid).map((r) => r.sid) : [];
  const albumCount = album ? d.rows.length : 0;
  const albumSize = album && albumKeys.length && d.rows.every((r) => Number.isFinite(r.sizeMb))
    ? d.rows.reduce((sum, r) => sum + r.sizeMb, 0)
    : null;
  const alDel = album && stackTop?.type === "aldel" && stackTop.key === view.id;
  const deleteSheet = alDel && (
    <DeleteAlbumSheet
      copy={albumDeleteCopy({ name, storage, count: albumCount, sizeMb: albumSize })}
      anchor={stackTop.anchor}
      onClose={nav.back}
      onConfirm={() => {
        nav.pop(2);  // cierra la hoja y vuelve de la pagina del album
        deferredDelete({
          files: albumKeys,
          sids: albumSids,
          name,
          notice: `Se quitó «${name}» · ${albumCount} canciones`,
          show: ctx.show,
          hideKeys: ctx.hideKeys,
          restoreFiles: ctx.restoreFiles,
          refreshLibrary: ctx.refreshLibrary,
        });
      }}
    />
  );

  /* «Ver en el catálogo»: con el id guardado se abre la pagina de iTunes; si no,
     se resuelve por nombre y, sin coincidencia exacta, se cae a una busqueda
     normal en Buscar. El chunk del artista se adelanta al enfocar. */
  const moreArtist = async () => {
    const seq = ++linkSeq.current;
    loadArtistChunk();
    setLinking(true);
    const view = await (linkPromiseRef.current || resolveArtistLink(name, rows));
    if (seq !== linkSeq.current) return;
    setLinking(false);
    if (!activeRef.current) return;
    /* El contenido local se abre aqui; el catalogo salta a Buscar dejando
       la migaja con el album del que se salio. */
    const origin = { tab: nav.tab, label: name };
    if (view) crossGo(nav, view, origin);
    else {
      requestSearch(name);
      nav.goTab("search", { root: true });
    }
  };

  /* Hojas de la ficha de lista: importar, elegir portada, destino del bloque
     y carpeta. Todas cierran con Escape/atras como el resto de la app. */
  const doImport = (keys, info) => {
    setSheet(null);
    if (!keys.length) {
      ctx.show(`${info.skipped} ${info.skipped === 1 ? "canción no encontrada" : "canciones no encontradas"}. No se añadió nada.`);
      return;
    }
    writeWithDuplicates(pl, keys, (final) => playlists.addKeys(pl.id, final),
      `Importadas ${keys.length} ${keys.length === 1 ? "canción" : "canciones"}`);
  };
  const moveToFolder = (folder) => {
    setSheet(null);
    if (folder.id === (pl.folder_id || "")) return;
    playlists.moveToFolder(pl.id, folder.id);
    ctx.show(folder.id ? `«${pl.name}» movida a «${folder.name}»` : `«${pl.name}» ya no está en una carpeta`);
  };

  if (artist) {
    return (
      <div className="lpage dpage dpage--artist dtint" style={tint}>
        {bar}
        <div className="dgrid">
          <DetailHero
            round
            tone={tone}
            art={<Cover tone={tone} label={name} src={coverOf(rows)} target={view.id} round />}
            title={<h1 title={name}>{name}</h1>}
            meta={meta}
            acts={acts}
          />
          <div className="dmain">
            <button
              type="button"
              className="btn btn--ghost amore"
              onPointerEnter={loadArtistChunk}
              onFocus={loadArtistChunk}
              onClick={moreArtist}
              disabled={linking}
              aria-busy={linking || undefined}
            >
              Ver en el catálogo
            </button>
            {d.albums.length > 0 && (
              <section className="sec dalb" aria-labelledby="h-dalb">
                <SectionHead id="h-dalb" title="Álbumes"
                  onAll={() => ctx.open({ type: "all", what: "albums", artist: view.id })}
                  label="Ver todos los álbumes" />
                <Shelf grid={pc}>
                  {d.albums.map((g) => (
                    <AlbumCard key={g.id} g={g} ctx={ctx} sub={songs(g.entries.length)} />
                  ))}
                </Shelf>
              </section>
            )}
            {/* Encima de las canciones guardadas, como en Spotify. El boton rosa
                sigue reproduciendo `rows`: lo tuyo, no el top de iTunes. */}
            <ArtistPopulares name={name} artistId={artistLinkId} />
            {similar.length > 0 && (
              <section className="sec" aria-labelledby="h-similares">
                <SectionHead id="h-similares" title="Artistas similares" />
                <div className="chips">
                  {similar.map((a) => (
                    <button
                      key={a.name}
                      type="button"
                      className="chip chip--why"
                      onClick={() => {
                        const view = artistView(a.name, index.entries);
                        if (view) crossGo(nav, view, { tab: nav.tab, label: name });
                        else {
                          requestSearch(a.name);
                          nav.goTab("search", { root: true });
                        }
                      }}
                    >
                      {a.name}
                      <small>{a.genre}</small>
                    </button>
                  ))}
                </div>
              </section>
            )}
            {tracks}
            {body}
            {artistMenu}
          </div>
        </div>
      </div>
    );
  }

  const coverSources = isList ? mosaicSources(pl.keys, byKey, savedById, keyUrl) : [];
  /* X37: una sola portada a tamaño completo hasta tener cuatro distintas;
     sin ninguna, el mosaico de tonos de siempre. */
  const covers = distinctCovers(coverSources);
  const art = isList ? (
    folder ? (
      <span className="dcv dcv--folder" aria-hidden="true"><Icon name="Folder" weight="fill" size="xl" /></span>
    ) : pl.cover_key ? (
      <span className="dcv dcv--cover"><img src={keyUrl(pl.cover_key)} alt="" /></span>
    ) : covers.length >= 4 ? (
      <Mosaic tones={mosaicTones(pl.keys, byKey)} srcs={covers} className="dcv" />
    ) : covers[0] ? (
      <span className="dcv dcv--cover"><img src={covers[0]} alt="" /></span>
    ) : (
      <Mosaic tones={mosaicTones(pl.keys, byKey)} srcs={coverSources} className="dcv" />
    )
  ) : (
    <Cover tone={tone} label={name} src={coverOf(rows)} target={view.id} />
  );
  const title = naming && isList ? (
    <NameField
      value={pl.name}
      label={`Nuevo nombre de la ${folder ? "carpeta" : "lista"}`}
      placeholder={`Nombre de la ${folder ? "carpeta" : "lista"}`}
      submit="Guardar"
      onSubmit={(next) => {
        playlists.rename(pl.id, next);
        endNaming();
      }}
      onCancel={endNaming}
    />
  ) : (
    <h1 title={name}>{name}</h1>
  );
  const listInfo = isList && (
    <>
      {inFolder && (
        <p className="dfolder">
          <Icon name="Folder" size="sm" />
          {inFolder.name}
        </p>
      )}
      {descEdit ? (
        <DescriptionField value={pl.description} label={`Descripción de la ${folder ? "carpeta" : "lista"}`} onSubmit={(text) => {
          playlists.setDescription(pl.id, text);
          setDescEdit(false);
        }} onCancel={() => setDescEdit(false)} />
      ) : pl.description ? (
        <p className="ddesc">
          {pl.description}
          <button type="button" className="vf" aria-label="Editar descripción"
            onClick={() => setDescEdit(true)}>
            <Icon name="PencilSimple" size="sm" />
          </button>
        </p>
      ) : null}
    </>
  );
  const liner = album && (
    <p className="liner">
      {shownLiner[0] && (
        <>
          <b>{shownLiner[0]}</b>
          <br />
        </>
      )}
      {shownLiner[1]}
    </p>
  );

  return (
    <div className="lpage dpage dtint" style={tint}>
      {bar}
      <div className="dgrid">
        <DetailHero
          art={art}
          title={title}
          meta={meta}
          acts={acts}
          foot={<>{listInfo}{liner}</>}
          tone={tone}
        />
        <div className="dmain">
          {folder ? (
            <div className="grid">
              {d.members.length ? d.members.map((member) => (
                <ListCard key={member.id} list={member} byKey={byKey} ctx={ctx} />
              )) : <p className="lnote">Esta carpeta todavía no tiene listas. Para meter una, ábrela y elige «Mover a carpeta…» en su menú.</p>}
            </div>
          ) : (
            <>
              {tracks}
              {body}
            </>
          )}
        </div>
      </div>
      {menu}
      {albumMenu}
      {artistMenu}
      {deleteSheet}
      {isList && sheet === "import" && (
        <ImportSheet onClose={() => setSheet(null)} onImport={doImport}
          entries={index.entries}
          onFind={(track) => {
            requestSearch(`${track.artist} ${track.title}`.trim());
            nav.goTab("search", { root: true });
          }} />
      )}
      {isList && sheet === "cover" && (
        <CoverSheet sources={coverCandidates(shownRows)} onClose={() => setSheet(null)}
          onPick={(key) => { playlists.setCover(pl.id, key); setSheet(null); }} />
      )}
      {isList && sheet === "folder" && (
        <FolderSheet folders={foldersOf(lists)} current={pl.folder_id} onPick={moveToFolder} onClose={() => setSheet(null)} />
      )}
      {isList && dup && (
        <DuplicateSheet name={dup.name} duplicates={dup.duplicates}
          onSkip={dup.onSkip} onClose={() => setDup(null)} />
      )}
    </div>
  );
});
