import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Icon } from "./icons.jsx";
import { cx } from "../shared/ui.jsx";
import { clock } from "../shared/format.js";
import { STARTER_GENRE } from "../shared/starters.js";
import { engine } from "../player/engine.js";
import { useEngine, useEngineTime } from "../player/useEngine.js";
import { useListen } from "./ListenProvider.jsx";
import "../shared/pinkPlay.css";
import "./sampleCard.css";

/* El registro de guardadas no se carga hasta que suena una muestra. */
const SaveHeart = lazy(() => import("./SaveHeart.jsx"));

/* Tarjeta «Escucha algo ya». Es una vista del motor: no tiene audio propio,
   lee pista, cola, pausa y reloj de `engine`, asi sigue tambien el paso
   automatico a la siguiente. Las muestras se piden al pintarse (solo aparece
   con la biblioteca vacia) y se reusan en el primer toque. */
export default function StarterStep() {
  const { ctx } = useListen();
  const [tracks, setTracks] = useState([]);
  const loadRef = useRef(null);
  const key = useEngine((s) => s.track?.key || null);
  const playing = useEngine((s) => s.playing);
  const time = useEngineTime((s) => s.time);
  const duration = useEngineTime((s) => s.duration);

  const load = () => (loadRef.current ||= import("../discover/samples.js")
    .then((m) => m.fetchSamples(STARTER_GENRE))
    .then((list) => { setTracks(list); return list; }));

  useEffect(() => { load().catch(() => {}); }, []);

  const current = tracks.find((t) => t.key === key);
  const on = Boolean(current);
  const title = current?.title || "Muestras de 30 s";
  const sub = current
    ? (current.result?.artist || current.meta || "")
    : (tracks.length ? `${tracks.length} canciones, sin descargar nada` : "");
  const cover = current?.artwork || tracks[0]?.artwork;
  const pct = duration ? Math.min(Math.max(time / duration, 0), 1) : 0;

  const play = async () => {
    if (on) { engine.toggle(); return; }
    let list;
    try { list = await load(); } catch {
      ctx.show("No se pudo cargar la muestra. Prueba con una búsqueda.");
      loadRef.current = null;
      return;
    }
    if (!list.length) {
      ctx.show("No hay muestras ahora. Prueba con una búsqueda.");
      loadRef.current = null;
      return;
    }
    engine.play(list[0], { queue: list, index: 0, restart: true });
  };

  const jump = (i) => {
    const t = tracks[i];
    if (!t) return;
    if (on) engine.playAt(i);
    else engine.play(t, { queue: tracks, index: i, restart: true });
  };

  return (
    <section className={cx("smp", on && "on", on && playing && "run")} aria-label="Escucha algo ya">
      <small className="smp-t">Escucha algo ya</small>
      <div className="smp-m">
        <div className="smp-s">
          <div className="smp-sl"><span className="smp-d" aria-hidden="true" /></div>
          <div className="smp-c">{cover && <img key={cover} src={cover} alt="" loading="lazy" />}</div>
        </div>
        <div className="mz__txt">
          <b className="swap" key={title}>{title}</b>
          <small className="swap" key={sub}>{sub}</small>
        </div>
      </div>
      <div className="smp-ctl">
        <button type="button" className="vf smp-btn" onClick={play}
          aria-label={on ? (playing ? "Pausar la muestra" : "Reproducir la muestra") : "Reproducir una muestra"}>
          <i className="mz__play"><Icon name={on && playing ? "Pause" : "Play"} weight="fill" size="md" /></i>
          {!on && "Reproducir una muestra"}
        </button>
        {on && (
          <>
            <button type="button" className="cbtn smp-r" onClick={() => engine.next()} aria-label="Siguiente" title="Siguiente">
              <Icon name="SkipForward" weight="fill" size="md" />
            </button>
            <Suspense fallback={<span className="smp-r" aria-hidden="true" />}>
              <SaveHeart track={current} className="smp-r" force />
            </Suspense>
            <span className="smp-time">{clock(time)} / {clock(duration)}</span>
          </>
        )}
      </div>
      {on && (
        <div className="scrub__rail smp-prog" role="progressbar" aria-label="Progreso de la muestra"
          aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct * 100)}>
          <span className="scrub__fill" style={{ transform: `scaleX(${pct})` }} />
        </div>
      )}
      <ul className="mixes smp-q" role="list">
        {tracks.map((t, i) => (
          <li key={t.key} style={{ "--i": Math.min(i, 7) }}>
            <button type="button" className={t.key === key ? "cur" : ""} onClick={() => jump(i)}
              aria-label={`${t.title} · ${t.result?.artist || t.meta || ""}`}>
              {t.artwork && <img src={t.artwork} alt="" loading="lazy" />}
              {t.key === key && <span className="eq" data-on={playing ? "" : undefined}><i /><i /><i /></span>}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
