import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { cx } from "../shared/ui.jsx";
import { coverTone } from "../shared/cover.js";
import { Cover } from "../listen/cards.jsx";
import { useListen } from "../listen/ListenProvider.jsx";
import { useList } from "../made/lists.js";
import { playSongs } from "../made/play.js";
import { cap, genreMeta, sourceOf } from "../made/meta.js";
import { Icon } from "./icons.jsx";
import { genreVar } from "./GenreArt.jsx";
import { nearGenres } from "./constellation.js";
import { related } from "./map.js";
import { createMapCanvas } from "./mapCanvas.js";
import GenreField from "./GenreField.jsx";
import { mapSpot } from "./spots.js";

/* Por debajo de este ancho la ficha del genero es una hoja al pie. */
const NARROW = 560;
/* La ficha a la derecha: 380 px y su aire. */
const CARD_ROOM = 404;
const SONGS = 5;

/* La ficha de la derecha tapa parte del lienzo: la camara lo respeta. */
const room = (i, narrow) => ({ right: i >= 0 && !narrow ? CARD_ROOM : 0 });

/* Lo que flota sobre el lienzo, en sus pixeles. */
const floats = (root) => {
  const o = root.getBoundingClientRect();
  return [...root.querySelectorAll(".gmap__top > *, .gmap__zoom, .gmap__coach, .gcard")].map((el) => {
    const r = el.getBoundingClientRect();
    return [r.left - o.left, r.top - o.top, r.right - o.left, r.bottom - o.top];
  });
};

const META = {
  ready: genreMeta,
  loading: () => "Buscando canciones…",
  building: () => "Buscando canciones…",
  empty: () => "Sin canciones",
  offline: () => "Sin conexión",
};

/* La ficha de un genero: cuantas canciones tiene, a que se parece y como
   entrar. En ancho ensena ademas las cinco primeras. */
