import { Fragment, memo, useEffect, useRef } from "react";
import { cx, initial } from "../shared/ui.jsx";
import { API, keyUrl } from "../shared/api.js";
import { PREPARE_TTL_MS, addBoundedSet, askOnce } from "../shared/bounded.js";
import { onMobileData, streamQualityParam } from "../settings/playbackSettings.js";
import { clock } from "../shared/format.js";
import { coverTone, toneClass, toneVars } from "../shared/cover.js";
import { VerdictPill } from "../shared/Verdict.jsx";
import { engine } from "../player/engine.js";
import { useEngine } from "../player/useEngine.js";
import { useOnline } from "../shared/online.js";
import { Icon } from "./icons.jsx";
import { checkOf, rowPill } from "./fileCheck.js";
import { rowArt } from "./library.js";
import { SEARCHING_SOURCE, rowState } from "./offline.js";
import { imports } from "../import/importStore.js";
import { requestSearch } from "../download/searchRequest.js";
import { useNav } from "../app/useNav.js";
import { useShow } from "./Notice.jsx";
import { useArtRecord } from "./art.js";
import { songTarget } from "./artLogic.js";
import { selection, useSelected, useSelecting } from "../app/selection.js";
import { isPc } from "../shared/viewport.js";

/* ---------------------------------------------------------------------------
   FILAS DE ESCUCHAR

   Las filas son vistas del motor, igual que el mini-reproductor: preguntan
   "soy la actual?" y "estoy sonando?" (booleanos, ver useEngine.js) y nunca
   leen la foto entera, porque con la lista montada el motor emite cuatro veces
   por segundo.
   ------------------------------------------------------------------------- */

/* La inicial vive en shared/ui.jsx: la portada del reproductor la usa en el
   shell y rows.jsx viaja en su propio chunk (ver rowsChunk.js). */
export { initial };

/* «12 nov», y con el año si no es el actual. `added`: segundos. */
const addedOn = (seconds) => {
  if (!(seconds > 0)) return "";
  const d = new Date(seconds * 1000);
  return d.toLocaleDateString("es", {
    day: "numeric", month: "short", ...(d.getFullYear() !== new Date().getFullYear() && { year: "numeric" }),
  });
};

/* Ecualizador de la fila actual: quieto mientras no suena (ver listen.css). */
export const Bars = ({ on }) => (
  <span className="eq" aria-hidden="true" data-on={on ? "" : undefined}>
    <i />
    <i />
    <i />
  </span>
);

/* Un nombre pulsable de una fila (aqui y en los resultados de Buscar): enlace
   con raton y teclado que nunca reproduce, ni con doble clic. */
export const linkProps = (kind, name, go, cls) => {
  const run = (e) => {
    if (e.type === "keydown" && e.key !== "Enter" && e.key !== " ") return;
    e.stopPropagation();
    e.preventDefault();
    go(e);
  };
  const label = `Ir al ${kind} ${name}`;
  return {
    role: "link",
    tabIndex: 0,
    className: cx("srow__link", cls),
    "aria-label": label,
    title: label,
    onClick: run,
    onKeyDown: run,
    onDoubleClick: (e) => e.stopPropagation(),
  };
};

/* Piezas que comparten SongRow y QueueRow (y Thumb, en Buscar): el asa de
   arrastre, el boton de quitar, el texto de dos lineas, la caja de la
   portada y la imagen miniatura. Una sola copia de cada una. */
const Grip = ({ label, handleRef, handleProps }) => (
  <button type="button" ref={handleRef} className="qrow__grip" title="Arrastra para reordenar" data-no-swipe=""
    aria-label={`Mover ${label}. Usa las flechas para subir o bajar`} {...handleProps}>
    <Icon name="DotsSixVertical" size="md" />
  </button>
);
const RemoveBtn = ({ label, title, onClick }) => (
  <button type="button" className="srow__more" aria-label={label} title={title} onClick={onClick}>
    <Icon name="X" size="md" />
  </button>
);
const RowTxt = ({ title, hidden, children }) => (
  <span className="srow__txt">
    <span className="srow__t" aria-hidden={hidden}>{title}</span>
    {children}
  </span>
);
const ArtBox = ({ tone, hidden, children }) => (
  <span className={cx("art", toneClass(tone))} style={toneVars(tone)} aria-hidden={hidden}>{children}</span>
);
export const RowImg = ({ src, w, h, cls, prio, onError }) => (
  <img className={cls} src={src} alt="" width={w} height={h} loading="lazy" decoding="async"
    fetchpriority={prio} onError={onError} />
);

