/* `lazy` por nombre, no `React.lazy`: el objeto por defecto de preact/compat
   arrastraba a la entrada toda la API de compat (~1,9 KB) aunque no se usara (R65). */
import { Suspense, lazy, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { API, keyUrl } from "../shared/api.js";
import { afterIdle } from "../shared/raf.js";
import { cachedLibrary } from "./libraryCompact.js";
import { createLibraryLoader } from "./loadLib.js";
import LibraryStrip, { StripAnnounce } from "./LibraryStrip.jsx";
import { useLibReady } from "./useLibReady.js";
import MiniPlayer from "../player/MiniPlayer.jsx";
import { onQueueReady, probeQueue } from "../download/queueBoot.js";
import { useShow } from "../listen/Notice.jsx";
import { loadAlbumChunk } from "../download/albumChunk.js";
import { engine } from "../player/engine.js";
import { panel, panelMode, usePanel } from "../player/panel.js";
import PlayerBar from "../player/PlayerBar.jsx";
import { useEngine } from "../player/useEngine.js";
import { readSnapshot, writeSnapshot } from "../player/sessionSnapshot.js";
import { fetchMapFile } from "../discover/mapFile.js";
import { requestReveal } from "../listen/revealRequest.js";
import { loadArtistChunk } from "../download/artistChunk.js";
import { requestSearch } from "../download/searchRequest.js";
import ListenProvider from "../listen/ListenProvider.jsx";
import { saved } from "../listen/saved.js";
import { art } from "../listen/art.js";
import { artSrc, songTarget } from "../listen/artLogic.js";
import { loadOverlays, loadPageHost } from "../listen/pageLoader.jsx";
import { loadRowsChunk } from "../listen/rowsChunk.js";
import {
  TABS,
  aboveNp,
  canStartSwipe,
  inSwipeEdge,
  nextGuess,
  readPhoneNav,
  readSwipeHint,
  readView,
  viewKey,
  writePhoneNav,
  writeSwipeHint,
} from "./navigation.js";
import { createLocationToken, createNpHistory } from "./npHistory.js";
import useNavController, { NavContext } from "./useNav.js";
import { ITEMS, SwipeDots, TabBar } from "./Nav.jsx";
import { crossGo } from "./crossMode.js";
import LeftNav from "./LeftNav.jsx";
import TopBar from "./TopBar.jsx";
import { isPc, usePc } from "../shared/viewport.js";
import { desktopShortcut, isSearchShortcut, isTypingTarget } from "./hotkeys.js";
import { collapsedSetting, watchPrefs } from "./desktop.js";
import ShortcutsSheet from "./ShortcutsSheet.jsx";
import { escapeSelection } from "./selection.js";
import { playlists } from "../listen/playlists.js";
import { swapNowPlaying } from "./screenSwap.js";
import { createPendingDeletes } from "../listen/pending.js";
import { closeDock, registerClosePlayer } from "../player/useDock.js";
import { SLOP, lostCapture, pushSample, shouldSkip, velocity } from "../shared/gestures.js";
import { motionAfter } from "../shared/motion.js";
import { installVisibilityGuard } from "../shared/motionGuard.js";
import { bindCoverMenu } from "../shared/longPress.js";
import { usePullRefresh } from "../shared/pullRefresh.js";

/* Ultima biblioteca que respondio el servidor, guardada en el dispositivo.
   Con Drive la lista tarda segundos en llegar (es red): mientras tanto
   Inicio y Tu biblioteca pintan la de la vez anterior y la real la reemplaza
   al llegar. Si el almacenamiento no deja leer o escribir, se sigue sin ella.

   Se guarda en columnas (ver libraryCompact.js), no un objeto por archivo: a
   20k pistas el espejo clasico pesaba ~7.7 MB, el doble contando el
   `JSON.stringify` de cada escritura, y se acercaba a la cuota tipica de
   localStorage (P-large-library-scale-1). "v2" en la clave es la migracion:
   un espejo de la version anterior (un array de objetos) no calza con esta
   forma y se descarta solo, sin romper nada; la red trae la lista de nuevo,
   como si no hubiera cache. */
const LIB_CACHE = "spitifo:library:v2";
const LIB_CACHE_OLD = "spitifo:library";
const readLibCache = () => {
  try {
    const files = cachedLibrary(JSON.parse(localStorage.getItem(LIB_CACHE)));
    if (files) return files;
  } catch {
    /* cache corrupta: se sigue sin ella, como si no existiera */
  }
  try {
    localStorage.removeItem(LIB_CACHE_OLD);
  } catch {
    /* no se puede limpiar: no es grave, solo queda un espejo viejo sin uso */
  }
  return null;
};
const writeLibCache = (fields, rows) => {
  try {
    localStorage.setItem(LIB_CACHE, JSON.stringify({ fields, rows }));
  } catch {
    /* lleno o bloqueado: la proxima apertura espera a la red, como antes */
  }
};

/* Inicio y Tu biblioteca son pantallas distintas con el mismo codigo: Vite
   emite un chunk compartido y cada una solo suma su pantalla. */
const loadHomeScreen = () => import("../listen/HomeScreen.jsx");
const loadLibraryScreen = () => import("../listen/LibraryScreen.jsx");
const loadSearchView = () => import("../download/SearchScreen.jsx");
/* Descubrir se guarda ya resuelto cuando su chunk llega (se adelanta con la app
   ociosa): si el usuario lo abre despues, la pantalla se pinta dentro de la
   transicion y no tras una pasada de Suspense. Mismo motivo que "Ahora suena". */
let ReadyDiscover = null;
const loadDiscoverView = () =>
  import("../discover/DiscoverView.jsx").then((m) => {
    ReadyDiscover = m.default;
    return m;
  });
const loadSettingsView = () => import("../settings/SettingsView.jsx");

/* "Ahora suena" no usa lazy(): abrirla es una View Transition que pinta la
   vista dentro de flushSync, y un componente perezoso aun sin resolver
   suspenderia ese pintado y la foto nueva saldria vacia. Se espera al chunk
   antes de empezar y se guarda el componente en el modulo. */
let NowPlaying = null;
const loadNowPlaying = () =>
  import("../player/NowPlaying.jsx").then((m) => {
    NowPlaying = m.default;
  });

const HomeScreen = lazy(loadHomeScreen);
const LibraryScreen = lazy(loadLibraryScreen);
const SearchView = lazy(loadSearchView);
const LazyDiscover = lazy(loadDiscoverView);
function DiscoverView(props) {
  /* Se elige al montar y no cambia: cambiar de tipo desmontaria la pantalla. */
  const [View] = useState(() => ReadyDiscover ?? LazyDiscover);
  return <View {...props} />;
}
const SettingsView = lazy(loadSettingsView);
/* El <video> y las tarjetas de progreso no pintan nada en el primer frame: el
   primero esta oculto hasta que se abre un video y las segundas solo existen
   cuando hay una descarga en curso. Van en su propio chunk, se piden al montar
   el shell y no muestran nada mientras llegan (sin spinner), asi que la primera
   pintura queda igual. El <video> comparte chunk con ShellExtras (ver ese
   archivo): el aviso de streaming, el asa del panel y la barra de seleccion. */
const loadShell = () => import("./ShellExtras.jsx");
const VideoHost = lazy(() => loadShell().then((m) => ({ default: m.VideoHost })));
const ProgressStack = lazy(() =>
  import("../download/progress.jsx").then((m) => ({ default: m.ProgressStack }))
);
/* La pildora llega con el espejo de la cola, no con el shell: hasta que el
   usuario descarga algo o el sondeo de entrada encuentra trabajo, no se carga. */
const QueuePill = lazy(() => import("../download/QueuePill.jsx"));
/* Las paginas de la pila de Buscar (Explorar la biblioteca, «Ver las N canciones»). */
const SearchPage = lazy(() => import("../download/SearchPage.jsx"));
/* La hoja de Descargas comparte chunk con la ficha del album; se adelanta al
   enfocar la pildora o una tarjeta de album. */
const QueueSheet = lazy(() => loadAlbumChunk().then((m) => ({ default: m.QueueSheet })));
/* El menu del riel reusa el de listas de la biblioteca (mismo MenuSurface). */
const RailListMenu = lazy(() => loadOverlays().then((m) => ({ default: m.ListMenu })));
/* La ficha del album que abre una fila que falta en Escuchar. Buscar pinta la
   suya; esta sirve en cualquier pestana, como la hoja de Descargas. */
const ListenAlbumSheet = lazy(() => loadAlbumChunk().then((m) => ({ default: m.AlbumSheet })));
const ShellExtras = lazy(loadShell);

/* Mientras la pantalla esta oculta no se reconcilia su arbol: los cambios de
   pestana y de "Ahora suena" no recorren las cuatro pantallas que no se ven. Lo
   que cambia en contextos sigue llegando a sus consumidores. */
const Hold = memo(
  ({ children }) => children,
  (a, b) => a.hold && b.hold
);

/* Una pantalla sigue montada aunque no se vea: `hidden` la saca del layout y
   `inert` del foco, pero su estado (scroll, resultados, reproductores) queda.
   `data-seen` marca la que ya se mostro una vez: los fundidos de entrada de sus
   secciones solo corren la primera vez (volver ya entra con el de la pantalla). */
function Screen({ id, active, children }) {
  const [seen, setSeen] = useState(false);
  const shown = useRef(false);
  useEffect(() => {
    if (active) shown.current = true;
    else if (shown.current) setSeen(true);
  }, [active]);
  return (
    <section
      className="screen"
      data-screen={id}
      data-seen={seen ? "" : undefined}
      id={active ? "main-content" : undefined}
      tabIndex={active ? -1 : undefined}
      hidden={!active}
      inert={!active}
    >
      <Suspense fallback={null}>
        <Hold hold={!active}>{children}</Hold>
      </Suspense>
    </section>
  );
}

/* Adelanto del chunk que probablemente sigue. La pestana con la que arranca la
   app carga ya: no puede esperar a que este ociosa. */
const MODE_LOADERS = {
  home: loadHomeScreen,
  search: loadSearchView,
  library: loadLibraryScreen,
  discover: loadDiscoverView,
};
const bootView = readView(window.location.search);
MODE_LOADERS[bootView.tab]();
/* Las filas de SongRow viajan en su chunk: en las pestanas que las muestran se
   pide en el mismo gesto que el de la pantalla, para que no espere al chunk
   ni se vea el hueco; en Descubrir y Ajustes espera a la app ociosa. */
if (bootView.tab === "home" || bootView.tab === "search" || bootView.tab === "library") loadRowsChunk();

/* El mapa de generos se pide en el mismo gesto que abre Descubrir, en paralelo
   con su chunk, y nunca antes: ni al arrancar ni cuando la app esta ociosa. Si
   hay chunk (adelantado con la app ociosa) tambien se decodifica ya, para que la
   pantalla nazca con el mapa. Si la app abre ya en Descubrir (?view=discover),
   desde aca. */
function warmDiscover() {
  fetchMapFile().catch(() => {});
  loadDiscoverView().then(
    (m) => m.warmMap?.(),
    () => {}
  );
}
if (bootView.tab === "discover" && !bootView.settings) warmDiscover();

const typing = () =>
  isTypingTarget(document.activeElement?.tagName, document.activeElement?.isContentEditable);

/* Las teclas de toda la app, UNA vez.
   Escape, de lo mas pequeno a lo mas grande (gana el primero que actua):
   "Ahora suena" (a pantalla completa la cierra; ampliada en escritorio la
   reduce; la columna no se cierra con Escape), la seleccion multiple si no hay
   un menu encima, lo de arriba de la pila (un menu, una hoja, la pagina o
   Ajustes).
   "/" y Ctrl/Cmd+K llevan el foco al buscador de la pantalla a la vista o al
   de la barra de arriba. El ultimo no actua mientras se escribe en otro campo;
   desde el propio buscador solo selecciona su texto. */
function Hotkeys({ nav, escapeNp, npOpen, wide, pc, onHelp, onRail, onPanel }) {
  useEffect(() => {
    /* El de la pantalla, si se ve (el de Buscar esta oculto en escritorio);
       si no, el de la barra de arriba. */
    const field = () =>
      (!wide &&
        [...document.querySelectorAll('[data-screen]:not([hidden]) [data-field="search"]')].find(
          (f) => f.getClientRects().length
        )) ||
      document.querySelector('.topbar [data-field="search"]');
    const onKey = (e) => {
      if (e.key === "Escape") {
        if (escapeNp()) return;
        if (escapeSelection(e, nav.getStack())) return;
        if (nav.getStack().length) nav.back();
        return;
      }
      if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.defaultPrevented) {
        if (npOpen || typing()) return;
        const f = field();
        if (!f) return;
        e.preventDefault();
        f.focus();
        return;
      }
      if (isSearchShortcut(e)) {
        if (npOpen) return;
        const f = field();
        if (!f) return;
        const at = document.activeElement;
        if (at !== f && typing()) return;
        e.preventDefault();
        if (at === f) f.select();
        else f.focus();
        return;
      }
      const act = pc ? desktopShortcut(e) : null;
      if (!act || npOpen) return;
      if (typing()) return;
      /* Espacio sobre un boton lo activa: no lo robamos para reproducir. */
      if (act === "playPause" && document.activeElement?.tagName === "BUTTON") return;
      if ((act === "seekBack" || act === "seekFwd") && document.activeElement?.getAttribute("role") === "slider") return;
      e.preventDefault();
      if (act === "help") onHelp();
      else if (act === "rail") onRail();
      else if (act === "panel") onPanel();
      else if (act === "playPause") engine.toggle();
      else if (act === "mute") engine.toggleMute();
      else if (act === "prev") engine.prev();
      else if (act === "next") engine.next();
      else if (act === "seekBack") engine.seek(engine.getState().time - 10);
      else if (act === "seekFwd") engine.seek(engine.getState().time + 10);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [nav, escapeNp, npOpen, wide, pc, onHelp, onRail, onPanel]);
  return null;
}

/* El espejo de la cola no sabe nada de React: App le da las dos funciones que
   necesita del exterior (refrescar la biblioteca y mostrar el aviso) en cuanto
   el modulo llega, aunque lo haya hecho despues de montarse. `onReady` enciende
   la pildora. El sondeo de entrada corre una vez, despues del primer pintado.
   Vive dentro del NoticeProvider para tener el `show` de la app. */
function QueueHooks({ onLibrary, onReady }) {
  const show = useShow();
  useEffect(() => {
    let store = null;
    const off = onQueueReady((mod) => {
      store = mod.queueStore;
      store.setHooks({ onLibrary, onToast: show });
      onReady();
    });
    return () => {
      off();
      store?.setHooks({});
    };
  }, [onLibrary, show, onReady]);
  useEffect(() => {
    probeQueue();
  }, []);
  return null;
}

export default function App() {
  /* Preferencias del escritorio (riel, panel, barra propia): se leen una vez y
     escriben las variables que consumen las hojas del shell. */
  useEffect(watchPrefs, []);
  const [helpOpen, setHelpOpen] = useState(false);
  const [health, setHealth] = useState(null);
  /* La pildora no se monta hasta que el espejo de la cola esta cargado. */
  const [queueReady, setQueueReady] = useState(false);
  const onQueueReadyPill = useCallback(() => setQueueReady(true), []);
  /* null = todavia no lo sabemos. Distinguir "vacia" de "sin consultar" importa:
     Inicio pinta esqueletos mientras llega y "Todavia no has descargado
     nada" solo cuando de verdad esta vacia. */
  const [lib, setLib] = useState(readLibCache);
  /* true = la ultima carga de /api/library fallo o el reintento se rindio. */
  const [libErr, setLibErr] = useState(false);
  /* Codigo del ultimo fallo: `reconnect_required` tiene su propia salida. */
  const [libErrCode, setLibErrCode] = useState(null);
  /* El servidor sirvio la biblioteca de la instantanea mientras el escaneo
     sigue corriendo: se avisa y se pide de nuevo en cuanto hay hueco. */
  const [libPending, setLibPending] = useState(false);
  /* Primer escaneo de una carpeta nueva: { read, total } de archivos leidos. */
  const [libProgress, setLibProgress] = useState(null);
  /* El reintento de una respuesta pendiente acabo sin biblioteca al dia. */
  const [libStalled, setLibStalled] = useState(false);
  const pendingCache = useRef(null);
  const cancelCacheIdle = useRef(null);
  const flushLibCache = useCallback(() => {
    cancelCacheIdle.current?.();
    cancelCacheIdle.current = null;
    const p = pendingCache.current;
    if (!p) return;
    pendingCache.current = null;
    writeLibCache(p.fields, p.rows);
  }, []);
  /* Espejo sincronico de `lib`: el borrado diferido necesita devolver EXACTAMENTE
     las filas que saco, aunque el deshacer llegue antes del siguiente render. */
  const libRef = useRef(lib);
  const pendingDeletes = useRef(null);
  if (pendingDeletes.current === null) pendingDeletes.current = createPendingDeletes();
  libRef.current = lib;

  const pc = usePc();
  const [phoneNav, setPhoneNav] = useState(readPhoneNav);
  const [swipeHint, setSwipeHint] = useState(readSwipeHint);
  const screensRef = useRef(null);

  /* "Ahora suena" abierta. Como Ajustes, abrirla empuja UNA entrada al
     historial para que el atras de Android y del navegador la cierren, y
     cerrarla (con la X, Escape o un arrastre) pide un retroceso y deja que
     popstate cierre de verdad. La maquina (npHistory.js) lleva npEntry
     (0 cerrada, 1 abierta, 2 cerrandose), la profundidad de la pila al abrir,
     si la salida anima y el `then` pendiente. El estado abierto/cerrado y la
     pestana viven en el almacen del panel. */
  const hasTrack = useEngine((s) => Boolean(s.track));
  const npRef = useRef(null);
  if (npRef.current === null) {
    /* La maquina recibe la interfaz minima (push, go, state), no el History del
       navegador: pushState necesita ademas la URL. */
    const browserHistory = {
      push: (state) => window.history.pushState(state, "", window.location.href),
      go: (n) => window.history.go(n),
      get state() {
        return window.history.state;
      },
    };
    npRef.current = createNpHistory({
      history: browserHistory,
      /* Unico efecto que la maquina no puede hacer por si sola: cerrar el
         panel. Con `then` se cierra dentro de flushSync para que la pantalla
         de destino ya este pintada cuando corra la navegacion. */
      closePanel: ({ then, morph, direct }) => {
        if (then) {
          flushSync(() => panel.close());
          then();
        } else if (!direct && morph) {
          swapNowPlaying(() => panel.close(), false);
        } else {
          panel.close();
        }
      },
    });
  }
  const npHistory = npRef.current;

  const loadHealth = useCallback(() => {
    fetch(`${API}/health`)
      .then((r) => r.json())
      .then(setHealth)
      .catch(() => setHealth(null));
  }, []);

  /* Teclas multimedia, auriculares y pantalla de bloqueo. Se engancha UNA vez,
     pero el traductor no pinta nada en la primera pantalla: su modulo viaja
     aparte y se engancha en cuanto llega. Sin la API devuelve un no-op. */
  useEffect(() => {
    let off = () => {};
    let alive = true;
    import("../player/mediaSession.js").then(({ bindMediaSession }) => {
      if (alive) off = bindMediaSession(engine);
    });
    return () => {
      alive = false;
      off();
    };
  }, []);

  /* El aviso del proximo stream se carga aparte: mientras suena musica de la
     biblioteca no hace falta ni el modulo ni ninguna peticion. */
  useEffect(() => {
    let off = () => {};
    let alive = true;
    import("../player/streamPrefetch.js").then(({ bindStreamPrefetch }) => {
      if (alive) off = bindStreamPrefetch(engine);
    });
    return () => {
      alive = false;
      off();
    };
  }, []);

  /* El shell Android necesita ademas la notificacion del sistema. Se carga solo
     cuando el puente existe, asi el chunk del puente no sale en escritorio ni
     en el navegador; bindAndroidMedia traduce la misma foto del motor. */
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.SpitifoAndroid?.mediaUpdate !== "function"
    ) {
      return undefined;
    }
    let off = () => {};
    let alive = true;
    import("../player/androidMedia.js").then(({ bindAndroidMedia }) => {
      if (alive) off = bindAndroidMedia(engine);
    });
    return () => {
      alive = false;
      off();
    };
  }, []);

  /* Historial de escucha: UNA vez por app. Tampoco pinta nada al arrancar, asi
     que su modulo viaja aparte y el tracker se arma cuando llega; al desmontarse
     cierra la sesion abierta con "close". */
  useEffect(() => {
    let tracker = null;
    let alive = true;
    import("../player/listens.js").then(({ createListenTracker }) => {
      if (alive) tracker = createListenTracker(engine);
    });
    return () => {
      alive = false;
      tracker?.stop();
    };
  }, []);

  /* Retomar la sesion (R2-robustez-f): si Android (o el usuario) mato la app
     mientras sonaba algo, un snapshot ligero trae la pista, la cola y la
     posicion de vuelta, en pausa y sin autoplay (engine.restore no arranca el
     audio). Solo al arrancar, y solo si no hay nada sonando ya. */
  useEffect(() => {
    if (engine.getState().track) return;
    const snap = readSnapshot();
    if (snap) engine.restore(snap.track, snap.queue, snap.index, snap.time, snap);
  }, []);

  /* La foto se guarda cada ~5 s y al ocultarse la app (la pestana pierde foco
     o Android la manda a segundo plano): es el ultimo momento seguro antes de
     que el sistema pueda matarla sin aviso. */
  useEffect(() => {
    const save = () => {
      const s = engine.getState();
      writeSnapshot(s.track, s.queue, s.time, s, engine.getOriginal());
    };
    const id = setInterval(save, 5000);
    const onHidden = () => {
      if (document.visibilityState === "hidden") save();
    };
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      clearInterval(id);
      document.removeEventListener("visibilitychange", onHidden);
    };
  }, []);

  /* Si el server no responde, el contador queda en null (consultando) en vez
     de romperse: el panel se abre vacio y el error se ve en la consola. */
  const [loader] = useState(() =>
    createLibraryLoader({
      /* Un backend viejo ignora `shape=compact` y sigue mandando `files`. */
      url: `${API}/library?shape=compact`,
      deletes: pendingDeletes.current,
      current: () => libRef.current,
      apply: (list) => {
        libRef.current = list;
        setLib(list);
      },
      /* El espejo se escribe al ocio: un JSON.stringify de miles de filas
         justo cuando Inicio pinta es un bloqueo de decenas de ms en el telefono
         (P-cold-start-7). pagehide lo adelanta si la app se cierra antes. */
      cache: (fields, rows) => {
        pendingCache.current = { fields, rows };
        cancelCacheIdle.current?.();
        cancelCacheIdle.current = afterIdle(flushLibCache);
      },
      /* Guardadas y portadas despues de la biblioteca: son las que hacen
         competencia en el primer pintado, no la lista que necesita Inicio
         (P-cold-start-3). Se piden en cada recarga: una descarga terminada
         enlaza su archivo con la guardada en el servidor. */
      after: () => {
        saved.load(true, (songs) => pendingDeletes.current.filterSaved(songs));
        art.load(true);
      },
      status: (error, code, pending, stalled, progress) => {
        setLibErr(error);
        setLibErrCode(code);
        setLibPending(pending);
        setLibProgress(progress);
        setLibStalled(stalled);
      },
    })
  );
  const loadLib = loader.load;
  useEffect(() => {
    window.addEventListener("pagehide", flushLibCache);
    return () => {
      window.removeEventListener("pagehide", flushLibCache);
      loader.reset();
      flushLibCache();
    };
  }, [flushLibCache, loader]);

  /* La biblioteca es la PRIMERA peticion del arranque: los efectos de los
     hijos corren antes que los del padre, asi que pedirla aqui (y no en un
     efecto mas abajo) es lo que la pone delante de listas y health. */
  useEffect(() => {
    loadLib();
  }, [loadLib]);
  /* Lo demas espera al ocio: ninguno de estos datos decide si Inicio pinta. */
  useEffect(() => afterIdle(loadHealth), [loadHealth]);

  /* La notificacion (y Media Session) leen track.artwork del motor. Cuando
     cambia la foto de la pista que suena, o cambia de pista, se vuelve a
     resolver: asi el aviso sigue a la portada que se ve en pantalla. */
  useEffect(() => {
    const sync = () => {
      const t = engine.getState().track;
      if (!t) return;
      const target = songTarget({ sid: t.sid, key: t.key });
      const record = target ? art.getState().byTarget.get(target) : null;
      engine.setArtwork(record ? artSrc(record, keyUrl) : null);
    };
    const offArt = art.subscribe(sync);
    const offTrack = engine.onTrackEvent(sync);
    sync();
    return () => {
      offArt();
      offTrack();
    };
  }, []);

  /* Borrado diferido: la fila desaparece en el acto y vuelve si se deshace. El
     cache de arranque NO se toca: si la app se cierra antes del commit, el
     proximo /api/library la trae de vuelta. */
  const hideKeys = useCallback((keys) => {
    const gone = new Set(keys);
    const current = libRef.current || [];
    const removedFiles = current.filter((f) => gone.has(f.key));
    const removedSongs = [...saved.getState().byId.values()].filter((s) => gone.has(s.id));
    const next = current.filter((f) => !gone.has(f.key));
    /* Solo lo que estaba a la vista: es lo que restoreFiles va a soltar. */
    pendingDeletes.current.hide([
      ...removedFiles.map((f) => f.key),
      ...removedSongs.map((s) => s.id),
    ]);
    if (removedSongs.length) saved.hide(removedSongs.map((s) => s.id));
    libRef.current = next;
    setLib(next);
    /* Las guardadas vuelven con su registro en `song`, sin otra consulta. */
    return [...removedFiles, ...removedSongs.map((s) => ({ key: s.id, song: s }))];
  }, []);
  const restoreFiles = useCallback((removed) => {
    if (!removed?.length) return;
    pendingDeletes.current.release(removed.map((r) => r.key));
    const songs = removed.filter((r) => r.song).map((r) => r.song);
    if (songs.length) saved.restore(songs);
    const files = removed.filter((r) => !r.song);
    if (!files.length) return;
    const current = libRef.current || [];
    const have = new Set(current.map((f) => f.key));
    const next = [...current, ...files.filter((f) => !have.has(f.key))];
    libRef.current = next;
    setLib(next);
  }, []);

  /* Cambiar donde vive la biblioteca cambia lo que lista /api/library y la
     etiqueta de /api/health: las dos se recargan. La lista anterior y su error
     se sueltan, para que se vea el esqueleto y no la otra biblioteca. Con
     `sameStorage` (portadas guardadas) la lista sigue a la vista. */
  const onStorageChanged = useCallback((opts) => {
    if (!opts?.sameStorage) {
      /* Lo que siga en vuelo, y el reintento, son de la anterior. */
      loader.reset();
      /* Y el espejo que esperaba al ocio: es la lista de la anterior. */
      pendingCache.current = null;
      libRef.current = null;
      setLib(null);
      setLibErr(false);
      setLibErrCode(null);
      setLibPending(false);
      setLibProgress(null);
      setLibStalled(false);
    }
    loadHealth();
    loadLib();
  }, [loader, loadHealth, loadLib]);

  /* --- "Ahora suena" -------------------------------------------------------- */

  /* Cambiar de pestana, abrir una pagina desde el menu o abrir Ajustes con
     "Ahora suena" abierta la cierra primero. Lo decide la maquina: devuelve
     true si se hizo cargo y `then` corre cuando el historial ya volvio. Si hay
     hojas encima, salen TODAS en un solo go(-n); un back suelto aterrizaria en
     la entrada muerta de la vista, sin panel que la cierre. */
  const leaveNp = useCallback((then) => npHistory.leave(then), [npHistory]);

  /* --- Navegacion: pestanas, Ajustes y la pila de paginas ------------------- */

  /* Contador que sube en cada popstate y en cada navegacion. Las acciones
     asincronas guardan el token al empezar y solo actuan si sigue igual: si el
     usuario retrocede o cierra el reproductor mientras esperan, se descartan. */
  const navGen = useRef(0);
  const bumpNav = useCallback(() => {
    navGen.current += 1;
  }, []);

  const nav = useNavController({
    leaveNp,
    warm: (tab) => tab === "discover" && warmDiscover(),
    onNavigate: bumpNav,
  });
  const locationRef = useRef(null);
  if (locationRef.current === null) {
    locationRef.current = createLocationToken({ getStack: nav.getStack, np: npHistory, gen: navGen });
  }
  const locationToken = locationRef.current;

  /* Telefono: pantalla completa ("full"). Escritorio: una columna al lado de
     las paginas ("docked"; flotando sobre Descubrir, "over"; ampliada, "wide"),
     sin historial: no es navegacion, el atras no la cierra. */
  const { activeId, visited } = nav;
  const viewId = viewKey(nav.tab, nav.stack);
  /* Suscripciones estrechas: cambiar de pestana dentro de "Ahora suena" no
     tiene que reconstruir todo el shell. App solo necesita el MODO derivado y
     los tres campos que decides abrir/cerrar; la pestana la lee NowPlaying. */
  const mode = usePanel((s) => panelMode(s, {
    key: viewId,
    discover: activeId === "discover",
    pc,
    track: hasTrack,
  }));
  const panelOpen = usePanel((s) => s.open);
  const panelAt = usePanel((s) => s.at);
  const panelWide = usePanel((s) => s.wide);
  const full = mode === "full";
  const np = mode !== "off";
  const wide = mode === "wide";

  /* La columna sabe en que vista se abrio o se amplio: al cambiar de vista, la
     ampliada vuelve a columna y lo abierto en Descubrir deja de flotar. */
  useEffect(() => {
    if (!panelOpen || panelAt === viewId) return;
    if (panelWide) panel.collapse();
    else if (panelAt === "discover") panel.show(panel.get().tab, viewId);
  }, [panelOpen, panelAt, panelWide, viewId]);

  /* El CSS aparta las paginas segun el estado de la columna (shell.css). */
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (pc && mode !== "off" && mode !== "full") root.dataset.rp = mode;
    else delete root.dataset.rp;
    return () => {
      delete root.dataset.rp;
    };
  }, [pc, mode]);

  /* `toggle` (Cola y Ficha de la barra): pulsar la pestana que se ve cierra. */
  const openNp = useCallback((page = 0, toggle = false) => {
    if (!engine.getState().track) return;
    /* "Cola" y "Ficha" de la barra abren su pestana. */
    const tab = page === 1 ? 1 : page === 2 ? 2 : 0;
    if (isPc()) {
      if (toggle && np && panel.get().tab === tab) {
        panel.close();
        return;
      }
      loadNowPlaying()
        .then(() => panel.show(tab, nav.getKey()))
        .catch(() => {});
      return;
    }
    if (!npHistory.open(nav.getStack().length)) return;
    loadNowPlaying()
      .then(() => {
        npHistory.pushNp();
        swapNowPlaying(() => panel.show(tab, nav.getKey()), true);
      })
      .catch(() => npHistory.cancelOpen());
  }, [npHistory, nav.getStack, nav.getKey, np]);

  const closeNp = useCallback((morph = true) => npHistory.close(morph), [npHistory]);

  /* «Cerrar reproductor» del menu de "Ahora suena": la hoja que hubiera encima
     y la entrada de la vista salen en un solo go. La maquina marca el retroceso
     en vuelo, descarta cualquier `then` pendiente e ignora un segundo tap. En
     escritorio (sin entrada) el menu se cierra con nav.back. */
  const closeFromMenu = useCallback(() => {
    closeDock();
    if (npHistory.closeFromMenu() === "desktop") nav.back();
  }, [npHistory, nav.back]);

  useEffect(() => {
    registerClosePlayer(closeFromMenu);
    return () => registerClosePlayer(null);
  }, [closeFromMenu]);

  /* Escape: lo mas pequeno primero. Con un menu abierto encima de "Ahora
     suena" se cierra ese; la segunda pulsacion cierra la vista. */
  const escapeNp = useCallback(() => {
    const above = npHistory.entry ? aboveNp(nav.getStack(), npHistory.depth) : false;
    const handled = npHistory.escape(above);
    if (handled === "overlay") {
      nav.back();
      return true;
    }
    if (handled) return true;
    /* Escritorio: Escape reduce la ampliada y no cierra nada mas. */
    if (panel.get().wide) {
      panel.collapse();
      return true;
    }
    return false;
  }, [npHistory, nav.back, nav.getStack]);

  const onWide = useCallback(
    (on) => (on ? panel.expand(nav.getKey()) : panel.collapse()),
    [nav.getKey]
  );

  const toggleRail = useCallback(() => collapsedSetting.set(!collapsedSetting.get()), []);
  const togglePanel = useCallback(() => (np ? closeNp() : openNp()), [np, closeNp, openNp]);
  const openHelp = useCallback(() => setHelpOpen(true), []);
  const railMenu = nav.stack.at(-1)?.type === "rlmenu" ? nav.stack.at(-1) : null;

  /* El atras (o el cierre) de "Ahora suena". Va DESPUES del popstate de
     useNav para que este ya haya sincronizado la pila cuando corre `then`.
     La decision (seguir abierta si aterrizamos en su entrada, cerrar y correr
     `then` si bajamos) vive en la maquina; aqui solo se registra el oyente. */
  useEffect(() => {
    window.addEventListener("popstate", npHistory.onPop);
    return () => window.removeEventListener("popstate", npHistory.onPop);
  }, [npHistory]);

  /* Todo popstate deja sin efecto a las navegaciones asincronas en vuelo. */
  useEffect(() => {
    window.addEventListener("popstate", bumpNav);
    return () => window.removeEventListener("popstate", bumpNav);
  }, [bumpNav]);

  /* Al cerrarla el foco vuelve a la pastilla, de donde se abrio. */
  const wasNp = useRef(false);
  useLayoutEffect(() => {
    if (wasNp.current && !np) {
      document.querySelector(".mini__txt, .lcd__cv")?.focus({ preventScroll: true });
    }
    wasNp.current = np;
  }, [np]);

  /* La barra inferior cambia de alto segun la preferencia; el CSS lo lee de
     --nav-h (body.nav-swipe). */
  useEffect(() => {
    document.body.classList.toggle("nav-swipe", phoneNav === "swipe");
    return () => document.body.classList.remove("nav-swipe");
  }, [phoneNav]);

  const changePhoneNav = useCallback((value) => {
    writePhoneNav(value);
    setPhoneNav(value);
  }, []);

  /* Swipe entre pestanas: solo en telefono, con la barra de puntos, en la raiz
     de la pestana (con una pagina abierta el gesto es de la pagina y soltaria
     la pila) y con Ajustes cerrado. Sigue al dedo con translate3d y decide al
     soltar con la MISMA aritmetica del reproductor: 35 % del ancho o 0,5 px/ms.
     Los 20 dp de cada borde se ceden al attras del sistema (Decision 1). */
  const { tab, goTab } = nav;
  const canSwipe = phoneNav === "swipe" && nav.stack.length === 0;
  useEffect(() => {
    if (!canSwipe) return undefined;
    const root = screensRef.current;
    if (!root) return undefined;
    const SWIPE_BACK_MS = 220; /* --t-swipe-back: la vuelta sin completar */
    let g = null;
    let clean = null;

    const settle = () => {
      root.style.transition = "";
      root.style.transform = "";
      clean = null;
    };

    const onDown = (e) => {
      if (isPc() || !e.isPrimary || e.pointerType === "mouse") {
        g = null;
        return;
      }
      /* El borde es el de la PANTALLA, no el de la columna con su gutter. */
      const screen = { left: 0, right: window.innerWidth };
      if (!canStartSwipe(e.target) || inSwipeEdge(e.clientX, screen)) {
        g = null;
        return;
      }
      clean?.();
      g = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        samples: [[e.clientX, e.timeStamp]],
        started: false,
        width: root.getBoundingClientRect().width || 1,
        from: TABS.indexOf(tab),
      };
    };

    const onMove = (e) => {
      if (!g || e.pointerId !== g.id) return;
      const dx = e.clientX - g.x;
      const dy = e.clientY - g.y;
      if (!g.started) {
        if (Math.hypot(dx, dy) < SLOP) return;
        if (Math.abs(dx) <= Math.abs(dy)) {
          g = null;
          return;
        }
        g.started = true;
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          /* sin captura el gesto sigue por los eventos normales */
        }
        root.style.transition = "none";
      }
      /* Pasar el primero o el ultimo modo rebota con un tercio del recorrido. */
      const edge = (g.from === 0 && dx > 0) || (g.from === TABS.length - 1 && dx < 0);
      root.style.transform = `translate3d(${edge ? dx * 0.3 : dx}px,0,0)`;
      pushSample(g.samples, e.clientX, e.timeStamp);
    };

    const onUp = (e) => {
      if (!g || e.pointerId !== g.id) return;
      const gesture = g;
      g = null;
      if (!gesture.started) return;
      /* Cancelado (pointercancel o captura perdida): vuelve a su sitio, aunque
         el dedo fuera deprisa. */
      const cancelled = e.type !== "pointerup";
      const dx = cancelled ? 0 : e.clientX - gesture.x;
      const commit = !cancelled && shouldSkip(dx, Math.abs(velocity(gesture.samples)), gesture.width);
      const to = gesture.from + (dx < 0 ? 1 : -1);
      /* La capa vuelve a su sitio ANTES del cambio: la View Transition captura
         la pestana nueva en posicion, no arrastrada. */
      root.style.transition = `transform var(--t-swipe-back) var(--ease)`;
      root.style.transform = "";
      if (commit && to >= 0 && to < TABS.length) {
        settle();
        writeSwipeHint();
        setSwipeHint(false);
        goTab(TABS[to]);
      } else {
        clean = motionAfter(settle, SWIPE_BACK_MS);
      }
    };

    root.addEventListener("pointerdown", onDown);
    root.addEventListener("pointermove", onMove);
    root.addEventListener("pointerup", onUp);
    root.addEventListener("pointercancel", onUp);
    const onLost = lostCapture(onUp);
    root.addEventListener("lostpointercapture", onLost);
    return () => {
      clean?.();
      settle();
      root.removeEventListener("pointerdown", onDown);
      root.removeEventListener("pointermove", onMove);
      root.removeEventListener("pointerup", onUp);
      root.removeEventListener("pointercancel", onUp);
      root.removeEventListener("lostpointercapture", onLost);
    };
  }, [canSwipe, tab, goTab]);

  /* Los bucles ambientales se apagan con la pestaña oculta. */
  useEffect(() => installVisibilityGuard(), []);

  /* Mantener presionada una portada abre el menu de «⋯», no el del WebView. */
  useEffect(() => bindCoverMenu(screensRef.current), []);

  /* Tirar desde arriba solo recarga donde puede llegar algo nuevo: Inicio y
     «Para ti». El WebView ya no muestra su brillo de sobre-scroll. */
  const onPull = useCallback(() => {
    if (nav.tab === "home") loadLib();
    else if (nav.tab === "discover") window.dispatchEvent(new CustomEvent("spitifo-refresh"));
  }, [nav.tab, loadLib]);
  usePullRefresh(onPull, !pc && (nav.tab === "home" || nav.tab === "discover"), screensRef);

  /* Adelanto del chunk de la pestana vecina, de Ajustes y de Descubrir cuando
     la app esta ociosa (y no antes, para no competir con la primera pintura).
     El de Descubrir va desde cualquier pestana: es el unico que trae un mapa
     que dibujar y cada milisegundo de su primera visita se nota. Solo el chunk:
     su mapa (genre-map.json) espera a que el usuario abra Descubrir. Se repite
     al cambiar de pestana: la siguiente pantalla probable cambia. */
  useEffect(() => {
    const preload = () => {
      loadSettingsView();
      loadNowPlaying();
      loadPageHost();
      loadOverlays();
      loadRowsChunk();
      MODE_LOADERS[nextGuess(tab)]?.();
      loadDiscoverView();
    };
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(preload);
      return () => window.cancelIdleCallback?.(id);
    }
    const id = setTimeout(preload, 1500);
    return () => clearTimeout(id);
  }, [tab]);

  /* Saltar a una cancion desde "Ahora suena": se abre Todas tus canciones
     (una pagina de Tu biblioteca) con la fila centrada. */
  const revealSong = useCallback(
    (key) => {
      requestReveal(key);
      nav.goTo("library", { type: "library", sort: "recent" });
    },
    [nav.goTo]
  );

  /* "Ver mas" de Buscar: Explorar la biblioteca, lo ultimo que llego primero. */
  const openLibrary = useCallback(
    () => nav.open({ type: "library", sort: "recent" }),
    [nav.open]
  );

  /* "Ver en tu biblioteca" de "Ahora suena": primero se cierra la vista y
     despues se salta a la fila. */
  const revealFromNp = useCallback(
    (key) => {
      /* La columna de escritorio no tiene entrada que cerrar: se salta ya. */
      if (!leaveNp(() => revealSong(key))) revealSong(key);
    },
    [leaveNp, revealSong]
  );

  /* El artista o el album de "Ahora suena" (npLinks.js): primero se cierra la
     vista y despues se abre la pagina, como "Ver en tu biblioteca". */
  const goFromNp = useCallback(
    (link) => {
      const go = async () => {
        if (link.sheet) {
          loadAlbumChunk();
          nav.open(link.sheet);
          return;
        }
        const label = ITEMS.find((i) => i.id === nav.tab)?.label ?? "";
        const origin = { tab: nav.tab, label };
        if (link.view) {
          if (link.view.type === "itunesartist") loadArtistChunk();
          crossGo(nav, link.view, origin);
          return;
        }
        loadArtistChunk();
        /* Solo hace falta aqui: no entra en el primer script. */
        const { resolveArtistLink } = await import("../download/artistLink.js");
        const view = await resolveArtistLink(link.name, []);
        if (view) crossGo(nav, view, origin);
        else {
          requestSearch(link.name);
          nav.goTab("search", { root: true });
        }
      };
      if (!leaveNp(go)) go();
    },
    [leaveNp, nav.open, nav.goTo, nav.goTab, nav.tab]
  );

  const libFiles = useMemo(() => lib || [], [lib]);
  const libReady = useLibReady(lib, libStalled);
  const storage = /^Google Drive/.test(health?.library) ? "Google Drive" : "este dispositivo";

  const searchPage = nav.pageOf("search");

  /* La hoja de Descargas es una entrada mas de la pila: atras, Escape y el
     atras de Android la cierran, y el foco vuelve a la pildora. */
  const queueAt = nav.stack.at(-1)?.type === "descargas" ? nav.stack.at(-1) : null;
  const openQueue = useCallback((anchor) => nav.open({ type: "descargas", anchor }), [nav.open]);
  const topEntry = nav.stack.at(-1);
  const listenAlbumAt = topEntry?.type === "albumsheet" && topEntry.from === "listen" ? topEntry : null;

  return (
    <NavContext.Provider value={nav}>
      {/* El proveedor de la biblioteca rodea las pantallas Y "Ahora suena" (los
          mosaicos de su hoja de listas); no pinta DOM propio. */}
      <ListenProvider
        files={libFiles}
        nav={nav}
        leaveNp={leaveNp}
        locationToken={locationToken}
        storage={storage}
        refresh={loadLib}
        hideKeys={hideKeys}
        restoreFiles={restoreFiles}
      >
        <QueueHooks onLibrary={loadLib} onReady={onQueueReadyPill} />
        <Suspense fallback={null}>
          <ShellExtras view={viewId} divider={pc && mode === "docked"} />
        </Suspense>
        <main className="app" inert={full}>
          {/* Un solo juego de chrome a la vez: el menu lateral y la barra de
              arriba en escritorio; la barra inferior y la pastilla, en telefono. */}
          {pc && (
            <>
              <LeftNav />
              <TopBar onHelp={openHelp} />
            </>
          )}

          <Hotkeys
            nav={nav}
            escapeNp={escapeNp}
            npOpen={full}
            wide={wide}
            pc={pc}
            onHelp={openHelp}
            onRail={toggleRail}
            onPanel={togglePanel}
          />
          {/* Mientras el servidor escanea se ve la biblioteca del espejo y este
              aviso: la primera pantalla nunca espera al escaneo. Si la carga
              falla con la lista a la vista, se queda con su salida (sin lista
              ya habla LibraryGate). */}
          <LibraryStrip
            pending={libPending}
            progress={libProgress}
            error={libErr && libReady}
            code={libErrCode}
            onRetry={async () => Boolean(await loadLib())}
            openSettings={nav.openSettings}
          />
          <div className="screens" ref={screensRef} inert={wide}>
            {visited.has("home") && (
              <Screen id="home" active={activeId === "home"}>
                <HomeScreen
                  ready={libReady}
                  error={libErr}
                  errorCode={libErrCode}
                  active={activeId === "home"}
                  onRetry={loadLib}
                  storagePath={health?.library}
                />
              </Screen>
            )}

            {visited.has("search") && (
              <Screen id="search" active={activeId === "search"}>
                {/* Con una pagina abierta (Explorar la biblioteca) Buscar se
                    esconde pero sigue montada: conserva resultados y
                    descargas. */}
                <div hidden={searchPage ? true : undefined}>
                  <SearchView
                    active={activeId === "search"}
                    health={health}
                    files={libFiles}
                    onLibraryChanged={loadLib}
                    onImportCookies={() => nav.openSettings("cookies")}
                    onOpenLibrary={openLibrary}
                  />
                </div>
                {searchPage && (
                  <Suspense fallback={null}>
                    <SearchPage view={searchPage} active={activeId === "search"} />
                  </Suspense>
                )}
              </Screen>
            )}

            {visited.has("library") && (
              <Screen id="library" active={activeId === "library"}>
                <LibraryScreen
                  ready={libReady}
                  error={libErr}
                  errorCode={libErrCode}
                  active={activeId === "library"}
                  onRetry={loadLib}
                />
              </Screen>
            )}

            {visited.has("discover") && (
              <Screen id="discover" active={activeId === "discover"}>
                <DiscoverView
                  active={activeId === "discover"}
                  onOpenDownload={() => nav.goTab("search", { root: true })}
                />
              </Screen>
            )}

            {visited.has("settings") && (
              <Screen id="settings" active={activeId === "settings"}>
                <SettingsView
                  active={activeId === "settings"}
                  focus={nav.settings?.focus ?? null}
                  onClose={nav.back}
                  onChanged={onStorageChanged}
                  phoneNav={phoneNav}
                  onPhoneNav={changePhoneNav}
                />
              </Screen>
            )}
          </div>

          {/* Sobre el reproductor, en cualquier modo: la cola sigue contando
              aunque Buscar este oculta. Solo se monta cuando el espejo llega. */}
          {queueReady && (
            <Suspense fallback={null}>
              <QueuePill onOpen={openQueue} />
            </Suspense>
          )}

          {/* Fuera de las pantallas: Buscar puede estar oculta con la descarga en
              marcha. En escritorio las tarjetas van en el menu lateral. */}
          {pc ? <PlayerBar onOpen={openNp} npOpen={false} /> : (
            <>
              <Suspense fallback={null}>
                <ProgressStack />
              </Suspense>
              <MiniPlayer onOpen={openNp} npOpen={full} />
            </>
          )}
          {/* Montado una sola vez: es el dueno del <video> y por eso la
              reproduccion no se corta al cambiar de pestana. */}
          <Suspense fallback={null}>
            <VideoHost />
          </Suspense>

          {!pc &&
            (phoneNav === "tabs" ? (
              <TabBar tab={nav.activeId} onTab={nav.goTab} />
            ) : (
              <>
                {swipeHint && <p className="swipe-hint">Desliza para cambiar de modo</p>}
                <SwipeDots tab={nav.activeId} onTab={nav.goTab} />
              </>
            ))}
        </main>
        <StripAnnounce full={full} pending={libPending} error={libErr && libReady} code={libErrCode} />
        {/* Fuera de <main>: este se vuelve inerte mientras la vista esta a pantalla
            completa. */}
        {np && NowPlaying && (
            <NowPlaying mode={mode} onClose={closeNp} onReveal={revealFromNp} onWide={onWide} onGo={goFromNp} />
          )}
        {queueAt && (
          <Suspense fallback={null}>
            <QueueSheet anchor={queueAt.anchor} onClose={nav.back} />
          </Suspense>
        )}
        {listenAlbumAt?.album && (
          <Suspense fallback={null}>
            <ListenAlbumSheet
              key={`a${listenAlbumAt.id}`}
              album={listenAlbumAt.album}
              anchor={listenAlbumAt.anchor}
              onClose={nav.back}
            />
          </Suspense>
        )}
        {railMenu && (
          <Suspense fallback={null}>
            <RailListMenu
              name={railMenu.name}
              anchor={railMenu.anchor}
              point={railMenu.point}
              onClose={nav.back}
              onPick={(kind) => {
                nav.back();
                if (kind === "rename") nav.goTo("library", { type: "list", id: railMenu.key, naming: true });
                else if (kind === "delete") playlists.remove(railMenu.key);
              }}
            />
          </Suspense>
        )}
        {helpOpen && <ShortcutsSheet onClose={() => setHelpOpen(false)} />}
      </ListenProvider>
    </NavContext.Provider>
  );
}
