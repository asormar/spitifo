/* ---------------------------------------------------------------------------
   ME GUSTA PARA EL PUENTE DE ANDROID

   El corazon de la pantalla de bloqueo y de los widgets necesita lo mismo que
   el de la app (useSaveTarget), pero el puente (androidMedia.js) no es React.
   Este almacen pequeno los une: AndroidLikes.jsx, montado dentro del
   ListenProvider, publica si la pista actual se puede guardar, si ya lo esta y
   como cambiarlo; el puente lo lee y lo manda a Kotlin. «Mezclar Me gusta» del
   widget llega antes de que la biblioteca cargue: se apunta y se ejecuta en
   cuanto el componente la tiene.
   Sin window ni document: se prueba en Node.
   ------------------------------------------------------------------------- */

/* Qué hacer con una orden «Mezclar Me gusta» del widget: esperar mientras la
   biblioteca no está lista; reproducir si hay canciones; o soltarla con aviso
   si ya cargó y está vacía (no debe quedarse pendiente y saltar más tarde). */
export function shuffleAction(pending, ready, count) {
  if (!pending || !ready) return "wait";
  return count > 0 ? "play" : "empty";
}

export function createAndroidLikes() {
  /* { show, filled } de la pista actual, o null si nadie lo ha publicado. */
  let heart = null;
  let toggle = null;
  let shuffleRequested = false;
  const listeners = new Set();
  const emit = () => listeners.forEach((fn) => fn());

  return {
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    /* Solo avisa si cambia lo que se ve: la funcion se cambia sin avisar. */
    publish(next, onToggle) {
      toggle = onToggle || null;
      const show = Boolean(next?.show);
      const filled = show && Boolean(next?.filled);
      if (heart && heart.show === show && heart.filled === filled) return;
      heart = { show, filled };
      emit();
    },
    clear() {
      toggle = null;
      if (heart === null) return;
      heart = null;
      emit();
    },
    /* true / false, o null si la pista no se puede guardar (un avance). */
    liked: () => (heart?.show ? heart.filled : null),
    toggle() {
      if (!heart?.show || !toggle) return false;
      toggle();
      return true;
    },
    requestShuffle() {
      shuffleRequested = true;
      emit();
    },
    /* El componente la consume cuando ya puede cumplirla. */
    takeShuffle() {
      const had = shuffleRequested;
      shuffleRequested = false;
      return had;
    },
    shufflePending: () => shuffleRequested,
  };
}

export const androidLikes = createAndroidLikes();
