import { useEffect, useMemo, useRef, useState } from "react";
import { cx } from "../shared/ui.jsx";
import { engine } from "../player/engine.js";
import { useEngine } from "../player/useEngine.js";
import { usePc } from "../shared/viewport.js";
import { useHistory } from "./history.js";
import { Icon } from "./icons.jsx";
import { entryTone, shortcutEntries } from "./home.js";
import { Cover, coverOf } from "./cards.jsx";
import { Bars } from "./rows.jsx";
import { MIXES, mixEntries, mixName, mixSub } from "./mixes.js";

/* ---------------------------------------------------------------------------
   LA MEZCLA DE INICIO

   El hero compacto: una pildora con la mezcla que suena y su boton de play, un
   disco pequeno de adorno y, debajo, una rejilla de atajos a lo mas escuchado y
   lo mas reciente. Tocar un chip solo elige la mezcla (titulo, subtitulo y lo
   que sonara): lo que suena sigue hasta pulsar el boton rosa. Pregunta al
   motor con primitivos (source y playing): no se repinta con cada tick.
   ------------------------------------------------------------------------- */

/* La mezcla elegida sobrevive a abrir una pagina y volver (el inicio se
   desmonta mientras tanto). */
let lastKey = null;

const keyOf = (source) => (source?.startsWith("mix:") ? source.slice(4) : null);

export default function Mezcla({ entries, byKey, ctx, top, recent }) {
  const hist = useHistory();
  const [key, setKey] = useState(() => lastKey || keyOf(engine.getState().source) || "all");
  const source = useEngine((s) => s.source);
  const sounding = useEngine((s) => s.playing);
  const curKey = useEngine((s) => s.track?.key);
  const ref = useRef(null);
  const pc = usePc();

  const n = useMemo(() => mixEntries(key, entries, hist, byKey).length, [key, entries, hist, byKey]);
  /* En PC, solo filas completas de cuatro: 8 si los hay, si no 4. */
  const shortcuts = useMemo(() => {
    const all = shortcutEntries(top, recent, 8);
    return pc && all.length < 8 ? all.slice(0, 4) : all;
  }, [top, recent, pc]);
  const mine = source === `mix:${key}`;
  const on = mine && sounding;
  const name = mixName(key);

  /* El brillo solo gira con el disco a la vista: la pantalla oculta (o el disco
     fuera del scroll) lo pausa. data-vis es un atributo, no estado: nada se
     repinta. */
  useEffect(() => {
    const el = ref.current;
    if (typeof IntersectionObserver === "undefined") {
      el.setAttribute("data-vis", "");
      return undefined;
    }
    const io = new IntersectionObserver(([e]) => el.toggleAttribute("data-vis", e.isIntersecting));
    io.observe(el);
    return () => io.disconnect();
  }, []);

  const pick = (k) => {
    lastKey = k;
    setKey(k);
  };
  const press = () => {
    /* La que ya suena se pausa aunque ahora no tenga canciones que poner. */
    if (mine) engine.toggle();
    else if (n) ctx.playMix(key);
  };

  const chips = (
    <div className="mixes" role="group" aria-label="Qué mezclar">
      {MIXES.map(([k, label]) => (
        <button
          key={k}
          type="button"
          className={cx("chip mix", k === key && "is-on")}
          aria-pressed={k === key}
          onClick={() => pick(k)}
        >
          {label}
        </button>
      ))}
    </div>
  );

  return (
    <>
      <section ref={ref} className={cx("mezcla", on && "is-on")} aria-label="Mezcla">
        <div className="mz__pill">
          <div className="mz__txt">
            <b>{name}</b>
            <small>{mixSub(key, n)}</small>
          </div>
          <button
            type="button"
            className="mz__play"
            aria-label={on ? "Pausar la mezcla" : `Reproducir la mezcla: ${name}`}
            aria-disabled={n || mine ? undefined : true}
            onClick={press}
          >
            <Icon name={on ? "Pause" : "Play"} weight="fill" size="md" className={on ? undefined : "mz__play-i"} />
          </button>
        </div>
        <div className="mz__rec" aria-hidden="true">
          <span className="mz__spin" />
        </div>
        {/* En PC los chips van dentro del bloque azul (home.css los coloca en su
            esquina); en el telefono, justo debajo: lo que cambian se ve al tocarlos. */}
        {pc && chips}
      </section>
      {!pc && chips}
      {shortcuts.length > 0 && (
        <div className="shortcuts" role="group" aria-label="Atajos de inicio">
          {shortcuts.map((entry) => (
            <button
              key={entry.key}
              type="button"
              className={cx("shortcut", entry.key === curKey && "is-current")}
              aria-label={`Reproducir ${entry.title}, ${entry.artist}`}
              onClick={(e) => ctx.play(entry, e.currentTarget, shortcuts, "library:Atajos")}
            >
              <Cover tone={entryTone(entry)} label={entry.title} src={coverOf([entry])} target={entry.key} />
              <span className="shortcut__x">
                <span className="shortcut__t">{entry.title}</span>
                <small>{entry.artist}</small>
              </span>
              {entry.key === curKey && <Bars on={sounding} />}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
