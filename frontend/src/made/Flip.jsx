import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { clock } from "../shared/format.js";
import { coverTone } from "../shared/cover.js";
import { engine } from "../player/engine.js";
import { useEngine, useEngineTime } from "../player/useEngine.js";
import { Cover } from "../listen/cards.jsx";
import { useSaveTarget } from "../listen/saveSong.js";
import { Icon } from "../discover/icons.jsx";

/* ---------------------------------------------------------------------------
   PASAR AVANCES

   Un avance detras de otro, con la portada grande: se desliza, se usan las
   flechas o los botones. Todo sale de la cola del motor, asi que girar el
   telefono o volver no pierde el sitio. Es una entrada de la pila (`flip`):
   Atras y Escape la cierran, y al cerrarla el avance se para.
   ------------------------------------------------------------------------- */

const SWIPE = 70;

function Save({ item }) {
  const { filled, toggle } = useSaveTarget({ t: item.song });
  return (
    <button type="button" className={filled ? "btn btn--ghost mbtn" : "btn btn--acc mbtn"} aria-pressed={filled} onClick={(e) => toggle(e.currentTarget)}>
      <Icon name="Heart" weight={filled ? "fill" : "regular"} size="md" />
      {filled ? "Guardada" : "Guardar"}
    </button>
  );
}

function Time() {
  const time = useEngineTime((s) => s.time);
  const total = useEngine((s) => s.duration || 30);
  return (
    <>
      <div className="mflip__pb" aria-hidden="true"><i style={{ transform: `scaleX(${Math.min(1, time / total)})` }} /></div>
      <div className="mflip__tm">
        <span>{clock(Math.floor(time))}</span>
        <span className="mtag">Avance de 30 s</span>
        <span>{clock(Math.round(total))}</span>
      </div>
    </>
  );
}

const art = (t) => <Cover tone={coverTone(t.artist, t.made?.album)} label={t.artist} src={t.artwork} />;

export default function Flip({ active, items, source, failed, onStart, onWhole, onClose }) {
  const previews = useEngine((s) => s.source === source && s.track?.kind === "preview");
  const track = useEngine((s) => s.track);
  const index = useEngine((s) => s.index);
  const total = useEngine((s) => s.queue.length);
  const next = useEngine((s) => s.queue[s.index + 1]);
  const playing = useEngine((s) => s.playing);
  const buffering = useEngine((s) => s.buffering);
  const [started, setStarted] = useState(false);
  const keep = useRef(false);
  const card = useRef(null);
  const drag = useRef(null);
  const closeRef = useRef(null);
  const ready = items.length > 0;
  const mine = started && previews;

  /* La pagina se esconde y scrollea la ventana: se vuelve a donde estaba. */
  useLayoutEffect(() => {
    const y = window.scrollY;
    window.scrollTo(0, 0);
    document.body.classList.add("has-mflip");
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      document.body.classList.remove("has-mflip");
      requestAnimationFrame(() => window.scrollTo(0, y));
      if (!keep.current && engine.getState().track?.kind === "preview") engine.pause();
    };
  }, []);

  useEffect(() => {
    if (started || !active || !ready) return;
    setStarted(true);
    onStart(0);
  }, [started, active, ready]);
  /* Sin canciones no hay nada que pasar: la pagina de debajo dice por que. */
  useEffect(() => {
    if (failed && active) onClose();
  }, [failed, active]);

  const go = (step) => (step > 0 ? engine.next() : index > 0 && engine.playAt(index - 1));
  useEffect(() => {
    if (!active || !mine) return undefined;
    const onKey = (e) => {
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "ArrowLeft" || next) go(e.key === "ArrowRight" ? 1 : -1);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  const move = (dx, settle) => {
    card.current.style.transition = settle ? "" : "none";
    card.current.style.transform = dx ? `translateX(${dx}px) rotate(${dx / 28}deg)` : "";
  };
  const end = (e) => {
    if (drag.current === null) return;
    const dx = e.type === "pointerup" ? e.clientX - drag.current : 0;
    drag.current = null;
    move(0, true);
    if (dx < -SWIPE && next) go(1);
    else if (dx > SWIPE) go(-1);
  };

  const item = mine ? items.find((i) => i.id === track.mid) ?? { id: track.mid, song: track.made } : null;
  return (
    <section className="mflip" aria-label="Pasar avances">
      <div className="mflip__top">
        <button ref={closeRef} type="button" className="mib" aria-label="Cerrar los avances" onClick={onClose}><Icon name="X" size="lg" /></button>
        <span role="status">{item ? `${index + 1} de ${total}` : "Buscando canciones…"}</span>
      </div>
      {item && (
        <>
          <div className="mflip__deck" data-no-swipe=""
            onPointerDown={(e) => {
              drag.current = e.clientX;
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={(e) => drag.current !== null && move(e.clientX - drag.current)}
            onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}>
            {next && <span key={next.key} className="mflip__back">{art(next)}</span>}
            <span key={track.key} ref={card} className="mflip__card">{art(track)}</span>
          </div>
          <h2>{track.title}</h2>
          <p>{track.artist}</p>
          <Time />
          <div className="mflip__c">
            <button type="button" className="mib" aria-label="Anterior" disabled={index < 1} onClick={() => go(-1)}><Icon name="SkipBack" weight="fill" size="lg" /></button>
            <button type="button" className="pk" aria-label={playing || buffering ? "Pausar" : "Reproducir"} onClick={() => engine.toggle()}>
              {buffering
                ? <Icon name="CircleNotch" weight="bold" size="lg" className="mspin" />
                : <Icon name={playing ? "Pause" : "Play"} weight="fill" size="xl" />}
            </button>
            <button type="button" className="mib" aria-label="Siguiente" disabled={!next} onClick={() => go(1)}><Icon name="SkipForward" weight="fill" size="lg" /></button>
          </div>
          <div className="mflip__d">
            <Save key={item.id} item={item} />
            <button type="button" className="btn btn--ghost mbtn" onClick={() => {
              keep.current = true;
              onClose();
              onWhole(item);
            }}>Escuchar entera</button>
          </div>
        </>
      )}
    </section>
  );
}
