import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { cx } from "../shared/ui.jsx";
import { listKey } from "../shared/keyNav.js";
import { rafThrottle } from "../shared/raf.js";
import { usePc } from "../shared/viewport.js";
import { visibleRange } from "./library.js";

/* ---------------------------------------------------------------------------
   LISTA VIRTUAL

   La biblioteca puede tener miles de filas y la pagina scrollea con la VENTANA
   (App guarda y restaura window.scrollY por pantalla), asi que no hay un
   contenedor con scroll propio: la lista mide donde esta respecto al viewport
   y monta solo las filas que caben mas un margen.

   Con alto fijo la fila i vive en i * alto y no hace falta medir ninguna. El
   alto depende del ancho (72 en el movil, 56 desde 960 px, como --row-h de
   tokens.css) y la lista lo escribe en su caja (--row-h): asi una pantalla que
   fija otro --row-h no la descuadra. Al cruzar 960 px se queda en la misma
   fila de arriba.
   Cada fila va en una caja con translateY y su contenido dentro: asi la
   animacion de entrada (que tambien usa transform) y el desplazamiento de la
   cola al reordenar no pisan la posicion.

   `dragged(i)` (la que se arrastra) sube su caja por encima de las siguientes:
   cada una es su propio contexto de apilado.

   `scroller` (una ref a un elemento) cambia quien scrollea: la cola de "Ahora
   suena" vive en su propio contenedor, y entonces se escucha ESE scroll y se
   mide contra su caja en vez de contra la ventana.
   ------------------------------------------------------------------------- */

/* Alto de cada fila. DEBEN coincidir con --row-h de tokens.css. */
export const ROW_H_PHONE = 72;
export const ROW_H_PC = 56;
/* El alto de ahora: cambia al cruzar 960 px (el mismo matchMedia del shell). */
export const useRowH = () => (usePc() ? ROW_H_PC : ROW_H_PHONE);

const OVERSCAN = 6;
/* Lo que dura la cascada de entrada de la primera pintura. Pasado este margen
   las filas que monta el scroll ya no se animan. */
const INTRO_MS = 700;
/* Se mide la velocidad cada FAST_WINDOW ms (no evento a evento: un paso de
   rueda con scroll suave llega a 2 px/ms un instante pero solo recorre 100 px).
   Por encima de FAST_PX_MS la lista va a toda prisa y las miniaturas no se
   pintan hasta FAST_HOLD ms despues del ultimo tramo rapido. */
const FAST_WINDOW = 60;
const FAST_PX_MS = 2;
const FAST_HOLD = 140;