/* Miniaturas que dieron error: una fila que se vuelve a montar (lista
   virtual) no reintenta un 404. Acotado: una sesion larga con muchas
   portadas caidas no puede crecer sin limite; la mas vieja se desaloja y, en
   el peor caso, esa fila reintenta una vez mas. */
const BAD_ART_CAP = 200;
const BAD_ART = new Set();

/* ---------------------------------------------------------------------------
   FILA VISIBLE, STREAM LISTO (T87)

   En el telefono no hay hover: la fila que entra en pantalla deja su stream
   preparado antes del toque, asi un toque sin puntero previo suena al
   instante en vez de esperar la resolucion. Un solo IntersectionObserver
   para todas las filas y una puerta global para todos los prepares que
   salen de las filas: a lo sumo 2 en vuelo y 60 arranques por minuto en
   toda la sesion (el backend rechaza con 429 cuando sus huecos de warm
   estan llenos). Lo que no pasa la puerta no se marca: el toque o la
   intencion del puntero lo preparan despues. En datos moviles o con
   Save-Data no se prepara nada.
   ------------------------------------------------------------------------- */
const prepMarks = new Map();
const prepStarts = [];
let prepFlying = 0;

export function prepareVisibleStream(url) {
  if (!url || onMobileData() || globalThis.navigator?.connection?.saveData) return;
  const now = Date.now();
  while (prepStarts.length && prepStarts[0] <= now - 60_000) prepStarts.shift();
  if (prepFlying >= 2 || prepStarts.length >= 60) return;
  const level = streamQualityParam();
  const body = JSON.stringify({ url, quality: level === "auto" ? undefined : level });
  const send = () => {
    prepFlying += 1;
    prepStarts.push(Date.now());
    let r;
    try {
      r = fetch(`${API}/stream/prepare`, { method: "POST", body });
    } catch (e) {
      prepFlying -= 1;
      throw e;
    }
    return Promise.resolve(r).finally(() => { prepFlying -= 1; });
  };
  askOnce(prepMarks, body, send, PREPARE_TTL_MS, 200);
}

let visObserver = null;
const visQueue = [];
let visRaf = 0;

/* Una fila por cuadro: la tanda que entra de golpe no se dispara entera en
   el mismo instante contra la puerta. La URL viaja en el dataset de la
   fila (`data-stream-url`), que pone el hook al observarla. */
function drainVisible() {
  visRaf = 0;
  const el = visQueue.shift();
  /* Una importada pendiente (T115) pide que se complete antes que las demás. */
  if (el?.dataset.importId) imports.prioritize([el.dataset.importId], true);
  else if (el) prepareVisibleStream(el.dataset.streamUrl);
  if (visQueue.length) visRaf = requestAnimationFrame(drainVisible);
}

export function watchVisible(el) {
  if (!el || typeof IntersectionObserver === "undefined") return () => {};
  visObserver ??= new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      visObserver.unobserve(en.target);
      visQueue.push(en.target);
    }
    if (visQueue.length && !visRaf) visRaf = requestAnimationFrame(drainVisible);
  }, { rootMargin: "200px" });
  visObserver.observe(el);
  return () => visObserver?.unobserve(el);
}

/* La fila se adjunta con el ref devuelto; cuando se ve, su stream queda
   preparado antes del toque. Sin URL (no va a sonar en streaming) no mira. */
export function useVisibleStream(url, importId = null) {
  const ref = useRef(null);
  useEffect(() => {
    const el = ref.current;
    if ((!url && !importId) || !el) return undefined;
    if (importId) el.dataset.importId = importId;
    else el.dataset.streamUrl = url;
    return watchVisible(el);
  }, [url, importId]);
  return ref;
}

/* «Buscar a mano» de una importada sin encontrar. Componente aparte: solo él
   lee la navegación, así las filas (memo) no se repintan al navegar. */
function HandSearch({ title, artist }) {
  const nav = useNav();
  return (
    <button type="button" className="srow__hand" aria-label={`Buscar a mano ${title}`}
      onClick={() => {
        requestSearch(`${artist || ""} ${title || ""}`.trim());
        nav.goTab("search", { root: true });
      }}>
      Buscar a mano
    </button>
  );
}

