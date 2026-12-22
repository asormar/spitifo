import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cx } from "../shared/ui.jsx";
import { usePc } from "../shared/viewport.js";
import { useOnline } from "../shared/online.js";
import { engine, queueNotice } from "../player/engine.js";
import { useEngine } from "../player/useEngine.js";
import { tracksFor } from "../player/savedTrack.js";
import { useNav } from "../app/useNav.js";
import { backToLabel } from "../app/crossMode.js";
import { MenuSurface } from "../download/ResultMenu.jsx";
import { Back, useFocusBack } from "../listen/Pages.jsx";
import VirtualList from "../listen/VirtualList.jsx";
import { useListen } from "../listen/ListenProvider.jsx";
import { playlists } from "../listen/playlists.js";
import { rowState } from "../listen/offline.js";
import { Icon } from "../discover/icons.jsx";
import { hiddenSongs } from "./lists.js";
import { openArtist } from "./artist.js";
import { playSongs } from "./play.js";
import { failedText, saveMany, savedText, undoSaved } from "./save.js";
import { sourceOf } from "./meta.js";
import { pickRange } from "./items.js";
import { trackOf } from "./tracks.js";
import { Row } from "./Row.jsx";
import { Note, Skeletons } from "./States.jsx";
import Flip from "./Flip.jsx";
import "../shared/chips.css";
import "../shared/pinkPlay.css";
import "../listen/playlists.css";
import "./shelf.css";
import "./made.css";

/* ---------------------------------------------------------------------------
   LA PAGINA DE UNA LISTA

   La misma para un genero, el descubrimiento semanal, las novedades, «Vuelve a
   escucharlas» y un lanzamiento: portada, reproducir, elegir varias, filtros,
   filas y estados. MadePage.jsx le da los datos ya listos:
     groups   [{ title, items }] lo que se ve;  all  todo lo que suena
     blank    el estado que ocupa el sitio de la lista (o null)
     chips    { label, options, value, onPick }
     more     { shown, total, step, loading, error, run }
   ------------------------------------------------------------------------- */

/* «Al tocar suena» vale para todas las listas mientras la app este abierta. */
let tapMode = "full";

const NO_SEL = new Set();
const MODES = [["full", "Entera"], ["preview", "Avance de 30 s"]];

const menuGroups = (item) => [{
  items: [
    ...(item.song ? [{ kind: "preview", icon: "Waveform", text: "Escuchar el avance de 30 s" }] : []),
    { kind: "next", icon: "Queue", text: "Poner a continuación" },
    { kind: "list", icon: "ListPlus", text: "Añadir a una lista" },
    { kind: "artist", icon: "User", text: `Más de ${item.artist}` },
    { kind: "hide", icon: "Prohibit", text: "No me interesa", danger: true },
  ],
}];

