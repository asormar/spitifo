import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNav } from "../app/useNav.js";
import { crossGo } from "../app/crossMode.js";
import { selection } from "../app/selection.js";
import ChromeButtons from "../app/ChromeButtons.jsx";
import { rowKey } from "../shared/api.js";
import SearchField from "../shared/SearchField.jsx";
import { cx } from "../shared/ui.jsx";
import { listKey } from "../shared/keyNav.js";
import { useOnline } from "../shared/online.js";
import { usePc } from "../shared/viewport.js";
import { PLACEHOLDER, trackState } from "./constants.js";
import { useDownloadFormat, useDownloadMedia } from "../settings/downloadPrefs.js";
import { catalogFallback, entranceOn, noticeFromError, resultsHead, summarize, urlFor } from "./searchPlan.js";
import useDownloads from "./useDownloads.js";
import useSearchRun from "./useSearchRun.js";
import AlbumShelf, { AlbumShelfSkeleton } from "./AlbumShelf.jsx";
import BestResult, { BestResultSkeleton } from "./BestResult.jsx";
import { loadAlbumChunk } from "./albumChunk.js";
import { loadArtistChunk } from "./artistChunk.js";
import { bestArtwork } from "./artistLogic.js";
import { pickBest } from "./bestPick.js";
import { didYouMean } from "./suggestions.js";
import { entriesFor, TYPE_CHIPS, SOURCE_CHIPS, countKind, countSource, filterEntries } from "./resultTypes.js";
import { allSettled, needsProgress, progressOf } from "./searchProgress.js";
import { OFFLINE, TOO_LONG, shelfErrorText, typoBody, typoHead } from "./searchNotices.js";
import useLibraryHits from "./useLibraryHits.js";
import { libraryAfter } from "./searchQueue.js";
import { playableEntries } from "../listen/offline.js";
import { tracksFor } from "../player/savedTrack.js";
import { searchTyped } from "./searchDraft.js";
import { notePaste } from "./pasteLink.js";
import PasteNote from "./PasteNote.jsx";
import useSuggestions from "./useSuggestions.js";
import Choice from "./Choice.jsx";
import Ficha from "./Ficha.jsx";
import FiltersSheet from "./FiltersSheet.jsx";
import Idle from "./Idle.jsx";
import { Icon } from "./icons.jsx";
import LibraryHits from "./LibraryHits.jsx";
import RecentSearches from "./RecentSearches.jsx";
import { ResultRow, Skeleton } from "./ResultRow.jsx";
import { MenuSurface } from "./ResultMenu.jsx";
import { pickResultAction, resultMenuGroups } from "./resultMenuActions.js";
import ResolutionMenu from "./ResolutionMenu.jsx";
import { npLinks } from "../player/npLinks.js";
import { useShow } from "../listen/Notice.jsx";
import { useListen } from "../listen/ListenProvider.jsx";
import { useDl } from "./DlRing.jsx";
import { useSaveTarget } from "../listen/saveSong.js";
import ShowGroup from "./ShowGroup.jsx";
import Strip from "./Strip.jsx";
import "../shared/chips.css";
import "./search.css";
import "./rows.css";
import "./notices.css";

/* ---------------------------------------------------------------------------
   BUSCAR

   Solo la disposicion de la pantalla. La busqueda (texto, modo, URL, resultados)
   vive en useSearchRun y las descargas en useDownloads; aqui se juntan, se
   pintan y se cuida el foco y el scroll de los avisos.
   ------------------------------------------------------------------------- */

const LINK_HINT = "Pega un enlace de YouTube";
/* [modo, titulo, linea] para las salidas del catalogo. "link" no cambia de modo. */
const EXITS = [
  ["ytdlp", "Buscar en YouTube", "Canciones enteras, sin los datos del disco"],
  ["sources", "Buscar en todas las fuentes", "Incluye Internet Archive y Wikimedia"],
  ["link", "Pegar un enlace de YouTube", "Se descarga directamente"],
];

/* La ficha del album (y la hoja de Descargas) viven en un chunk aparte, que se
   adelanta al enfocar una tarjeta de album. */
const AlbumSheet = lazy(() => loadAlbumChunk().then((m) => ({ default: m.AlbumSheet })));