/* Una importada sigue pendiente mientras le falten datos o fuente. */
const importPending = (entry) => {
  const imp = entry.song?.imp;
  return Boolean(imp) && (imp.meta === "pending" || (imp.src === "pending" && !imp.stream));
};

/* Sin `onMenu` la fila no lleva boton de opciones (la reusa Buscar); con el, lo
   abre y cierra ListenProvider (un menu en la pila de navegacion), asi que la
   fila no sabe si hay uno abierto y abrirlo no la repinta. `rank`
   pone el numero de puesto delante (los rankings), `sub` cambia la segunda
   linea (por defecto artista y album). La pastilla de veredicto sale de la
   propia fila (`entry`, estable, asi sigue siendo memo): en el telefono solo
   cuando algo no esta bien y, con `all` (un booleano), siempre que haya registro.
   `table` (escritorio) reparte la fila en celdas, alineadas con el encabezado
   de su tabla: puesto, titulo, album, duracion y menu; con "lib", titulo,
   artista, album, verificacion, duracion y menu.

   Las paginas de un album, un artista o una lista llevan `num` (el numero de
   pista en vez de la portada; en la fila que suena, el ecualizador). `table`
   "trk" (# titulo duracion menu) y "lst" (asa # titulo duracion quitar menu).
   Las listas pasan ademas `drag` ({ transform, dragging, handleRef, handleProps },
   las del arrastre de useDragSort: esas filas no son memo, son pocas) y
   `onRemove(entry)`. `from` es el origen de la cola ("album:X", "library:"...):
   una cadena, para que la fila siga siendo memo. `visible` lo pasa una seccion
   que solo ensena las primeras filas de `list` (la cola): Mayus+clic no sale de
   ellas. Ambos identifican ademas la lista de la seleccion. */
