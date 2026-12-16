import { useEffect, useRef, useSyncExternalStore } from "react";
import { useEngine } from "../player/useEngine.js";
import { androidLikes } from "../player/androidLikes.js";
import { useSaveTarget } from "./saveSong.js";
import { useListen } from "./ListenProvider.jsx";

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
  const entries = listen?.model?.entries;
  const playGroup = listen?.ctx?.playGroup;
  useEffect(() => {
    if (!pending || !entries?.length || !playGroup) return;
    if (androidLikes.takeShuffle()) playGroup(entries, true, "library:");
  }, [pending, entries, playGroup]);

  return null;
}
