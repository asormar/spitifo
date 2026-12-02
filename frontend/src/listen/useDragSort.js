import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { clamp } from "../shared/ui.jsx";
import { lostCapture } from "../shared/gestures.js";
import { HAPTIC, haptic } from "../shared/haptics.js";
import { motion } from "../shared/motion.js";
import { useRowH } from "./VirtualList.jsx";

/* ---------------------------------------------------------------------------
   REORDENAR ARRASTRANDO

   La cola y las listas de reproduccion se reordenan igual: arrastrar el asa
   mueve la fila con translateY siguiendo al dedo; las filas de en medio se
   corren una fila para abrir hueco donde va a caer. Aqui vive esa logica, una
   sola vez. Quien la usa solo dice que hacer al soltar (`onMove`) y entre que
   posiciones se puede mover (`first`..`last`).

   `onMove(from, to)` solo se llama al soltar (o con una flecha) y devuelve si
   movio algo. Mientras se arrastra, los datos reales no cambian: cancelar es
   soltar y ya.

   Dentro de la biblioteca la pagina es quien scrollea; en "Ahora suena" lo hace su
   propio contenedor, que llega como `scroller` (una ref). Todo lo que mira el
   scroll (el arrastre y su desplazamiento automatico) pasa por `scrollEl`.
   `watch` es lo que cambia cuando el orden cambia (el arreglo de datos): con
   el teclado, mover una fila la saca del DOM y la vuelve a meter, y el foco se
   recupera en el asa de esa misma fila al llegar el nuevo `watch`.
   ------------------------------------------------------------------------- */

/* Franja del borde del viewport donde el arrastre desplaza la pagina. */
const EDGE = 56;

export function useDragSort({ scroller, first, last, onMove, watch }) {
  /* { from, dy }: `from` es la posicion de la fila y `dy` lo que se ha movido,
     descontando lo que scrollea la pagina. La referencia guarda lo mismo para
     los manejadores, que no pueden fiarse de un render que quiza no ha llegado
     todavia. */
  const [drag, setDrag] = useState(null);
  /* El alto de fila de la lista virtual: 72 en el movil, 56 desde 960 px. */
  const rowH = useRowH();
  const dragRef = useRef(null);
  const pointer = useRef(null);
  const handles = useRef(new Map());
  const refocus = useRef(null);
  /* Los manejadores guardados de un render viejo leen el `onMove` de ahora. */
  const move = useRef(null);
  move.current = onMove;
  const still = useRef({ watch: null, rows: [] });

  const scrollEl = () => scroller?.current || window;
  const scrolled = () => scroller?.current?.scrollTop ?? window.scrollY;

  const setDragged = (next) => {
    dragRef.current = next;
    setDrag(next);
  };
  const travelled = () => pointer.current.y - pointer.current.y0 + (scrolled() - pointer.current.s0);
  const landing = (d) => clamp(d.from + Math.round(d.dy / rowH), first, last);

  const dragging = drag !== null;
  const to = dragging ? landing(drag) : -1;

  /* Cerca del borde de arriba o abajo la pagina se desplaza sola. El borde de
     arriba cuenta desde la barra pegajosa, que es lo que realmente tapa. */
  useEffect(() => {
    if (!dragging) return undefined;
    let raf = requestAnimationFrame(function tick() {
      const p = pointer.current;
      const d = dragRef.current;
      if (p && d) {
        const top = p.inset + EDGE;
        const bottom = p.bottom - EDGE;
        const speed = p.y < top ? (p.y - top) / EDGE : p.y > bottom ? (p.y - bottom) / EDGE : 0;
        if (speed) {
          /* Cuadratico (§8): empieza suave y acelera solo si el dedo insiste. */
          const mag = clamp(Math.abs(speed), 0, 1);
          scrollEl().scrollBy(0, Math.round(Math.sign(speed) * mag * mag * 24));
          setDragged({ ...d, dy: travelled() });
        }
      }
      raf = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(raf);
  }, [dragging]);

  useLayoutEffect(() => {
    if (refocus.current === null) return;
    handles.current.get(refocus.current)?.focus();
    refocus.current = null;
  }, [watch]);

  /* `id` identifica la fila (su clave) para devolverle el foco. */
  const handleRef = (id) => (el) => (el ? handles.current.set(id, el) : handles.current.delete(id));

  const handlePropsFor = (id, pos) => ({
    onPointerDown(e) {
      if (e.button > 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      const sc = scroller?.current;
      pointer.current = {
        y0: e.clientY,
        y: e.clientY,
        s0: scrolled(),
        inset: sc ? sc.getBoundingClientRect().top : document.querySelector(".topbar")?.getBoundingClientRect().bottom ?? 0,
        /* Sin contenedor, hasta el borde de arriba del reproductor flotante. */
        bottom: sc
          ? sc.getBoundingClientRect().bottom
          : document.querySelector('.dock[data-state="open"], .mini[data-state="open"]')?.getBoundingClientRect().top ??
            window.innerHeight,
      };
      setDragged({ from: pos, dy: 0 });
    },
    onPointerMove(e) {
      if (!dragRef.current) return;
      pointer.current.y = e.clientY;
      setDragged({ ...dragRef.current, dy: travelled() });
    },
    onPointerUp(e) {
      const d = dragRef.current;
      if (!d) return;
      setDragged(null);
      const dest = landing(d);
      if (dest === d.from) return;
      if (move.current(d.from, dest)) {
        /* Confirmacion discreta y asiento con un leve rebote, en vez del salto. */
        haptic(HAPTIC.CONFIRM);
        const row = e.currentTarget.closest?.(".qrow");
        const dur = motion(280);
        if (row && dur) {
          row.animate(
            [{ transform: "scale(1.035)" }, { transform: "none" }],
            { duration: dur, easing: "cubic-bezier(.2,1.3,.4,1)" }
          );
        }
      }
    },
    onPointerCancel() {
      setDragged(null);
    },
    /* La fila vuelve a su sitio, como al cancelar: no se reordena nada. */
    onLostPointerCapture: lostCapture(() => setDragged(null)),
    onKeyDown(e) {
      const step = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
      if (!step) return;
      e.preventDefault();
      if (move.current(pos, pos + step)) {
        haptic(HAPTIC.CONFIRM);
        refocus.current = id;
      }
    },
  });

  /* Las filas entre el origen y el destino se corren una fila hacia el hueco
     que deja la arrastrada. */
  const transformFor = (pos) => {
    if (!drag) return undefined;
    if (pos === drag.from) return `translateY(${drag.dy}px) scale(1.035)`;
    if (drag.from < to && pos > drag.from && pos <= to) return `translateY(${-rowH}px)`;
    if (drag.from > to && pos >= to && pos < drag.from) return `translateY(${rowH}px)`;
    return undefined;
  };

  const isDragged = (pos) => dragging && drag.from === pos;

  /* El objeto `drag` de una fila ({ transform, dragging, handleRef, handleProps }).
     Fuera de un arrastre es el mismo entre renders (se rehace al cambiar `watch`),
     asi una fila memo no se repinta cuando otra entra en la ventana al scrollear. */
  const dragFor = (id, pos) => {
    const make = () => ({
      transform: transformFor(pos),
      dragging: isDragged(pos),
      handleRef: handleRef(id),
      handleProps: handlePropsFor(id, pos),
    });
    if (dragging) return make();
    if (still.current.watch !== watch) still.current = { watch, rows: [] };
    return (still.current.rows[pos] ??= make());
  };

  return {
    dragging,
    isDragged,
    handleRef,
    handlePropsFor,
    transformFor,
    dragFor,
  };
}