const READING = "leyendo…";
export const SongRow = memo(function SongRow({
  entry,
  list,
  enter,
  onPlay,
  onMenu,
  onRemove,
  onEntity,
  rank,
  num,
  sub,
  all,
  table,
  drag,
  from,
  visible,
}) {
  const { key, title, artist, album } = entry;
  const selected = useSelected(key);
  /* Con «Seleccionar» encendido la fila entera marca: sin enlaces ni, en el
     telefono, los botones que le quitan sitio al nombre. */
  const selecting = useSelecting();
  const pick = () => selection.toggle(entry, from ?? visible ?? list);
  if (selecting) onEntity = undefined;
  const lean = selecting && !table;
  const pc = isPc();
  const online = useOnline();
  const show = useShow();
  const state = rowState(entry, online);
  /* Guardada sin archivo: la clave es el id. Guardada con archivo: la fila
     sigue teniendo la clave del archivo, pero suena con el id. Las dos
     coinciden en `sid`. */
  const mine = (t) => t?.key === key || Boolean(entry.sid && (t?.sid === entry.sid || t?.sid === key));
  const isCurrent = useEngine((s) => mine(s.track));
  const playing = useEngine((s) => mine(s.track) && s.playing);
  /* Una importada sin fuente que acaba de tocarse: el backend la busca en ese
     momento y la fila lo dice mientras tanto. */
  const looking = useEngine((s) => mine(s.track) && s.buffering && !s.playing)
    && entry.song?.imp?.src === "pending" && !entry.song.imp.stream;
  const video = entry.kind === "video";
  /* Guardada sin archivo que suena en streaming: al verse, su stream queda
     preparado, asi el toque en el telefono suena sin esperar la red. */
  const impVideo = entry.song?.imp?.stream?.startsWith("yt:") ? entry.song.imp.stream.slice(3) : null;
  const visRef = useVisibleStream(
    !entry.downloaded && (entry.sid?.startsWith("yt:") || impVideo)
      ? `https://www.youtube.com/watch?v=${impVideo || entry.song?.source_id || entry.sid.slice(3)}`
      : null,
    !entry.downloaded && importPending(entry) ? entry.sid : null
  );


  const lib = table === "lib";
  /* Tabla de pagina: sin portada ni album. */
  const page = typeof table === "string" && !lib;
  /* Las tablas de canciones llevan la columna Verificacion (siempre, con
     «Coincide»); fuera de ellas, la pastilla va antes de la duracion. */
  const checked = lib || page;
  const pill = checked || all ? checkOf(entry) : rowPill(entry);
  /* Primer escaneo: sin etiquetas leidas aun (titulo y artista salen del
     nombre), sin duracion y con la portada gris. Se puede reproducir ya. */
  const wait = entry.unread;
  const meta = lib ? "" : state.missing ? `No encontrada · ${artist}`
    : looking ? SEARCHING_SOURCE
    : wait ? `${artist} · ${READING}` : sub ?? (album ? `${artist} · ${album}` : artist);
  /* Los nombres de la fila son enlaces a una sola pagina por entidad. */
  const entityLink = (kind, name, cls) => linkProps(kind, name, () => onEntity?.(kind, name), cls);
  /* Con enlaces, el boton que reproduce es hermano de lo visible y lo cubre
     (listen.css): un enlace nunca va dentro de un boton. */
  const linked = Boolean(!lib && !sub && onEntity && (artist || album));
  const Box = linked ? "div" : Fragment;
  /* La portada queda sobre el boton (longPress.js necesita que el toque caiga
     en la imagen): su clic se le pasa, con las teclas que llevara. */
  const coverClick = (e) => {
    if (e.target.closest(".art")) e.currentTarget.firstChild.dispatchEvent(new MouseEvent("click", e));
  };
  /* Celda de una tabla de PC. */
  const cell = (kind, name, cls = "srow__c") => (
    <span {...(onEntity && name ? entityLink(kind, name, cls) : { className: cls })}>{name}</span>
  );
  const videoTag = video && (
    <span className="tag">{entry.hasAudio ? "Vídeo" : "Vídeo sin audio"}</span>
  );
  /* Fuera de las tablas de PC, solo el icono: el texto no dejaba ver el
     artista (F7). Los lectores de pantalla lo siguen leyendo. */
  const here = !video && entry.downloaded && (
    <span className="here">
      <Icon name="ArrowCircleDown:fill" size="sm" />
      {table ? "En este dispositivo" : <span className="sr-only">En este dispositivo</span>}
    </span>
  );
  const metaNode = (
    <>
      {here}
      {videoTag}
      {!lib && !sub && onEntity && !state.missing && !looking && (meta || video) ? (
        <>
          {artist && <span {...entityLink("artista", artist)}>{artist}</span>}
          {artist && album && <span aria-hidden="true"> · </span>}
          {album && <span {...entityLink("álbum", album)}>{album}</span>}
          {wait && ` · ${READING}`}
        </>
      ) : (
        meta
      )}
    </>
  );
  const tone = coverTone(artist, album);
  const dur = wait ? "–:––" : entry.duration ? clock(Math.round(entry.duration)) : null;
  const artRec = useArtRecord(songTarget(entry));
  const src = rowArt(entry, keyUrl, true, artRec);
  const img = src && !BAD_ART.has(src);
  const bars = () => <Bars on={playing} />;
  const mainEl = (e) => e.currentTarget.querySelector(".srow__main") || e.currentTarget;
  const rankCell = rank != null && (
    <span className={cx("srow__rank", rank <= 3 && "is-top")} aria-hidden="true">
      {rank}
    </span>
  );

  const numCell = num != null && (
    <span className="srow__n" aria-hidden="true">
      {isCurrent ? bars() : num}
    </span>
  );

  /* Segundo punto de entrada del menu: clic derecho en la fila y Shift+F10 /
     tecla Menú sobre la fila enfocada. El botón ⋯ sigue ahí para descubrirlo. */
  const openRowMenu = (x, y, el) => {
    if (onMenu) onMenu(key, el, "menu", { point: { x, y } });
  };
  const onContext = (e) => {
    if (!onMenu) return;
    e.preventDefault();
    const el = mainEl(e);
    openRowMenu(e.clientX, e.clientY, el);
  };
  const onRowKey = (e) => {
    if (!onMenu) return;
    if ((e.key === "F10" && e.shiftKey) || e.key === "ContextMenu") {
      e.preventDefault();
      const el = mainEl(e);
      const r = el.getBoundingClientRect();
      openRowMenu(r.left + 24, r.bottom, el);
    }
  };

  /* Lo que se ve de la fila: dentro del boton o, con enlaces, a su lado. */
  const body = (
    <>
      {!table && (rankCell || numCell)}
      {num == null && (
        <ArtBox tone={tone} hidden={linked || undefined}>
          {isCurrent && !img ? bars() : initial(artist)}
          {img && (
            <RowImg src={src} w="48" h="48" cls="art__img" prio="low"
              onError={(e) => {
                addBoundedSet(BAD_ART, src, BAD_ART_CAP);
                e.currentTarget.hidden = true;
              }} />
          )}
          {isCurrent && img && (
            <span className="cv__now">{bars()}</span>
          )}
        </ArtBox>
      )}
      <RowTxt title={title} hidden={linked || undefined}>
        {(video || meta || here) && <span className="srow__m">{metaNode}</span>}
      </RowTxt>
      {!table && pill && <VerdictPill v={pill} />}
      {/* La duración tiene su propia columna aunque la fila lleve número de
          pista: en teléfono antes no se veía (U7). */}
      {!table && dur && <span className="srow__d">{dur}</span>}
    </>
  );

  return (
    <div
      ref={visRef}
      className={cx(
        "srow",
        table && "srow--t",
        lib && "srow--lib",
        wait && "is-wait",
        page && `srow--${table}`,
        num != null && "srow--n",
        drag && "qrow",
        isCurrent && "is-current",
        selected && "is-selected",
        drag?.dragging && "is-drag",
        state.blocked && "is-locked",
        state.missing && "srow--miss",
        enter != null && "is-in",
        selecting && "srow--selecting"
      )}
      style={enter != null || drag?.transform ? { "--i": enter, transform: drag?.transform } : undefined}
      data-song-key={key}
      data-song-title={title}
      draggable={pc && !drag}
      onDragStart={(e) => {
        e.dataTransfer?.setData(
          "application/x-spitifo-song",
          JSON.stringify({
            key, title, artist, album, sid: entry.sid, song: entry.song || null,
            /* Una fila elegida se lleva a las demas, en el orden de la lista.
               Las de Buscar sin guardar (`result`) no viajan: su clave `r:…`
               no es de la biblioteca y tumbaría la tanda entera al soltar. */
            keys: selected
              ? selection.inOrder(visible ?? list ?? []).filter((e) => !e.result).map((e) => e.key)
              : entry.result ? [] : [key],
          })
        );
        if (e.dataTransfer) e.dataTransfer.effectAllowed = "copy";
      }}
      onContextMenu={onContext}
      onKeyDown={onRowKey}
      onClick={selecting ? (e) => e.target.closest("button, input") || pick() : undefined}
      onDoubleClick={(e) => {
        /* Dos clics seguidos con teclas de seleccion no piden reproducir. */
        if (selecting || e.ctrlKey || e.metaKey || e.shiftKey) return;
        if (!isCurrent && !state.blocked) onPlay(entry, undefined, list, from);
      }}
    >
      {drag && !lean && <Grip label={title} handleRef={drag.handleRef} handleProps={drag.handleProps} />}
      {selecting && (
        <span className="srow__sel">
          <input type="checkbox" checked={selected} aria-label={`Seleccionar ${title}`} onChange={pick} />
        </span>
      )}
      {table && (rankCell || numCell)}
      <Box className="srow__body" onClick={coverClick}>
      <button
        type="button"
        className="srow__main"
        /* La eleccion va en el nombre: la fila no es option ni row (lleva
           botones y enlaces dentro), asi que aria-selected no se anunciaria. */
        aria-label={`${
          selecting ? `${selected ? "Deseleccionar" : "Seleccionar"} ${title}, ${artist}`
            : state.blocked ? state.label
            : video
              ? `Abrir el vídeo ${title}`
              : `${playing ? "Pausar" : "Reproducir"} ${title}, ${artist}${entry.downloaded ? ", descargada" : ""}`
        }${selected ? ", seleccionada" : ""}`}
        aria-disabled={state.blocked && !selecting ? "true" : undefined}
        onClick={(e) => {
          const mod = e.ctrlKey || e.metaKey;
          if (mod || e.shiftKey) {
            e.preventDefault();
            if (e.shiftKey) selection.range(visible ?? list, key, { id: from ?? visible ?? list, add: mod });
            else pick();
            return;
          }
          if (selecting) return pick();
          /* El segundo clic de un doble clic no debe pausar lo que el primero
             acaba de poner a sonar. */
          if (e.detail > 1) return;
          selection.clear();
          if (state.blocked) {
            show?.(state.notice);
            return;
          }
          isCurrent ? engine.toggle() : onPlay(entry, e.currentTarget, list, from);
        }}
      >
        {!linked && body}
      </button>
      {linked && body}
      </Box>
      {lib && cell("artista", artist)}
      {table && table !== "alb" && (wait ? <span className="srow__c">{READING}</span> : cell("álbum", album, cx("srow__c", lib && "c-alb")))}
      {page && <span className="srow__c c-add">{addedOn(entry.added)}</span>}
      {checked && <span className="srow__v c-ver">{pill && <VerdictPill v={pill} />}</span>}
      {table && <span className="srow__c srow__d">{dur}</span>}
      {state.missing && !lean && (
        <HandSearch title={title} artist={artist} />
      )}
      {onRemove && !lean && (
        <RemoveBtn label={`Quitar ${title} de la lista`} title="Quitar de la lista" onClick={() => onRemove(entry)} />
      )}
      {lean ? null : !video && onMenu ? (
        <button
          type="button"
          className="srow__more"
          aria-label={`Más opciones de ${title}`}
          title="Más opciones"
          aria-haspopup="menu"
          onClick={(e) => onMenu(key, e.currentTarget)}
        >
          <Icon name="DotsThree" size="md" />
        </button>
      ) : (
        table && <span />
      )}
    </div>
  );
});