const VirtualList = forwardRef(function VirtualList(
  { count, active, getKey, renderRow, className, scroller, dragged },
  ref
) {
  const boxRef = useRef(null);
  const [range, setRange] = useState({ start: 0, end: 0 });
  const intro = useRef({ until: 0, from: 0 });
  const fast = useRef({ y: 0, t: 0, id: 0 });
  const rowH = useRowH();
  /* measure() corre tambien desde manejadores guardados: lee el alto de aqui. */
  const h = useRef(rowH);
  /* Fila de arriba de la ultima medida, con el alto que tenia entonces. */
  const topRow = useRef(0);

  const measure = useCallback(() => {
    const box = boxRef.current;
    if (!box) return;
    /* La ref del contenedor se engancha tras los layout effects de sus hijos:
       la primera medida puede caer aun sin el y cae a la ventana; el effect
       de abajo la repite ya con el. */
    const sc = scroller?.current;
    const top = sc ? sc.getBoundingClientRect().top : 0;
    const st = top - box.getBoundingClientRect().top;
    /* Cada miniatura que aparece repinta la capa de la lista: a toda prisa no
       se pintan (data-fast, listen.css). Un salto tras una pausa (volver a la
       pantalla) no es ir rapido: pasado el doble de la ventana no cuenta. */
    const f = fast.current;
    const now = performance.now();
    const dt = now - f.t;
    if (dt >= FAST_WINDOW) {
      if (dt < FAST_WINDOW * 2 && Math.abs(st - f.y) > FAST_PX_MS * dt) {
        box.dataset.fast = "";
        clearTimeout(f.id);
        f.id = setTimeout(() => delete box.dataset.fast, FAST_HOLD);
      }
      f.y = st;
      f.t = now;
    }
    topRow.current = Math.max(0, Math.floor(st / h.current));
    const next = visibleRange({
      scrollTop: st,
      viewport: sc ? sc.clientHeight : window.innerHeight,
      rowHeight: h.current,
      count,
      overscan: OVERSCAN,
    });
    /* Solo se repinta si cambia la ventana: el scroll dispara decenas de
       eventos por segundo y casi todos caen dentro de la misma ventana. */
    setRange((cur) => (cur.start === next.start && cur.end === next.end ? cur : next));
  }, [count, scroller]);

  /* Oculta (otra pantalla) la caja mide 0: no hay nada que calcular. Solo una
     lista que nunca se midio necesita medir antes de pintar; al volver, el
     scroll aun es el de la otra pantalla y el effect de abajo re-mide ya
     restaurado. */
  useLayoutEffect(() => {
    if (active && range.end === 0) measure();
  }, [active, measure]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!active) return undefined;
    /* App restaura el scroll de la pantalla en su layout effect, que corre
       DESPUES del de este hijo: se vuelve a medir con el scroll ya puesto. */
    measure();
    /* Coalescido por cuadro: un scroll rapido dispara el evento mucho mas
       seguido que una vez por cuadro, y measure() hace dos
       getBoundingClientRect (layout forzado) en cada llamada. Sin esto, una
       lista de 20k filas podia forzar ese layout varias veces por cuadro
       (P-large-library-scale-11). */
    const throttled = rafThrottle(measure);
    const target = scroller?.current || window;
    target.addEventListener("scroll", throttled, { passive: true });
    window.addEventListener("resize", throttled);
    return () => {
      throttled.cancel();
      target.removeEventListener("scroll", throttled);
      window.removeEventListener("resize", throttled);
    };
  }, [active, measure, scroller]);

  useEffect(() => () => clearTimeout(fast.current.id), []);

  /* Al cruzar 960 px cambia el alto: la fila que estaba arriba sigue arriba
     (entrar en la lista = fila x alto nuevo). Con la lista aun por debajo del
     borde no se mueve nada. */
  useLayoutEffect(() => {
    if (h.current === rowH) return;
    h.current = rowH;
    const box = boxRef.current;
    if (!box || !active) return;
    const sc = scroller?.current;
    if (topRow.current > 0) {
      const st = (sc ? sc.getBoundingClientRect().top : 0) - box.getBoundingClientRect().top;
      const now = sc ? sc.scrollTop : window.scrollY;
      (sc || window).scrollTo({ top: now + topRow.current * rowH - st, behavior: "instant" });
    }
    measure();
  }, [rowH]); // eslint-disable-line react-hooks/exhaustive-deps

  /* Centra la fila en el viewport. El hueco de la cabecera pegajosa no se
     descuenta: centrada queda lejos de ella en cualquier pantalla. */
  const scrollToIndex = useCallback(
    (i, instant) => {
      const box = boxRef.current;
      if (!box) return;
      const reduce = instant || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const sc = scroller?.current;
      const top = sc
        ? box.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop + (i + 0.5) * h.current - sc.clientHeight / 2
        : box.getBoundingClientRect().top + window.scrollY + (i + 0.5) * h.current - window.innerHeight / 2;
      (sc || window).scrollTo({ top: Math.max(0, top), behavior: reduce ? "auto" : "smooth" });
    },
    [scroller]
  );

  useImperativeHandle(ref, () => ({ scrollToIndex }), [scrollToIndex]);

  /* Teclado en la lista virtual: solo las flechas de fila, no las del asa de
     reordenar (esa ya consume el evento) ni las de un campo de texto. */
  const onKeyDown = (e) => {
    const sc = scroller?.current;
    const page = Math.max(1, Math.floor((sc ? sc.clientHeight : window.innerHeight) / rowH) - 1);
    listKey(e, ".vrow", count, page, (next) => {
      const find = () => boxRef.current?.querySelector(`[data-index="${next}"] button`);
      /* Montada: el foco nativo la trae a la vista con el desplazamiento minimo. */
      const now = find();
      if (now) return now.focus();
      /* Fuera de la ventana: salto SIN animar (con el scroll suave la fila con
         foco se desmonta antes de que llegue la nueva y el foco cae al body) y
         se enfoca en cuanto el scroll la monte. */
      scrollToIndex(next, true);
      let k = 0;
      const tick = () => {
        const at = find();
        if (at) at.focus({ preventScroll: true });
        else if (++k < 30) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  };

  /* El conteo puede bajar entre el render y el layout effect que re-mide. */
  const end = Math.min(range.end, count);
  const start = Math.min(range.start, end);
  const now = performance.now();
  if (end > start && intro.current.until === 0) {
    intro.current = { until: now + INTRO_MS, from: start };
  }
  const entering = now < intro.current.until;

  const rows = [];
  for (let i = start; i < end; i++) {
    const key = getKey(i);
    rows.push(
      <div
        key={key}
        className={cx("vrow", dragged?.(i) && "vrow--drag")}
        role="listitem"
        aria-posinset={i + 1}
        aria-setsize={count}
        data-index={i}
        tabIndex={-1}
        style={{ transform: `translateY(${i * rowH}px)` }}
      >
        {renderRow(i, entering ? Math.max(0, i - intro.current.from) : undefined)}
      </div>
    );
  }

  return (
    <div
      ref={boxRef}
      className={cx("vlist", className)}
      role="list"
      style={{ height: count * rowH, "--row-h": `${rowH}px` }}
      onKeyDown={onKeyDown}
    >
      {rows}
    </div>
  );
});

export default VirtualList;