function GenreCard({ data, i, narrow, active, onGo, onOpen, onFlip, onClose }) {
  const { model, show } = useListen();
  const name = data.names[i];
  const state = useList(`genre:${name}`, active);
  const songs = narrow ? [] : state.songs.slice(0, SONGS);
  return (
    <section className={cx("gcard", narrow && "gcard--sheet")} aria-label={`Género: ${name}`} style={genreVar(data, i)}>
      <div className="gcard__t">
        <i aria-hidden="true" />
        <h2>{cap(name)}</h2>
        <button type="button" className="mib" aria-label="Cerrar" onClick={onClose}><Icon name="X" size="md" /></button>
      </div>
      <p className="gcard__s" role="status">{META[state.status]?.(state) ?? "No se pudieron cargar las canciones."}</p>
      {songs.length > 0 && (
        <ul className="gcard__l">
          {songs.map((t, n) => (
            <li key={t.source_id ?? n}>
              <button type="button" className="gcard__song" aria-label={`Reproducir ${t.title}, ${t.artist}`}
                onClick={() => playSongs(state.songs, { at: n, source: sourceOf(cap(name)), lib: model, show })}>
                <Cover size={44} tone={coverTone(t.artist, t.album)} label={t.artist} src={t.artwork_url} />
                <span><b>{t.title}</b><small>{t.artist}</small></span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="gcard__near" role="group" aria-label="Géneros cercanos">
        {nearGenres(data, i).map((j) => (
          <button key={j} type="button" className="chip mgchip" style={genreVar(data, j)} onClick={() => onGo(j)}>
            <i aria-hidden="true" />{cap(data.names[j])}
          </button>
        ))}
      </div>
      <div className="gcard__a">
        <button type="button" className="btn btn--acc" onClick={() => onOpen(name)}>Ver canciones</button>
        <button type="button" className="btn btn--ghost" disabled={state.status === "empty"} onClick={() => onFlip(name)}><Icon name="Cards" size="md" />Pasar avances</button>
      </div>
    </section>
  );
}

/* El mapa: lienzo, buscador, zoom y la ficha del genero elegido. `highlight`:
   Set con los generos propios, que llevan un anillo. La camara y el elegido se
   guardan en spots.js: volver de una lista o girar el telefono no los pierde. */
export default function GenreMap({ data, highlight, active, back, onOpen, onFlip }) {
  const rootRef = useRef(null);
  const viewRef = useRef(null);
  const canvasRef = useRef(null);
  const engineRef = useRef(null);
  const narrowRef = useRef(true);
  const [sel, setSel] = useState(mapSpot.sel);
  const [narrow, setNarrow] = useState(true);
  const id = useId();

  /* `how`: "fly" vuela al genero; "tap" solo lo sube si la hoja lo taparia. */
  const choose = useCallback((i, how) => {
    mapSpot.sel = i;
    setSel(i);
    const map = engineRef.current;
    if (!map) return;
    map.setSelected(i);
    map.setObstacle(room(i, narrowRef.current));
    if (i < 0) return;
    if (how === "fly" || !narrowRef.current) map.flyTo(i);
    else map.reveal(i);
  }, []);

  /* Layout: el primer cuadro del mapa sale en el mismo pintado que la pagina. */
  useLayoutEffect(() => {
    const root = rootRef.current;
    const map = createMapCanvas({
      canvas: canvasRef.current,
      host: root,
      data,
      onPick: (i) => choose(i, "tap"),
      start: mapSpot.camera,
    });
    engineRef.current = map;
    map.setHighlight(highlight);
    map.setSelected(mapSpot.sel);
    let last = "";
    const measure = (w, h) => {
      /* Oculta (display:none) o sin cambios: nada que dibujar. */
      if (!w || !h || last === `${w}x${h}`) return;
      last = `${w}x${h}`;
      narrowRef.current = w < NARROW;
      map.setNarrow(narrowRef.current);
      map.setObstacle(room(mapSpot.sel, narrowRef.current));
      map.setAvoid(floats(root));
      map.resize(w, h, Math.min(window.devicePixelRatio || 1, 2));
      setNarrow(narrowRef.current);
    };
    measure(root.clientWidth, root.clientHeight);
    const ro = new ResizeObserver(([{ contentRect: r }]) => measure(r.width, r.height));
    ro.observe(root);

    /* El tema vive en data-theme de <html>. */
    const mo = new MutationObserver(() => map.refreshTheme());
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    /* El lienzo no pide las fuentes de las etiquetas: sin esto mide con otra. */
    let alive = true;
    map.loadFonts().then(() => alive && map.refreshTheme(), () => {});

    return () => {
      alive = false;
      ro.disconnect();
      mo.disconnect();
      mapSpot.camera = map.camera();
      map.destroy();
      engineRef.current = null;
    };
    // `highlight` se aplica en su propio efecto.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, choose]);

  useEffect(() => {
    engineRef.current?.setHighlight(highlight);
  }, [highlight, data]);

  useLayoutEffect(() => {
    const root = rootRef.current;
    const measure = () => engineRef.current?.setAvoid(floats(root));
    measure();
    /* La ficha crece al llegar sus canciones. */
    const card = root.querySelector(".gcard");
    if (!card) return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(card);
    return () => ro.disconnect();
  }, [sel, narrow]);

  const close = () => {
    choose(-1);
    viewRef.current?.focus({ preventScroll: true });
  };
  const near = sel >= 0 ? related(data, sel).length : 0;

  return (
    <div
      className={cx("gmap", !narrow && "gmap--wide")}
      data-no-swipe
      ref={rootRef}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || sel < 0 || e.defaultPrevented) return;
        e.preventDefault();
        e.stopPropagation();
        close();
      }}
    >
      {/* El foco del teclado vive aca: flechas mueven, +/- acercan, 0 encuadra. */}
      <div
        className="gmap__view"
        ref={viewRef}
        tabIndex={0}
        role="group"
        aria-label="Mapa de géneros"
        aria-describedby={id}
        onKeyDown={(e) => engineRef.current?.key(e.nativeEvent ?? e) && e.preventDefault()}
      >
        <canvas ref={canvasRef} role="img" aria-label="Mapa de géneros" />
      </div>
      <p className="sr-only" id={id}>Flechas: mover. Más y menos: acercar y alejar. Cero: ver todo el mapa.</p>

      <div className="gmap__top">
        {back}
        <GenreField data={data} placeholder="Buscar un género" className="gf--float" onPick={(i) => choose(i, "fly")} />
      </div>

      <div className="gmap__zoom" role="group" aria-label="Zoom del mapa">
        {[
          ["Acercar", "Plus", () => engineRef.current?.zoomBy(1.6)],
          ["Alejar", "Minus", () => engineRef.current?.zoomBy(1 / 1.6)],
          ["Ver todo el mapa", "CornersOut", () => engineRef.current?.fit()],
        ].map(([label, icon, go]) => (
          <button key={label} type="button" className="mib gmap__btn" aria-label={label} title={label} onClick={go}>
            <Icon name={icon} size="md" />
          </button>
        ))}
      </div>

      {sel < 0 ? (
        <p className="gmap__coach">Cada punto es un género. Los que están cerca comparten artistas. Toca uno para ver sus canciones.</p>
      ) : (
        <GenreCard key={sel} data={data} i={sel} narrow={narrow} active={active}
          onGo={(j) => choose(j, "fly")} onOpen={onOpen} onFlip={onFlip} onClose={close} />
      )}
      <p className="sr-only" aria-live="polite">
        {sel >= 0 ? `${data.names[sel]}, seleccionado. ${near} ${near === 1 ? "género cercano" : "géneros cercanos"}.` : ""}
      </p>
    </div>
  );
}
