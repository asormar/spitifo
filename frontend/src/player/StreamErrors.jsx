import { useEffect, useState } from "react";
import { Icon } from "../shared/icons.jsx";
import { engine } from "./engine.js";
import { useEngine } from "./useEngine.js";
import { isOnline, netFail, useOnline } from "../shared/online.js";
import { missingNotice, offlineNotice } from "../listen/offline.js";
import { imports } from "../import/importStore.js";
import { useNav } from "../app/useNav.js";
import { useShow } from "../listen/Notice.jsx";
import { useSaving } from "../made/saving.js";
import "./streamErrors.css";

/* ---------------------------------------------------------------------------
   AVISO DE UN STREAM (R2-robustez)

   El motor ya publica `buffering`/`stalled`/`failed`; aca solo se traduce a lo
   que ve el usuario. Panel propio (no el toast de Notice.jsx): "red lenta" no
   tiene una duracion fija y el fallo se queda hasta que se resuelve, no 5 s.
   Nunca tapa los controles (mismo sitio que .lnotice, por encima del
   mini-reproductor). Solo para streams (YouTube, Internet Archive): un archivo
   de la biblioteca tiene su propio camino de error.
   ------------------------------------------------------------------------- */

let pending; /* pista con el reintento en cola: su fallo aun no se anuncia */

/* Una cancion de las listas que aun no se sabe si existe entera: por que falla
   lo averigua made/play.js, y tambien lo que se hace despues. */
const unmatched = (track) => Boolean(track?.made && !track.sid);
const loadPlay = () => import("../made/play.js");

/* Un reintento automatico por pista que falla sonando (o cargando): en pausa no
   arranca solo. Sin red no se pide nada: la recarga que hace el motor al volver
   (`online`) es ese unico intento. Volver a cambiar de pista lo devuelve. */
function bindAutoRetry() {
  let last = engine.getState();
  let spent;
  return engine.subscribeState(() => {
    const was = last;
    last = engine.getState();
    const { track, failed, time } = last;
    if (track?.key !== spent) spent = undefined;
    if (!failed || was.failed || track?.kind !== "stream" || unmatched(track)) return;
    const offline = !isOnline();
    /* Con navigator.onLine en true puede no haber internet (X60): se pregunta
       al backend y, si no hay, el aviso pasa al de «Sin conexión». */
    if (!offline) netFail();
    if (spent || (!offline && !was.playing && !was.buffering)) return;
    spent = track.key;
    if (offline) return;
    /* En otra tarea: el rechazo de play() de este mismo fallo llega antes y no
       se confunde con el del reintento. Si para entonces ya hay otra pista (o
       el motor se recupero solo), no se toca. */
    pending = track.key;
    setTimeout(() => {
      pending = undefined;
      const now = engine.getState();
      if (now.failed && now.track?.key === spent) engine.reloadAt(time);
    });
  });
}

/* Una importada sin fuente suena por /api/import/stream, que busca al vuelo:
   si falla, hay que saber si «no existe» o «no se pudo buscar ahora». */
const importProbe = (track) =>
  track?.sid?.startsWith("imp:") && typeof track.src === "string" && track.src.includes("/import/stream/")
    ? track.src
    : null;

export default function StreamErrors() {
  useEffect(bindAutoRetry, []);
  const track = useEngine((s) => s.track);
  const stalled = useEngine((s) => s.stalled);
  const failed = useEngine((s) => s.failed);
  const online = useOnline();
  const nav = useNav();
  const [why, setWhy] = useState(null);
  const made = failed && track?.kind === "stream" && unmatched(track) ? track : null;
  const probe = made?.key ?? (failed ? importProbe(track) : null);
  const show = useShow();
  const saving = useSaving();
  const isMade = Boolean(track?.made);
  useEffect(() => {
    if (isMade) loadPlay().then((m) => m.follow(show), () => {});
  }, [isMade, show]);
  useEffect(() => {
    setWhy(null);
    if (!probe) return undefined;
    let live = true;
    (made ? loadPlay().then((m) => m.whyFailed(made)) : imports.whyFailed(probe)).then((w) => live && setWhy(w), () => {});
    return () => {
      live = false;
    };
  }, [probe]);

  if (track?.kind !== "stream" || (!stalled && !failed)) {
    /* Guardar varias canciones de una lista tarda: se dice aqui, sin tapar nada. */
    if (!saving.total) return null;
    return (
      <div className="stream-note">
        <span className="stream-note__card" role="status">
          <span className="sp" aria-hidden="true" />
          <span>{`Guardando ${Math.min(saving.done + 1, saving.total)} de ${saving.total}…`}</span>
        </span>
      </div>
    );
  }

  /* Recarga la pista actual (una peticion nueva, no resume() sobre el mismo
     audio): una URL de stream caducada necesita volver a resolverse. */
  const retry = () => engine.reloadAt(engine.getState().time);
  const title = track.title || "esta canción";

  if (failed) {
    /* Un `alert` que entra en la pagina ya se lee, aunque dure un instante. */
    if (pending === track.key || (made && online && !["busy", "offline"].includes(why))) return null;
    const offline = !online || why === "offline";
    const text = why === "not_found" ? missingNotice({ title })
      : why === "busy" ? `No se pudo buscar dónde escuchar «${title}» ahora. Prueba otra vez en un momento.`
        : "No se pudo seguir reproduciendo.";
    return (
      <div className="stream-note">
        <span className="stream-note__card is-err" role="alert">
          <Icon name="Warning" size="md" />
          {offline ? (
            <>
              <span>{offlineNotice({ title })}</span>
              {/* Lo descargado se escucha sin red: Tu biblioteca. */}
              <button type="button" className="stream-note__act" onClick={() => nav.goTab("library")}>
                Ver tus descargas
              </button>
            </>
          ) : (
            <>
              <span>{text}</span>
              {why !== "not_found" && (
                <button type="button" className="stream-note__act" onClick={retry}>
                  Reintentar
                </button>
              )}
            </>
          )}
        </span>
      </div>
    );
  }

  return (
    <div className="stream-note">
      <span className="stream-note__card" role="status">
        <Icon name="Warning" size="md" />
        <span>Red lenta. Seguimos esperando…</span>
      </span>
    </div>
  );
}
