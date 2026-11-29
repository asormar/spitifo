import React, { useLayoutEffect, useRef } from "react";
import { libraryError } from "./libraryError.js";

/* Estado de la biblioteca sobre las pantallas: actualizando, o sin poder
   cargar con la lista a la vista. La region viva esta siempre montada: muchos
   lectores no anuncian una que nace con el texto dentro. */
export default function LibraryStrip({ pending, error, code, onRetry, openSettings }) {
  const fail = !pending && error && libraryError(code, onRetry, openSettings);
  return (
    <div
      className={pending ? "lib-sync" : fail ? "lib-sync lib-sync--error" : undefined}
      role="status"
      aria-live="polite"
    >
      {pending && "Actualizando biblioteca…"}
      {fail && (
        <>
          {fail.text}
          <StripButton onClick={fail.run}>{fail.label}</StripButton>
        </>
      )}
    </div>
  );
}

/* Si se va con el foco encima, el foco pasa a la pantalla activa (el destino
   del enlace de salto) en vez de caer a <body>. La limpieza de un efecto de
   layout corre con el boton todavia en el documento. */
function StripButton({ onClick, children }) {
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
    <button ref={ref} type="button" className="vf" onClick={onClick}>
      {children}
    </button>
  );
}