export default function SearchScreen({
  active,
  health,
  files,
  onLibraryChanged,
  onImportCookies,
  onOpenLibrary,
}) {
  const pc = usePc();
  const show = useShow();
  /* Token del padre: una resolucion de artista que espera la red no debe
     navegar si el usuario se movio mientras tanto. */
  const { ctx: listenCtx, model } = useListen();
  /* Foco tras buscar: el boton de un ejemplo se desmonta al buscar y el foco
     caia al <body>; en escritorio, ademas, toda busqueda terminada lleva el
     foco a los resultados (tambien las que llegan de la barra de arriba).
     `resultsRef` es la cabecera de resultados (o el bloque de "sin
     resultados"). */
  const focusPending = useRef(false);
  const fine = () => window.matchMedia("(pointer: fine)").matches;
  const run = useSearchRun({ onRequest: () => (focusPending.current = fine()) });
  const { q, setQ, mode, setMode, query, results, catalog, albums, artists, artistQuery, loading, searched, err, filter, setFilter, listRef } = run;
  const { shelvesPending, shelfFailed, retryShelves, streamDone } = run;
  const online = useOnline();
  /* Filtros por tipo y fuente sobre lo que ya esta en pantalla. Se reinician
     con cada busqueda nueva, igual que el filtro de completas. */
  const [typeChip, setTypeChip] = useState("all");
  const [sourceChip, setSourceChip] = useState("all");
  const [linkHint, setLinkHint] = useState(false);
  /* La hoja de filtros no vive en la pila: abrirla y cerrarla es solo pintar,
     y el foco vuelve a su botón al cerrarse (lo hace Sheet). */
  useEffect(() => {
    setTypeChip("all");
    setSourceChip("all");
  }, [run.resultsRun]);
  /* Lo elegido son filas de esta lista: con otra, la barra hablaria de
     canciones que ya no se ven. */
  useEffect(() => {
    if (active) selection.clear();
  }, [run.resultsRun, typeChip, sourceChip, filter]);

  /* Al salir de Buscar el texto buscado deja de arrastrarse en la dirección:
     `q` sale de la URL y el campo conserva su texto en memoria (searchDraft),
     así que al volver se ve igual. El resto de parámetros no se toca. */
  useEffect(() => {
    if (active) return;
    const qs = urlFor(window.location.search, { mode, query: "" });
    if (qs !== window.location.search)
      window.history.replaceState(window.history.state, "", qs || window.location.pathname);
  }, [active, mode]);

  /* Formato y contenido se eligen en Ajustes y se leen igual que antes: la
     descarga recibe exactamente estos valores. M4A por defecto (en YouTube es
     la pista AAC del origen, sin recodificar) y solo audio en YouTube. */
  const [fmt] = useDownloadFormat();
  const [media] = useDownloadMedia();
  const dl = useDownloads({ query, mode, fmt, media, runs: run.runs, onLibraryChanged });

  const inputRef = useRef();
  /* Aviso visible en cada momento: se usa para traerlo a pantalla si una
     descarga lejana lo deja fuera de vista. */
  const msgRef = useRef(null);
  const resultsRef = useRef(null);

  /* La ficha y el menu de resoluciones viven en la pila de navegacion: atras,
     Escape y el atras de Android los cierran. El menu es el de arriba de la
     pila; encima de la ficha, si se abre desde ella. */
  const nav = useNav();
  const stack = nav.stackOf("search");
  const menuAt = stack.at(-1)?.type === "resmenu" ? stack.at(-1) : null;
  const resmoreAt = stack.at(-1)?.type === "resmore" ? stack.at(-1) : null;
  /* La hoja «Filtros» vive en la pila: Escape y el atras de Android la cierran. */
  const filtersOpen = stack.at(-1)?.type === "filters";
  const fichaAt = stack.find((e) => e.type === "ficha");
  /* Solo la ficha del estante de Buscar (sin `from`); la que abre la pagina
     del artista o Escuchar trae su propio album en la entrada. */
  const albumAt = stack.find((e) => e.type === "albumsheet" && !e.from);
  const menuT = menuAt && results.find((t) => rowKey(t) === menuAt.key);
  const resmoreT = resmoreAt && results.find((t) => rowKey(t) === resmoreAt.key);
  /* Guardar y «Añadir a una lista» del menu ⋯: el estado y el toggle del corazon. */
  const resmoreSave = useSaveTarget({ t: resmoreT || null, query });
  const resmoreDl = useDl(resmoreT, dl.busyIds.has(resmoreAt?.key));
  /* La ficha de una pista del album trae su resultado en la entrada: no esta
     entre los resultados de Buscar. */
  const fichaT = fichaAt?.t || (fichaAt && results.find((t) => rowKey(t) === fichaAt.key));
  const albumT = albumAt && albums.find((a) => String(a.id) === String(albumAt.id));
  /* Una busqueda nueva se lleva el resultado: lo abierto ya no apunta a nada. */
  const gone = (menuAt && !menuT) || (resmoreAt && !resmoreT) || (fichaAt && !fichaT) || (albumAt && !albumT);
  useEffect(() => {
    if (gone) nav.back();
  }, [gone, stack.length, nav.back]);

  /* Con video el boton abre el menu de resoluciones en vez de bajar; pulsar otra
     vez el mismo lo cierra. */
  const onDl = useCallback(
    (t, el) => {
      const key = rowKey(t);
      const now = nav.getStack().at(-1);
      if (now?.type === "resmenu" && now.key === key) {
        nav.back();
      } else if (mode === "ytdlp" && media !== "audio" && t.extra?.webpage_url) {
        nav.open({ type: "resmenu", key, anchor: el });
      } else {
        dl.onDownload(t);
      }
    },
    [mode, media, nav.open, nav.back, nav.getStack, dl.onDownload]
  );

  const pickHeight = useCallback(
    (t, height) => {
      nav.back();
      dl.onDownload(t, height);
    },
    [nav.back, dl.onDownload]
  );

  /* El ⋯ de una fila vive en la pila como la ficha: atras, Escape y el atras de
     Android lo cierran, y el foco vuelve al boton (lo hace Sheet/Popover). */
  const openResultMenu = useCallback(
    (t, anchor, point) => nav.open({ type: "resmore", key: rowKey(t), anchor, point }),
    [nav.open]
  );

  /* La ficha del album es otra entrada de la pila, como la de un resultado:
     atras, Escape y el atras de Android la cierran y el foco vuelve a la
     tarjeta que la abrio (lo hace Sheet). */
  const onOpenAlbum = useCallback(
    (album, anchor) => nav.open({ type: "albumsheet", id: album.id, anchor }),
    [nav.open]
  );

  /* «Mejor resultado»: gana el tipo que de verdad coincidio (titulo exacto >
     artista exacto > difuso) y se dibuja con su etiqueta. Las otras fuentes ya
     no se quedan sin tarjeta. */
  const bestRaw = pickBest({ artists, albums, results, query });
  const best = bestRaw
    ? {
        ...bestRaw,
        artwork_url: bestRaw.artwork_url ||
          (bestRaw.kind === "artist" ? bestArtwork(bestRaw.item, albums, results) : null),
      }
    : null;
  const onOpenBest = useCallback(
    (item, anchor) => {
      if (item.kind === "artist") {
        loadArtistChunk();
        /* Los resultados viajan en la entrada: el artista abre Populares sin un
           estado global nuevo ni otra peticion. */
        nav.open({
          type: "itunesartist",
          id: item.item.id,
          name: item.item.name,
          genre: item.item.genre,
          songs: results,
          anchor,
        });
      } else if (item.kind === "album") {
        onOpenAlbum(item.item, anchor);
      } else {
        nav.open({ type: "ficha", key: rowKey(item.item), t: item.item, anchor });
      }
    },
    [nav.open, results, onOpenAlbum]
  );

  /* Lo que Buscar hace distinto con el ⋯: adelanta el chunk del album, cae a
     una busqueda si el artista no tiene pagina y baja por onDl (que decide
     entre el menu de resoluciones y la descarga directa). */
  const onAlbumFromResult = useCallback(
    (t, anchor) => {
      loadAlbumChunk();
      nav.open({ ...npLinks({ result: t }, null).album.sheet, anchor });
    },
    [nav.open]
  );
  const onArtistFromResult = useCallback(
    async (t, anchor) => {
      loadArtistChunk();
      const links = npLinks({ result: t }, null);
      if (links.artist?.view) return crossGo(nav, links.artist.view, null);
      if (links.artist?.resolve) {
        const locationToken = listenCtx.locationToken;
        const token = locationToken?.();
        const { resolveArtistLink } = await import("./artistLink.js");
        const view = await resolveArtistLink(links.artist.name, []);
        /* El menu ya se desmonto si el usuario retrocedio o cambio de pantalla
           mientras se buscaba: ni se abre la pagina ni se lanza otra busqueda. */
        if (locationToken && locationToken() !== token) return;
        if (view) return crossGo(nav, view, null);
      }
      const name = links.artist?.name || t.artist;
      setQ(name);
      run.run(name, mode);
    },
    [nav.goTo, setQ, run.run, mode, nav]
  );

  const pickResult = useCallback(
    (kind) =>
      pickResultAction(kind, {
        t: resmoreT,
        query,
        source: query ? `search:${query}` : null,
        onDownload: onDl,
        onAlbum: onAlbumFromResult,
        onArtist: onArtistFromResult,
        onSave: resmoreSave.toggle,
        show,
        locationToken: listenCtx.locationToken,
        nav,
        anchor: resmoreAt?.anchor,
      }),
    [resmoreT, resmoreAt, query, onDl, onAlbumFromResult, onArtistFromResult, resmoreSave.toggle, show, listenCtx.locationToken, nav]
  );

  /* Un fallo de busqueda y uno de descarga son el mismo aviso: el ultimo. El
     de busqueda lleva salida y reintento, como los demas avisos de la app. */
  const notice = dl.notice || (err && online ? noticeFromError(err) : null);

  /* Un fallo/exito de descarga desde una tarjeta lejana pintaba el aviso bajo
     el hero, fuera de vista. Solo se hace scroll si de verdad esta fuera. */
  useEffect(() => {
    if (!notice) return;
    const el = msgRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    /* La barra de arriba (escritorio, --top-h) tapa el borde de la pagina. */
    const bar = parseFloat(getComputedStyle(document.body).getPropertyValue("--top-h")) || 0;
    if (r.top >= bar + 16 && r.bottom <= window.innerHeight) return;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ block: "nearest", behavior: reduce ? "auto" : "smooth" });
  }, [notice]);

  const onSubmit = useCallback(
    (e) => {
      e.preventDefault();
      /* En escritorio (pointer: fine) toda busqueda terminada lleva el foco a
         los resultados, como los ejemplos. En movil no: el input ya se suelta
         y mover el foco volveria a abrir el teclado. */
      focusPending.current = fine();
      run.submit();
      if (window.matchMedia("(pointer: coarse)").matches) inputRef.current?.blur();
    },
    [run.submit]
  );

  const runExample = useCallback(
    (text, m = mode) => {
      setQ(text);
      setLinkHint(false);
      focusPending.current = true;
      run.run(text, m, true);
    },
    [mode, run.run, setQ]
  );

  /* Elegir una sugerencia busca ya, sin dar Enter: es la misma busqueda de
     siempre, con el texto y el modo que traia la sugerencia. */
  const pickSuggestion = useCallback(
    (item) => runExample(item.title, mode),
    [runExample, mode]
  );

  /* "Pegar un enlace": deja el campo vacio y abierto con la pista hasta que
     escriba. Un enlace de YouTube fuerza el modo en planSubmit. */
  const pasteLink = useCallback(() => {
    setQ("");
    setLinkHint(true);
    inputRef.current?.focus({ preventScroll: true });
  }, [setQ]);

  /* Las mismas acciones en el bloque grande y en el aviso de resultados
     debiles; en este ultimo solo caben las dos primeras, en pequeno. */
  const exits = (list, small) => (
    <div className={cx("fb__acts", small && "fb__acts--in")}>
      {list.map(([id, label, sub]) => (
        <button type="button" key={id} className={cx("btn", id === "ytdlp" && "btn--acc")}
          onClick={() => (id === "link" ? pasteLink() : setMode(id))}>
          {label}{!small && <small>{sub}</small>}
        </button>
      ))}
    </div>
  );

  /* Se espera a que la busqueda termine: antes no hay nada donde poner el
     foco. Va a la cabecera de resultados (o al aviso de error / sin
     resultados), nunca al input, que abriria el teclado en movil. */
  useEffect(() => {
    if (!focusPending.current || loading || !searched) return;
    focusPending.current = false;
    (resultsRef.current || msgRef.current)?.focus();
  }, [loading, searched, results, err]);

  /* Un error de busqueda lleva el foco a su aviso, sin esperar a
     focusPending: es un boton, no un campo, y no abre el teclado del
     telefono. Un lector de pantalla tiene que oirlo apenas aparece. */
  useEffect(() => {
    if (err) msgRef.current?.focus({ preventScroll: true });
  }, [err]);

  const { full: fullCount, shown, filterEmpty } = useMemo(() => summarize(results, filter), [results, filter]);

  /* Una sola lista de entradas para los contadores y los filtros: canciones,
     albumes y artistas ya en pantalla. Las filas siguen siendo las de siempre. */
  const entries = useMemo(
    () => entriesFor({ results: shown, albums, artists }),
    [shown, albums, artists]
  );
  const entriesShown = useMemo(
    () => filterEntries(entries, { type: typeChip, source: sourceChip }),
    [entries, typeChip, sourceChip]
  );

  /* Las filas entran una tras otra SOLO con la primera lista de cada
     busqueda: los lotes que la completan no la repiten ni alargan el reloj, y
     volver a la pantalla (display:none -> block) tampoco. .screen[data-seen] no
     sirve aqui porque los resultados llegan despues de verla por primera vez. */
  const [settled, setSettled] = useState(0);
  const fresh = entranceOn({ count: results.length, run: run.resultsRun, settled });
  useEffect(() => {
    if (!fresh) return undefined;
    const id = setTimeout(() => setSettled(run.resultsRun), 700);
    return () => clearTimeout(id);
  }, [fresh, run.resultsRun]);

  /* La cola se lee al tocar: una funcion estable deja que memo salte las
     filas que el lote no cambio. */
  const of = (kind) => entriesShown.filter((e) => e.kind === kind).map((e) => e.item);
  const songs = of("song");
  const noFull = filterEmpty && typeChip !== "album" && typeChip !== "artist";
  const artistsShown = of("artist");
  const shownRef = useRef(songs);
  shownRef.current = songs;
  const getQueue = useCallback(() => shownRef.current, []);

  /* Lo que sigue a una cancion de esta lista: las del mismo artista que ya
     estan en la biblioteca (guardadas o descargadas), convertidas a pistas
     como en Escuchar y sin las que sin conexion no pueden sonar. Se arma al
     tocar, solo con las del artista, y la funcion es estable por refs para
     que las filas memo no se repinten cuando la biblioteca cambia. */
  const modelRef = useRef(model);
  modelRef.current = model;
  const onlineRef = useRef(online);
  onlineRef.current = online;
  const getAfter = useCallback((t) => {
    const m = modelRef.current;
    if (!m?.entries?.length) return [];
    const after = playableEntries(libraryAfter(t, m.entries), onlineRef.current);
    return after.length ? tracksFor(after, m.byKey, m.savedById) : [];
  }, []);

  /* Escribir ya muestra sugerencias baratas: la biblioteca en memoria primero
     y una peticion ligera a iTunes al dejar de teclear. YouTube espera a elegir. */
  const lib = useLibraryHits(active);
  const librarySuggestions = useMemo(
    () => (lib?.songs || []).slice(0, 4).map((e) => ({
      kind: "song",
      id: e.id ?? `${e.artist || ""}:${e.title || ""}`,
      title: e.title,
      sub: e.artist,
      source: "library",
    })),
    [lib]
  );
  const { suggestions } = useSuggestions({ q, library: librarySuggestions, enabled: active });

  /* El «¿Quizas querias…?» se calcula sobre la biblioteca que ya esta en
     memoria: no cuesta red y funciona tambien sin conexion. */
  const libraryNames = useMemo(
    () => (Array.isArray(files) ? files : []).flatMap((e) => [e?.title, e?.artist]).filter(Boolean),
    [files]
  );
  const maybe = useMemo(
    () => (searched && !results.length ? didYouMean(query, libraryNames, 3) : []),
    [searched, results.length, query, libraryNames]
  );

  /* Con yt-dlp apagado el modo "YouTube" no devuelve nada. No se
     deshabilita (el usuario podria estar reactivandolo desde otra pestana),
     pero se marca para que el 0 de resultados no parezca un fallo. */
  const ytDead = health !== null && !health?.sources?.some((s) => s.name === "ytdlp" && s.active);

  /* Con yt-dlp apagado, el modo Música es el que se abre por defecto y
     devuelve "30 resultados, 0 descargables" sin decir por que: iTunes solo
     tiene previews de 30 s y el audio completo sale de YouTube. El aviso
     existia para el modo que se elige a mano (.mode--dead), no para el que
     arranca solo. */
  const matchedDead = ytDead && mode === "matched" && results.length > 0 && fullCount === 0;

  /* iTunes no tiene la cancion (empty) o la tiene pero no es lo pedido (weak).
     En ambos casos el usuario elige adonde seguir buscando. */
  /* Sin YouTube, "nofull" ya lo explica el aviso de matchedDead. */
  const fallback = matchedDead
    ? null
    : catalogFallback({ mode, catalog, count: results.length, full: fullCount, done: streamDone });
  const small = fallback === "weak" || fallback === "nofull";

  /* Un solo juego de correcciones: va en el bloque vacio que toque, el del
     catalogo (Música) o el de los demas modos. */
  const didYouMeanChips = maybe.length > 0 && (
    <div className="maybe">
      <span>¿Quizás querías…?</span>
      <div className="maybe__chips">
        {maybe.map((name) => (
          <button type="button" key={name} className="maybe__chip" onClick={() => runExample(name)}>
            {name}
          </button>
        ))}
      </div>
    </div>
  );

  /* El recuento de enteras solo se dice cuando ya no va a cambiar solo. */
  const fullShown = songs.filter((t) => trackState(t) === "full").length;
  const counted = allSettled(results, streamDone);

  /* Mensaje para lectores de pantalla: los resultados cambian sin mover el foco.
     resultsHead ya cuenta los descargables, asi que se reutiliza. */
  const srMsg = loading
    ? "Buscando…"
    : searched && !err
    ? results.length
      ? typeChip === "artist" || typeChip === "album"
        ? `${entriesShown.length} ${TYPE_CHIPS.find((c) => c.id === typeChip).label.toLowerCase()}`
        : resultsHead(songs.length, fullShown, counted)
      : "Sin resultados"
    : "";

  /* Filtros alejados de su valor por defecto: el contador del botón abre la
     hoja sabiendo que hay algo puesto, y las fuentes sin resultados no salen. */
  const filtersOn = [mode !== "matched", filter === "full", sourceChip !== "all"].filter(Boolean).length;
  const sheetSources = SOURCE_CHIPS.map((c) => ({ ...c, n: countSource(entries, c.id) })).filter(
    (c) => c.id === "all" || c.n > 0
  );

  const shelf = shelvesPending && !albums.length ? (
    <AlbumShelfSkeleton />
  ) : (
    <AlbumShelf albums={of("album")} stale={shelvesPending} onOpen={onOpenAlbum} />
  );

  return (
    <div className="sscr">
      <p className="sr-only" role="status" aria-live="polite">
        {srMsg}
      </p>

      <header className="lhead">
        <h1 className="lhead__h">Buscar</h1>
        {!pc && <ChromeButtons />}
      </header>

      {/* En escritorio el campo es el de la barra de arriba. */}
      {!pc && (
        <SearchField
          big
          className="sscr__field"
          inputRef={inputRef}
          value={q}
          onChange={(text) => { setQ(text); setLinkHint(false); }}
          onTyping={searchTyped.set}
          onSubmit={onSubmit}
          /* Pegar un enlace reemplaza lo escrito: seleccionar y dejar que
             pegue el campo mantiene el deshacer. */
          onPaste={(e) => notePaste(e) && e.currentTarget.select()}
          go="Buscar"
          ghost
          busy={loading}
          listId="search-combo"
          suggestions={suggestions}
          onPickSuggestion={pickSuggestion}
          onArrowDown={(e) => {
            const row = document.querySelector('.rlist .res__main');
            if (!row) return;
            e.preventDefault();
            row.focus({ preventScroll: true });
          }}
          placeholder={linkHint ? LINK_HINT : PLACEHOLDER[mode] || PLACEHOLDER.default}
          label="Qué quieres escuchar"
        />
      )}
      <PasteNote q={q} away={!active || Boolean(nav.pageOf("search"))} />

      {results.length > 0 && (
        <div className="chips sscr__types" role="group" aria-label="Filtrar resultados">
          <button
            type="button"
            className={cx("chip", filtersOn > 0 && "is-on")}
            onClick={() => nav.open({ type: "filters" })}
            aria-haspopup="dialog"
          >
            <Icon name="SlidersHorizontal" size="sm" />
            Filtros{filtersOn > 0 && <span className="chip__n">{filtersOn}</span>}
          </button>
          <Choice
            options={TYPE_CHIPS.map((c) => ({ ...c, n: countKind(entries, c.id) }))}
            value={typeChip}
            onChange={setTypeChip}
            ariaLabel="Filtrar por tipo"
          />
        </div>
      )}

      {notice?.tone === "err" && (
        <Strip tone="err" innerRef={msgRef} onClose={dl.notice ? dl.clearNotice : run.clearErr}>
          {notice.text}
          {notice.cookies ? (
            <button type="button" className="vf vf--retry" onClick={() => onImportCookies()}>
              Importar cookies
            </button>
          ) : (
            !dl.notice && err !== TOO_LONG && (
              <button type="button" className="vf vf--retry" onClick={run.retry}>
                Reintentar
              </button>
            )
          )}
        </Strip>
      )}
      {!online && (
        <Strip tone="warn">{OFFLINE}</Strip>
      )}
      {shelfFailed && (
        <Strip tone="warn">
          {shelfErrorText()}{" "}
          <button type="button" className="vf vf--retry" onClick={retryShelves}>Reintentar</button>
        </Strip>
      )}
      {matchedDead && (
        <Strip tone="warn">
          YouTube no está disponible aquí: estas {results.length} canciones solo tienen audio de 30 s.{" "}
          <button type="button" className="vf vf--retry" onClick={() => setMode("sources")}>
            Buscar en todas las fuentes
          </button>
        </Strip>
      )}
      {/* El exito tiene una sola superficie autorizada: la tarjeta de progreso
          (progress.jsx). Esta franja de pantalla solo queda para "ojo, esto no
          es lo que buscabas" (warn): un error aparte, no una finalizacion. */}
      {notice && notice.tone === "warn" && (
        <Strip
          key={notice.key || notice.text}
          tone={notice.tone}
          innerRef={msgRef}
          onClose={dl.clearNotice}
        >
          {notice.text}
          {notice.sub && <b>{notice.sub}</b>}
        </Strip>
      )}

      <LibraryHits active={active} />

      {!searched && (
        <>
          <RecentSearches onPick={runExample} />
          <Idle files={files} active={active} onExample={runExample} onOpenLibrary={onOpenLibrary} />
        </>
      )}

      {/* Hasta el catalogo, los estantes viejos siguen (atenuados, como la
          lista) o, sin ellos, un hueco con su alto: llegar no empuja a las
          canciones. Un estante vacio se va en el mismo pintado que ellas. */}
      {/* Con un tipo elegido sobra: seria otro tipo, o el primero repetido. */}
      {typeChip !== "all" ? null : best ? (
        <section className={cx("bestsec", shelvesPending && "is-stale")} aria-labelledby="best-h">
          <h2 className="sh2" id="best-h">Mejor resultado</h2>
          <BestResult best={best} results={results} query={query} onOpen={onOpenBest} afterQueue={getAfter} />
        </section>
      ) : (
        shelvesPending && <BestResultSkeleton />
      )}

      {/* El estante sigue al chip de tipo: con «Álbumes» va arriba; con «Todo»
          va despues de las canciones, que empiezan justo bajo la fila de
          chips (maqueta T88); con «Canciones» se pliega. */}
      {typeChip === "album" && shelf}

      {fallback && !loading && searched && !err && (
        <div className={cx("empty", small && "fbweak")}
          ref={small ? undefined : resultsRef} tabIndex={-1}>
          <h3>
            {small
              ? fallback === "weak"
                ? `No encontré exactamente «${query}» en el catálogo`
                : "Ninguno se puede descargar entero"
              : "No está en el catálogo"}
          </h3>
          {!small && <p>iTunes no tiene «{query}». Prueba en otra fuente:</p>}
          {exits(EXITS.filter(([id]) => !(id === "ytdlp" && ytDead) && !(id === "link" && small)), small)}
          {didYouMeanChips}
        </div>
      )}

      {results.length > 0 && (songs.length > 0 || noFull) && (
        <section className={cx("rsec", (loading || Boolean(err)) && "is-stale")} aria-labelledby="rs-h">
          <div className="rhead">
            <div>
              <h2 className="sh2" id="rs-h" ref={resultsRef} tabIndex={-1}>
                Canciones
              </h2>
              <p className="rhead__s">
                {resultsHead(songs.length, fullShown, counted)}
              </p>
              {needsProgress(results, streamDone) && (
                <p className="rhead__progress">{progressOf(results, results.length).text}</p>
              )}
            </div>
          </div>

          {!noFull && (
            <div className="thead" aria-hidden="true">
              <span>#</span>
              <span>Título</span>
              <span>Artista y álbum</span>
              <span>Fuente</span>
              <span>Detalles</span>
              <span>Acciones</span>
            </div>
          )}
          <ul
            className="rlist"
            ref={listRef}
            data-in={fresh ? "" : undefined}
            aria-busy={loading || undefined}
            inert={loading}
            onKeyDown={(e) => listKey(e, ".res__main")}
          >
            {songs.map((t, i) =>
              t.extra?.is_group && t.extra?.track_count > 1 ? (
                <ShowGroup
                  key={t.source + t.source_id}
                  t={t}
                  i={i}
                  query={query}
                  onDl={dl.onDownload}
                  busyIds={dl.busyIds}
                  downloadedIds={dl.downloadedIds}
                />
              ) : (
                <ResultRow
                  key={t.source + t.source_id}
                  t={t}
                  i={i}
                  query={query}
                  busy={dl.busyIds.has(rowKey(t))}
                  downloaded={dl.downloadedIds.has(rowKey(t))}
                  onDl={onDl}
                  onMenu={openResultMenu}
                  queue={getQueue}
                  afterQueue={getAfter}
                  source={query ? `search:${query}` : null}
                />
              )
            )}
          </ul>
          {noFull && (
            <div className="empty">
              <h3>Ningún resultado con descarga entera</h3>
              <p>
                Hay {results.length} resultados, pero todos son avances de 30 segundos o temas que no
                coinciden con lo que buscaste. Prueba con Todas las fuentes.
              </p>
            </div>
          )}
        </section>
      )}
      {results.length > 0 && !noFull && !entriesShown.length && (
        <div className="empty">
          <h3>Nada con estos filtros</h3>
          <p>Prueba con «Todo» o con otra fuente.</p>
        </div>
      )}

      {typeChip === "all" && shelf}

      {artistsShown.length > 0 && (
        <section className={cx(shelvesPending && "is-stale")} aria-labelledby="ar-h">
          <div className="alhead">
            <h2 className="sh2" id="ar-h">Artistas</h2>
            <span className="alcount num" aria-hidden="true">{artistsShown.length}</span>
          </div>
          <ul className="rlist">
            {artistsShown.map((a) => (
              <li key={a.id ?? a.name} className="typerow">
                <button
                  type="button"
                  className="typerow__main"
                  onClick={(e) => onOpenBest({ kind: "artist", item: a }, e.currentTarget)}
                >
                  <b>{a.name}</b>
                  <span>{a.genre || ""}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {loading && !results.length && <Skeleton />}

      {/* Sin red y sin nada que enseñar: que pasa y como seguir, en vez de una
          pantalla vacia. */}
      {!online && err && !loading && !results.length && (
        <div className="empty" ref={resultsRef} tabIndex={-1}>
          <h3>{lib?.songs.length ? "Sin conexión solo ves lo de tu biblioteca" : `No la tienes descargada: «${query}»`}</h3>
          <p>Buscar canciones nuevas necesita internet. Vuelve a intentarlo cuando tengas red.</p>
          <button type="button" className="btn btn--acc" onClick={run.retry}>Reintentar</button>
        </div>
      )}

      {!loading && !results.length && searched && !err && fallback !== "empty" && (
        <div className="empty" ref={resultsRef} tabIndex={-1}>
          <h3>{typoHead(query)}</h3>
          <p>{typoBody()}</p>
          {didYouMeanChips}
        </div>
      )}

      {albumAt && albumT && (
        <Suspense fallback={null}>
          <AlbumSheet
            key={`a${albumAt.id}`}
            album={albumT}
            query={query}
            anchor={albumAt.anchor}
            onClose={nav.back}
            onLibraryChanged={onLibraryChanged}
            downloadedIds={dl.downloadedIds}
          />
        </Suspense>
      )}

      {fichaT && (
        <Ficha
          key={`f${fichaAt.key}`}
          t={fichaT}
          query={query}
          anchor={fichaAt.anchor}
          busy={dl.busyIds.has(fichaAt.key)}
          downloaded={dl.downloadedIds.has(fichaAt.key)}
          onDl={onDl}
          onClose={nav.back}
        />
      )}

      {menuT && (
        <ResolutionMenu
          key={`m${menuAt.key}`}
          t={menuT}
          anchor={menuAt.anchor}
          onPick={(height) => pickHeight(menuT, height)}
          onClose={nav.back}
          onBotCheck={dl.onBotCheck}
        />
      )}

      {resmoreT && (
        <MenuSurface
          key={`r${resmoreAt.key}`}
          groups={resultMenuGroups(resmoreT, {
            fmt,
            dl: resmoreDl,
            downloaded: dl.downloadedIds.has(resmoreAt.key),
            saved: resmoreSave.filled,
            canSave: resmoreSave.show,
          })}
          title={resmoreT.title || "sin título"}
          anchor={resmoreAt.anchor}
          point={resmoreAt.point}
          onPick={pickResult}
          onClose={nav.back}
        />
      )}

      {filtersOpen && (
        <FiltersSheet
          onClose={nav.back}
          mode={mode}
          setMode={setMode}
          filter={filter}
          setFilter={setFilter}
          sourceChip={sourceChip}
          setSourceChip={setSourceChip}
          sources={sheetSources}
          count={entriesShown.length}
          ytDead={ytDead}
        />
      )}
    </div>
  );
}
