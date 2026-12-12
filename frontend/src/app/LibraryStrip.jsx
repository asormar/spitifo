import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { libraryError, loadingText, okText } from "./libraryError.js";
import { motionAfter } from "../shared/motion.js";
import { nudge } from "../shared/nudge.js";

const pendingText = "Actualizando biblioteca…";
const readingText = "Leyendo tus canciones";
/* 1240 -> «1.240»: el separador de millares tambien con cuatro cifras. */
const num = (n) => String(n).replace(/\B(?=(\d{3})+$)/g, ".");

/* Estado de la biblioteca sobre las pantallas: actualizando, o sin poder
   cargar con la lista a la vista. La region viva esta siempre montada: muchos
   lectores no anuncian una que nace con el texto dentro. */
export default function LibraryStrip({ pending, progress, error, code, onRetry, openSettings }) {
  const fail = !pending && error && libraryError(code, onRetry, openSettings);
  const [phase, setPhase] = useState("");
  const strip = useRef(null);
  /* Primer escaneo: al acabar, «Biblioteca lista» unos segundos. El contador
     cambia cada segundo y va oculto al lector, que solo oye el principio y el
     final. */
  const [done, setDone] = useState(0);
  const total = useRef(0);
  useEffect(() => {
    if (progress) return void (total.current = progress.total);
    if (!total.current) return;
    setDone(total.current);
    total.current = 0;
    const id = setTimeout(setDone, 2500, 0);
    return () => clearTimeout(id);
  }, [progress]);

  /* FLIP: la franja va en el flujo, asi que al irse las pantallas suben. Se
     las tiene abajo con transform y se sueltan con la curva de mover. Aqui no
     se espera a la animacion: con movimiento reducido la hoja de estilos la
     anula y este mismo codigo corre sin temporizadores colgados. */
  const flip = () => {
    const el = strip.current;
    const screens = document.querySelector?.(".screens");
    if (!el || !screens?.style) return;
    const dy = el.offsetHeight + parseFloat(getComputedStyle?.(el).marginBottom || 0);
    if (!dy) return;
    screens.style.transition = "none";
    screens.style.transform = `translateY(${dy}px)`;
    screens.offsetWidth;
    screens.style.transition = "transform var(--t-move) var(--ease)";
    screens.style.transform = "";
    /* Al acabar, las pantallas vuelven sin transicion propia. */
    motionAfter(() => {
      screens.style.transition = "";
    }, 360);
  };

  /* `run` devuelve una promesa que resuelve verdadero solo si la carga dio
     lista. Mientras corre, el texto y el boton son propios de la franja: App
     ya puede haber limpiado `error` sin que se pierda el resultado. */
  const retry = async (f) => {
    setPhase("load");
    let ok = false;
    try {
      ok = !!await f.run();
    } catch {
      /* El fallo ya se cuenta con el texto de error. */
    }
    if (ok) {
      setPhase("ok");
      motionAfter(() => {
        setPhase("out");
        motionAfter(() => {
          flip();
          setPhase("");
        }, 180);
      }, 900);
    } else {
      setPhase("");
      nudge(strip.current);
    }
  };

  const shown = phase ? { text: phase === "load" ? loadingText : okText } : fail;
  return (
    <div
      ref={strip}
      className={
        shown
          ? `lib-sync lib-sync--error${phase === "out" ? " lib-sync--exit" : ""}`
          : pending || done
            ? `lib-sync${progress ? " lib-sync--read" : ""}`
            : undefined
      }
      role="status"
      aria-live="polite"
    >
      {shown && (
        <div className="lib-sync__in">
          <span className="swap" key={shown.text}>
            {shown.text}
          </span>
          {phase === "load" ? (
            <StripButton disabled>
              <span className="spin lib-sync__sp" />
            </StripButton>
          ) : phase ? null : (
            <StripButton
              onClick={code === "reconnect_required" ? fail.run : () => retry(fail)}
            >
              {fail.label}
            </StripButton>
          )}
        </div>
      )}
      {!shown && pending && !progress && pendingText}
      {!shown && pending && progress && (
        <>
          <span>
            {readingText}
            <span aria-hidden="true">{` · ${num(progress.read)} de ${num(progress.total)}`}</span>
          </span>
          <span className="lib-sync__bar">
            <i style={{ width: `${(progress.read / progress.total) * 100}%` }} />
          </span>
          <span>Ya puedes reproducir. Los datos que faltan aparecen solos.</span>
        </>
      )}
      {!shown && !pending && done > 0 && `Biblioteca lista · ${num(done)} canciones`}
    </div>
  );
}

/* La franja vive dentro de <main>, que es inert con «Ahora suena» ampliada: ahi
   un lector no anuncia su region. Esta, fuera de <main> y sin pintar nada,
   dice lo mismo mientras tanto. Lo que ya estaba al ampliarse no se repite:
   eso lo dijo la franja. El reintento no sale aqui (su boton no se alcanza). */
export function StripAnnounce({ full, pending, error, code }) {
  const now = pending ? pendingText : error ? libraryError(code).text : "";
  const before = useRef(now);
  if (!full) before.current = now;
  return (
    <p className="sr-only" role="status" aria-live="polite">
      {full && now !== before.current ? now : ""}
    </p>
  );
}

/* Si se va con el foco encima, el foco pasa a la pantalla activa (el destino
   del enlace de salto) en vez de caer a <body>. La limpieza de un efecto de
   layout corre con el boton todavia en el documento. */
function StripButton({ onClick, children, disabled }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const button = ref.current;
    return () => {
      if (document.activeElement === button) {
        document.getElementById("main-content")?.focus({ preventScroll: true });
      }
    };
  }, []);
  return (
    <button ref={ref} type="button" className="vf" disabled={disabled} onClick={onClick}>
      {children}
    </button>
  );
}