export default function ListPage({
  tab, active, lib, title, cover, meta, desc, blank = null, loading = false, groups, all, renderRow, tap = true,
  flip = false, copy = null, chips = null, more = null, foot = null, onStart = null, onHide,
}) {
  const pc = usePc();
  const online = useOnline();
  const nav = useNav();
  const { ctx, show } = useListen();
  const backRef = useRef(null);
  useFocusBack(backRef);
  const source = sourceOf(title);

  const [mode, setModeState] = useState(tapMode);
  const setMode = (m) => setModeState((tapMode = m));
  const [sel, setSel] = useState(null);
  const last = useRef(null);
  const on = useEngine((s) => s.source === source);
  const playing = useEngine((s) => s.source === source && (s.playing || s.buffering));

  const can = (it) => (it.entry ? !rowState(it.entry, online).blocked : online || Boolean(it.own?.downloaded));
  const ready = online ? all.length : all.filter(can).length;

  /* Reproducir: las del catalogo por made/play.js; las tuyas, por el camino de
     siempre de la biblioteca. */
  const start = (items, { at = -1, shuffle = false, as = mode } = {}) => {
    if (!items.length) return;
    if (items[0].entry) {
      const entries = items.map((i) => i.entry);
      if (at >= 0) ctx.play(entries[at], null, entries, source);
      else ctx.playGroup(entries, shuffle, source);
      return;
    }
    playSongs(items.map((i) => i.song), { at, shuffle, mode: as, source, lib, online, show });
  };
  const startAll = (opts) => (onStart ? onStart({ mode, ...opts }) : start(all, opts));

  const clear = () => {
    setSel(null);
    last.current = null;
  };
  const shownIds = () => groups.flatMap((g) => g.items.map((i) => i.id));

  /* Una sola funcion estable para todas las filas, que son memo. */
  const doing = useRef(null);
  doing.current = (what, item, e, point) => {
    if (what === "menu") {
      ctx.openMenu(item.id, e.currentTarget, "mademenu", point ? { point } : null);
      return;
    }
    if (what === "check") {
      const from = last.current;
      last.current = item.id;
      const next = e.shiftKey && from ? pickRange(shownIds(), sel ?? NO_SEL, from, item.id) : new Set(sel);
      if (!e.shiftKey || !from) next.has(item.id) ? next.delete(item.id) : next.add(item.id);
      setSel(!next.size && pc ? null : next);
      return;
    }
    const t = engine.getState().track;
    if (t && (t.mid === item.id || t.key === item.own?.key) && !engine.getState().failed) engine.toggle();
    else start(all, { at: all.indexOf(item) });
  };
  const act = useCallback((...a) => doing.current(...a), []);

  const stack = nav.stackOf(tab);
  const top = stack.at(-1);
  const flipping = top?.type === "flip";
  const menu = active && top?.type === "mademenu" ? all.find((i) => i.id === top.key) : null;

  /* Escape quita primero la seleccion. */
  const selecting = sel !== null;
  useEffect(() => {
    if (!active || !selecting || top?.type === "mademenu" || top?.type === "picker") return undefined;
    const onKey = (e) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      clear();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [active, selecting, top?.type]);

  /* La barra de elegidas ocupa el sitio del mini en el telefono (made.css). */
  const bar = active && !flipping && Boolean(sel?.size);
  useEffect(() => {
    document.body.classList.toggle("has-msel", bar);
    return () => document.body.classList.remove("has-msel");
  }, [bar]);

  const chosen = () => all.filter((i) => sel.has(i.id));

  /* A una lista: la hoja de siempre; guardar lo que falte va detras, sin
     tener la pantalla parada. */
  const toList = (items, anchor) => {
    const n = items.length;
    const keys = items[0].entry ? items.map((i) => i.entry.key) : undefined;
    ctx.openMenu("made", anchor, "picker", {
      ...(keys ? { keys } : { results: items.map((i) => i.song) }),
      title: items[0].title,
      heading: n > 1 ? `Añadir ${n} canciones a…` : undefined,
      onChoose: keys ? undefined : async ({ name, apply }) => {
        clear();
        const out = await saveMany(items.map((i) => i.song), lib);
        if (out.keys.length) apply(out.keys);
        show(out.keys.length
          ? `${out.keys.length > 1 ? "Añadidas" : "Añadida"} a «${name}».${failedText(out.failed)}`
          : savedText(out));
      },
    });
    if (keys) clear();
  };

  const saveChosen = async () => {
    const songs = chosen().map((i) => i.song).filter(Boolean);
    clear();
    const out = await saveMany(songs, lib);
    show(savedText(out), out.fresh.length ? { label: "Deshacer", run: undoSaved(out.fresh, show) } : undefined);
  };

  const [copying, setCopying] = useState(false);
  const saveCopy = async () => {
    setCopying(true);
    const [out] = await Promise.all([saveMany(all.map((i) => i.song), lib), playlists.load()]);
    setCopying(false);
    if (!out.keys.length) {
      show(savedText(out));
      return;
    }
    playlists.create(copy, out.keys);
    show(`Guardada en Tus listas como «${copy}».${failedText(out.failed)}`);
  };

  const onMenu = (kind) => {
    const item = menu;
    if (kind === "list") {
      toList([item], top.anchor);
      return;
    }
    if (kind === "artist") {
      openArtist(item.artist, { nav, ctx, entries: lib.entries, menu: true, origin: { tab, label: title } });
      return;
    }
    nav.back();
    if (kind === "preview") start([item], { at: 0, as: "preview" });
    else if (kind === "next") {
      const idle = !engine.getState().track;
      const track = item.song ? trackOf(item.song, lib) : tracksFor([item.entry], lib.byKey, lib.savedById)[0];
      show(queueNotice(idle, engine.playNext(track), true));
    } else {
      hiddenSongs.hide(item.id);
      onHide?.();
      show("No volverá a salir en tus listas.", { label: "Deshacer", run: () => hiddenSongs.show(item.id) });
    }
  };

  let n = 0;
  const lists = groups.map((g) => {
    const from = n;
    n += g.items.length;
    return { ...g, from };
  });
  const row = renderRow ?? ((it, i, enter) => (
    <Row key={it.id} item={it} n={i} enter={enter} pc={pc} act={act} off={!can(it)}
      selecting={selecting} selected={Boolean(sel?.has(it.id))} />
  ));

  const items = useMemo(() => all.filter((i) => i.song), [all]);
  const page = (
    <>
      <div className="mbar">
        <Back bref={backRef} onClick={nav.back} label={backToLabel(nav)} />
      </div>
      <header className="mhero">
        {cover}
        <div>
          <h1>{title}</h1>
          <p className="mhero__s">{meta}</p>
          {pc && desc && <p className="mhero__s">{desc}</p>}
        </div>
      </header>
      {!pc && desc && <p className="mdesc">{desc}</p>}
      {blank ?? (
        <>
          {!online && !loading && (
            <Note icon="WifiSlash" text={ready
              ? `Sin conexión. Puedes ver la lista; ${ready === 1 ? "suena la que tienes descargada" : `suenan las ${ready} que tienes descargadas`}.`
              : "Sin conexión. Puedes ver la lista, pero ninguna está descargada."} />
          )}
          <div className="macts">
            <button type="button" className="pk" aria-label={playing ? "Pausar" : "Reproducir todo"}
              disabled={loading || (!ready && !onStart) || (!online && Boolean(onStart))}
              onClick={() => (on ? engine.toggle() : startAll({}))}>
              <Icon name={playing ? "Pause" : "Play"} weight="fill" size="lg" />
            </button>
            {loading ? <p className="mhero__s" role="status">Buscando canciones…</p> : (
              <>
                <button type="button" className="mib" aria-label="Reproducir en orden aleatorio" title="Orden aleatorio"
                  disabled={!online && !ready} onClick={() => startAll({ shuffle: true })}>
                  <Icon name="Shuffle" size="lg" />
                </button>
                {flip && (
                  <button type="button" className="btn btn--ghost mbtn" disabled={!online} onClick={() => nav.open({ type: "flip" })}>
                    <Icon name="Cards" size="md" />Pasar avances
                  </button>
                )}
                {copy && (
                  <button type="button" className={pc ? "btn btn--ghost mbtn" : "mib"} disabled={copying || !online}
                    aria-label={pc ? undefined : "Guardar una copia en Tus listas"} onClick={saveCopy}>
                    <Icon name="BookmarkSimple" size={pc ? "md" : "lg"} />{pc && "Guardar copia"}
                  </button>
                )}
                {tap && items.length > 0 && (
                  <div className="mctl">
                    <span id={`${tab}-tap`}>Al tocar suena</span>
                    <div className="seg" role="group" aria-labelledby={`${tab}-tap`}>
                      {MODES.map(([id, text]) => (
                        <button key={id} type="button" className="mseg" aria-pressed={mode === id} onClick={() => setMode(id)}>{text}</button>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
          {loading ? <Skeletons n={8} /> : (
            <>
              <div className="mstick">
                {!renderRow && (
                  <button type="button" className={cx("chip", selecting && "mstick__end")} aria-pressed={selecting}
                    onClick={() => (selecting ? clear() : setSel(NO_SEL))}>
                    <Icon name="ListChecks" size="sm" />{selecting ? "Terminar" : "Elegir varias"}
                  </button>
                )}
                {chips && (
                  <div className="mstick__chips" role="group" aria-label={chips.label}>
                    {chips.options.map(([id, text]) => (
                      <button key={id} type="button" className={cx("chip", chips.value === id && "is-on")} aria-pressed={chips.value === id}
                        onClick={() => {
                          clear();
                          chips.onPick(id);
                        }}>{text}</button>
                    ))}
                  </div>
                )}
              </div>
              {pc && !renderRow && n > 0 && !lists[0]?.title && (
                <div className="mthd" aria-hidden="true">
                  <b>#</b>
                  <span><i /><span>Título</span><span>{lists[0].items[0].why ? "Por qué está" : "Álbum"}</span><span>Duración</span></span>
                </div>
              )}
              {!n && <p className="mempty">No queda ninguna con este filtro.</p>}
              {lists.map((g) => (
                <section key={g.title ?? "all"} aria-label={g.title ?? title}>
                  {g.title && <h2 className="mgh">{g.title}</h2>}
                  <VirtualList active={active && !flipping} count={g.items.length} getKey={(i) => g.items[i].id}
                    renderRow={(i, enter) => row(g.items[i], g.from + i + 1, enter)} />
                </section>
              ))}
              {more && more.total > more.step && (
                <div className="mmore">
                  <p role="status">{more.error ? "No se pudieron cargar más canciones." : `${more.shown} de ${more.total} canciones`}</p>
                  {more.shown < more.total && (
                    <button type="button" className="btn btn--ghost mbtn" aria-disabled={more.loading || undefined} onClick={more.loading ? undefined : more.run}>
                      {more.loading && <Icon name="CircleNotch" weight="bold" size="sm" className="mspin" />}
                      {more.loading ? "Cargando…" : more.error ? "Reintentar" : `Cargar ${Math.min(more.step, more.total - more.shown)} más`}
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </>
      )}
      {foot}
    </>
  );

  return (
    <>
      <div className="lpage mpage" hidden={flipping}>{page}</div>
      {flipping && (
        <Flip active={active} items={items} source={source} failed={Boolean(blank)} onClose={nav.back}
          onStart={(at) => (onStart ? onStart({ mode: "preview" }) : start(items, { at, as: "preview" }))}
          onWhole={(item) => (onStart ? playSongs([item.song], { at: 0, source, lib, show }) : start(items, { at: Math.max(0, items.indexOf(item)), as: "full" }))} />
      )}
      {bar && (
        <section className="mselbar" aria-label="Canciones elegidas">
          <div className="mselbar__t">
            <b role="status">{sel.size === 1 ? "1 elegida" : `${sel.size} elegidas`}</b>
            <button type="button" className="mselbar__all" onClick={() => setSel(new Set(shownIds()))}>Elegir todas</button>
            <button type="button" className="mib" aria-label="Quitar la selección" onClick={clear}><Icon name="X" size="md" /></button>
          </div>
          <div className="mselbar__b">
            <button type="button" className="pk pk--s" aria-label="Reproducir las elegidas"
              onClick={() => {
                const some = chosen();
                clear();
                start(some, { at: 0 });
              }}>
              <Icon name="Play" weight="fill" size="md" />
            </button>
            <button type="button" className="btn btn--ghost" onClick={(e) => toList(chosen(), e.currentTarget)}><Icon name="ListPlus" size="md" />A una lista</button>
            <button type="button" className="btn btn--acc" onClick={saveChosen}><Icon name="Heart" size="md" />Guardar</button>
          </div>
        </section>
      )}
      {menu && (
        <MenuSurface groups={menuGroups(menu)} title={menu.title} anchor={top.anchor} point={top.point} icon={Icon}
          width={272} onPick={onMenu} onClose={nav.back} />
      )}
    </>
  );
}
