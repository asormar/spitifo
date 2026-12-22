import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { engine } from "../player/engine.js";
import { useEngine } from "../player/useEngine.js";
import { useNav } from "../app/useNav.js";
import { useListen } from "../listen/ListenProvider.jsx";
import { useHistory } from "../listen/history.js";
import { Icon } from "../discover/icons.jsx";
import { lists } from "./lists.js";
import { playSongs } from "./play.js";
import { weekReplay } from "./replay.js";
import { shelfCards, summary, useSummary } from "./summary.js";
import { sourceOf } from "./meta.js";
import { ListCover } from "./covers.jsx";
import { Note } from "./States.jsx";
import { ShelfSkeleton } from "./MadeSlot.jsx";
import { loadMadePage } from "./load.jsx";
import "../shared/pinkPlay.css";

const NOT_NOW = "No se pudieron cargar las canciones. Prueba otra vez en un momento.";

/* Las canciones de una tarjeta: se piden al pulsar su boton rosa. De las
   novedades suena el lanzamiento mas nuevo. */
async function songsOf(id) {
  if (id === "news") {
    await lists.ensure("news");
    const first = lists.get("news").releases[0];
    if (!first) return [];
    await lists.ensure(`release:${first.id}`);
    return lists.get(`release:${first.id}`).songs;
  }
  const list = id === "previous" ? "weekly:previous" : "weekly:current";
  await lists.ensure(list);
  return lists.get(list).songs;
}

function MadeCard({ card, onOpen, onPlay }) {
  const source = sourceOf(card.title);
  const playing = useEngine((s) => s.source === source && (s.playing || s.buffering));
  const [busy, setBusy] = useState(false);
  const play = async () => {
    if (engine.getState().source === source) {
      engine.toggle();
      return;
    }
    if (busy) return;
    setBusy(true);
    await onPlay(card, source);
    setBusy(false);
  };
  return (
    <div className="made__card">
      <button type="button" className="made__open" onClick={() => onOpen(card)}>
        <ListCover kind={card.list} />
        <b>{card.title}</b>
        <small>{card.sub}</small>
      </button>
      {card.isNew && <span className="mtag mtag--new">Nueva</span>}
      <span className="made__play">
        <button type="button" className="pk" aria-label={`${playing ? "Pausar" : "Reproducir"} ${card.title}`} aria-busy={busy || undefined} onClick={play}>
          {busy ? <Icon name="CircleNotch" weight="bold" size="md" className="mspin" /> : <Icon name={playing ? "Pause" : "Play"} weight="fill" size="md" />}
        </button>
      </span>
    </div>
  );
}

export default function MadeShelf({ tab, active }) {
  const nav = useNav();
  const { ctx, model, show } = useListen();
  const { entries, byKey, savedById } = model;
  const state = useSummary();
  const plays = useHistory((s) => s.plays);
  const lasts = useHistory((s) => s.lasts);
  const replay = useMemo(() => weekReplay({ plays, lasts }, byKey).rows, [plays, lasts, byKey]);
  const { cards, few, failed, building } = shelfCards(state, replay.length, { home: tab === "home" });
  const waiting = summary.waiting();

  useEffect(() => {
    if (active) summary.load();
  }, [active]);
  useEffect(() => {
    if (!active || !waiting) return undefined;
    const timer = setInterval(() => document.visibilityState !== "hidden" && summary.load(), summary.pollMs);
    return () => clearInterval(timer);
  }, [active, waiting]);

  const open = (card) => {
    loadMadePage();
    ctx.open({ type: "made", id: card.id, name: card.title });
  };
  const play = async (card, source) => {
    if (card.id === "replay") {
      ctx.playGroup(replay.map((r) => r.entry), false, source);
      return;
    }
    const songs = await songsOf(card.id);
    if (songs.length) playSongs(songs, { source, lib: { entries, byKey, savedById }, show });
    else show(NOT_NOW);
  };

  const first = !state.data && !state.error;
  /* Al entrar una tarjeta por delante, el encaje del scroll seguiria a la que
     estaba y dejaria la nueva fuera de la vista. */
  const shelf = useRef(null);
  const lead = first || building ? null : cards[0]?.id;
  useLayoutEffect(() => {
    if (shelf.current) shelf.current.scrollLeft = 0;
  }, [lead]);
  if (!first && !building && !cards.length && !few && !failed) return null;
  return (
    <section className="sec made" aria-labelledby={`h-made-${tab}`}>
      <div className="shead"><h2 id={`h-made-${tab}`} className="sh2">Hechas para ti</h2></div>
      {failed && (
        <Note icon="WarningCircle" onRetry={() => summary.load(true)}
          text={cards.some((c) => c.id !== "replay")
            ? "No pudimos preparar las listas de esta semana. Mientras tanto, siguen las anteriores."
            : "No pudimos preparar las listas de esta semana."} />
      )}
      {few && (
        <div className="made__few">
          <ListCover kind="weekly" />
          <div>
            <b>Tu descubrimiento semanal está casi listo</b>
            <p>{`Guarda o escucha canciones de ${few.need === 5 ? "cinco" : few.need} artistas y el lunes tendrás la primera. Llevas ${few.have}.`}</p>
            <div className="made__prog" role="progressbar" aria-label="Artistas" aria-valuemin={0} aria-valuemax={few.need} aria-valuenow={few.have}>
              <i style={{ width: `${Math.min(100, (few.have / few.need) * 100)}%` }} />
            </div>
            <button type="button" className="btn btn--acc mbtn" onClick={() => nav.goTab("discover", { root: true })}>Elegir un género</button>
          </div>
        </div>
      )}
      {(first || (building && !cards.length)) && <ShelfSkeleton />}
      {!first && cards.length > 0 && (
        <div ref={shelf} className={few ? "made__shelf made__shelf--after" : "made__shelf"}>
          {building && <span className="made__card made__sk" role="status" aria-label="Preparando tus listas"><span className="msk" /><span className="msk" /><span className="msk" /></span>}
          {cards.map((c) => <MadeCard key={c.id} card={c} onOpen={open} onPlay={play} />)}
        </div>
      )}
    </section>
  );
}