/* Encabezado (sin orden) de una tabla de canciones: las mismas columnas que
   sus filas. `lib` (titulo, artista, album...) o, sin ella, la del ranking;
   `sticky` lo deja pegado bajo la barra de arriba. */
export const Thead = ({ lib, kind, sticky }) => (
  <div className={cx("thd", sticky && "thd--s", lib && "thd--lib", kind && `thd--${kind}`)} aria-hidden="true">
    {kind === "lst" && <span />}
    {kind ? <span className="ra">#</span> : !lib && <span />}
    <span>Título</span>
    {lib && <span>Artista</span>}
    {!kind && <span>Álbum</span>}
    {(lib || kind) && <span>Verificación</span>}
    <span className="ra">Duración</span>
    {kind === "lst" && <span />}
    <span />
  </div>
);

/* Fila de la cola. `now` = la que suena (sin asa ni quitar). `pos` es su
   posicion en la cola del motor, no en la lista visible. `transform` lo pone
   QueueList mientras se arrastra. */
export function QueueRow({
  track,
  pos,
  now,
  enter,
  transform,
  dragging,
  handleRef,
  handleProps,
  onRemove,
}) {
  const playing = useEngine((s) => now && s.playing);
  /* El color y la portada son los de su fila en la biblioteca. */
  const [by, on] = (track.meta || track.title || "").split(" · ");
  const art = track.artwork && !BAD_ART.has(track.artwork) && track.artwork;

  return (
    <div
      className={cx(
        "srow qrow",
        now && "is-current",
        dragging && "is-drag",
        enter != null && "is-in"
      )}
      style={{ "--i": enter, transform }}
    >
      {!now && <Grip label={track.title} handleRef={handleRef} handleProps={handleProps} />}
      <button
        type="button"
        className="srow__main"
        aria-label={
          now
            ? `${playing ? "Pausar" : "Reproducir"} ${track.title}`
            : `Reproducir ahora ${track.title}`
        }
        onClick={() => (now ? engine.toggle() : engine.playAt(pos))}
      >
        <ArtBox tone={coverTone(by, on)}>
          {now && !art ? <Bars on={playing} /> : initial(by)}
          {art && (
            <RowImg src={art} w="48" h="48" cls="art__img" prio="low"
              onError={(e) => {
                addBoundedSet(BAD_ART, art, BAD_ART_CAP);
                e.currentTarget.hidden = true;
              }} />
          )}
          {now && art && <span className="cv__now"><Bars on={playing} /></span>}
        </ArtBox>
        <RowTxt title={track.title}><span className="srow__m">{track.meta}</span></RowTxt>
      </button>
      {!now && <RemoveBtn label={`Quitar ${track.title} de la cola`} title="Quitar de la cola" onClick={() => onRemove(pos)} />}
    </div>
  );
}
