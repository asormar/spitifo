import { useLayoutEffect, useRef } from "react";
import { clamp } from "../shared/ui.jsx";
import { reducedMotion } from "../shared/motion.js";
import { isBackgrounded } from "../shared/screenState.js";
import { useEngine } from "./useEngine.js";

/* ---------------------------------------------------------------------------
   EL RELLENO Y EL TIRADOR DE LA BARRA SE DESLIZAN

   Una transicion por cada `timeupdate` (4 por segundo) tiene al hilo principal
   dibujando sin parar mientras suena musica. Aqui es UNA animacion lineal hasta
   el final de la cancion, que mueve el compositor: los avisos del reloj solo la
   comprueban, y se rehace si algo la separa de el (salto, pausa, espera de red,
   otra velocidad u otra duracion). Al rehacerse alcanza el punto nuevo en lo que
   duraba la transicion.

   Parado, tapado, con movimiento reducido o sin `animate`, lo que se ve es el
   estilo en linea: el ultimo punto del reloj.
   ------------------------------------------------------------------------- */

/* Lo que tardan en alcanzar un punto nuevo, en segundos, y con que curva: el
   relleno (--t-enter, lineal) y el tirador (--t-quick, --ease). */
const FILL = [0.24, "linear"];
const KNOB = [0.18, "cubic-bezier(0.23, 1, 0.32, 1)"];
const DRIFT = 0.15;
/* Sin noticias del reloj durante esto, el audio se paro sin avisar. */
const QUIET_MS = 1000;

const glides = new WeakMap();

/* `held`: el dedo lo lleva, el relleno va al sitio sin deslizarse.
   `knob`: es el tirador. Se mide en `cqw` (el ancho de la barra) para no leer el
   layout en cada aviso; su escala la pone player.css. */
export function glide(el, time, duration, running, held, knob) {
  const old = glides.get(el) || {};
  const prop = knob ? "translate" : "transform";
  const [catchUp, curve] = knob ? KNOB : FILL;
  const at = (seconds) => {
    const pct = duration ? clamp(seconds / duration, 0, 1) : 0;
    return knob ? `calc(${pct * 100}cqw - 7px)` : `scaleX(${pct})`;
  };
  const moves = (knob || !held) && el.animate && !reducedMotion() && !isBackgrounded();
  /* Segundos que le quedan por deslizarse; 0 si esta parado. */
  const left = moves && running && !held && time < duration && duration < Infinity ? duration - time : 0;
  clearTimeout(old.timer);
  if (
    !left || old.duration !== duration ||
    Math.abs(old.time + old.anim.currentTime / 1000 - time) > DRIFT
  ) {
    /* Sale de donde se ve ahora (sin `transform` todavia, lleno). */
    const now = moves && getComputedStyle(el)[prop];
    if (old.anim) old.anim.cancel();
    el.style[prop] = at(time);
    /* Sin caja (el tirador en la barra del escritorio) no se ve, y su animacion
       correria en el hilo principal. */
    old.anim = moves && el.offsetParent !== null && el.animate(
      {
        [prop]: [knob ? now : `scaleX(${new DOMMatrix(now).a})`, at(time + (left && catchUp)), at(left ? duration : time)],
        offset: [0, left > catchUp ? catchUp / left : 1, 1],
        easing: [curve, "linear"],
      },
      { duration: (left || catchUp) * 1000, fill: left ? "forwards" : "none" }
    );
    old.time = time;
    old.duration = left && duration;
    glides.set(el, old);
  }
  if (left) old.timer = setTimeout(glide, QUIET_MS, el, time, duration, 0, 0, knob);
}

/* Suena de verdad: ni en pausa ni esperando datos. */
export const useRunning = () => useEngine((s) => s.playing && !s.buffering);

/* El relleno solo, para las barras que no se arrastran. */
export default function Fill({ time, duration }) {
  const ref = useRef(null);
  const running = useRunning();
  useLayoutEffect(() => {
    /* Recien montado aparece en su sitio. */
    glide(ref.current, time, duration, running, !glides.has(ref.current));
  }, [time, duration, running]);
  return <span ref={ref} className="scrub__fill" />;
}
