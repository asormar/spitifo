import { useEffect, useRef, useSyncExternalStore } from "react";
import { useEngine } from "../player/useEngine.js";
import { androidLikes, shuffleAction } from "../player/androidLikes.js";
import { useSaveTarget } from "./saveSong.js";
import { saved, useSaved } from "./saved.js";
import { useListen } from "./ListenProvider.jsx";
import { EMPTY_LIBRARY } from "./library.js";

/* ---------------------------------------------------------------------------
   PUENTE DEL CORAZON (ANDROID)

   No pinta nada. Usa el mismo useSaveTarget que el corazon de «Ahora suena»
   para la pista actual y lo publica en androidLikes, de donde lo lee el puente
   de la notificacion y los widgets. Quitar una cancion con archivo sigue
   preguntando dentro de la app, igual que con el corazon de la app.
   «Mezclar Me gusta» reproduce la biblioteca en aleatorio, como el boton
   Aleatorio de la pagina de la biblioteca, en cuanto esta cargada.
   ------------------------------------------------------------------------- */

export default function AndroidLikes() {
  const track = useEngine((s) => s.track);
  const { show, filled, toggle } = useSaveTarget({ track });
  const listen = useListen();
  const toggleRef = useRef(toggle);
  toggleRef.current = toggle;

  useEffect(() => {
    androidLikes.publish({ show, filled }, () => toggleRef.current());
  }, [show, filled]);
  useEffect(() => () => androidLikes.clear(), []);

  const pending = useSyncExternalStore(androidLikes.subscribe, androidLikes.shufflePending);
  const savedSettled = useSaved((s) => s.ready || s.error);
  const libReady = listen?.model?.ready;
  const entries = listen?.model?.entries;
  /* Con canciones no hace falta esperar a las guardadas; sin ellas, se piden
     aqui por si /api/library fallo y App.jsx nunca llego a pedirlas. */
  const ready = libReady && (entries?.length > 0 || savedSettled);
  useEffect(() => {
    if (pending && libReady && !savedSettled) saved.load();
  }, [pending, libReady, savedSettled]);
  const playGroup = listen?.ctx?.playGroup;
  const notify = listen?.ctx?.show;
  useEffect(() => {
    const action = shuffleAction(pending, ready, entries?.length ?? 0);
    if (action === "wait" || !playGroup) return;
    if (!androidLikes.takeShuffle()) return;
    if (action === "empty") notify?.(EMPTY_LIBRARY);
    else playGroup(entries, true, "library:");
  }, [pending, ready, entries, playGroup, notify]);

  return null;
}
