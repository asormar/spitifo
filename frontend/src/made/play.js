import { engine as appEngine } from "../player/engine.js";
import { isOnline } from "../shared/online.js";
import { songIdOf } from "../shared/songId.js";
import { matchSong } from "./match.js";
import { canPlay, previewOf, trackOf } from "./tracks.js";

/* ---------------------------------------------------------------------------
   REPRODUCIR LAS LISTAS

   `playSongs` arma la cola. `follow` acompana al motor mientras suena una
   cancion de las listas que aun no tiene id guardable:
     - al sonar, se le pone su id (`sid`) sin tocar el audio: asi la escucha se
       apunta con la misma clave que tendra si se guarda;
     - si falla, se pregunta por que. Que no exista entera se arregla solo con
       su avance de 30 s; ocupado o sin red lo cuenta StreamErrors.
   ------------------------------------------------------------------------- */

export const NONE_OFFLINE = "Sin conexión. Ninguna de estas canciones está descargada.";
export const ONE_OFFLINE = "Sin conexión. Esta canción no está descargada.";
export const PREVIEWS_OFFLINE = "Sin conexión. Los avances necesitan red.";

/* `at`: el indice en `songs` de la que se toco; sin el, la primera (o una al
   azar con `shuffle`). Devuelve si empezo a sonar algo. */
export function playSongs(songs, {
  at = -1, shuffle = false, mode = "full", source = null, lib, online = isOnline(), show = () => {},
  engine = appEngine, random = Math.random,
} = {}) {
  if (!songs.length) return false;
  let list = songs;
  if (!online) {
    if (mode === "preview") {
      show(PREVIEWS_OFFLINE);
      return false;
    }
    if (at >= 0 && !canPlay(songs[at], lib, false)) {
      show(ONE_OFFLINE);
      return false;
    }
    list = songs.filter((t) => canPlay(t, lib, false));
    if (!list.length) {
      show(NONE_OFFLINE);
      return false;
    }
  }
  const queue = list.map((t) => trackOf(t, lib, mode));
  if (shuffle) engine.setShuffle(true);
  const index = at >= 0 ? list.indexOf(songs[at])
    : engine.getState().shuffle ? Math.floor(random() * queue.length) : 0;
  engine.play(queue[index], { queue, index, restart: true, source });
  return true;
}

/* Una pista de las listas que aun no tiene id guardable. */
export const isPending = (track) => Boolean(track?.made && !track.sid && track.kind === "stream");

/* Por que no suena: "none", "busy" u "offline"; null si si existe. */
export const whyFailed = (track) =>
  matchSong(track.made, { first: true }).then(() => null, (e) => e.code || "busy");

/* La ruta del avance redirige a otro dominio: sin seguirla se sabe si lo hay. */
async function previewStatus(src, fetchFn) {
  try {
    const r = await fetchFn(src, { redirect: "manual" });
    return r.type === "opaqueredirect" || (r.status >= 200 && r.status < 400) ? 200 : r.status;
  } catch {
    return 0;
  }
}

export function createFollower(engine, { match = matchSong, fetchFn = (...a) => fetch(...a), online = isOnline } = {}) {
  let show = () => {};
  let asked = null;
  let retried = null;
  let was = engine.getState();

  const still = (key) => engine.getState().track?.key === key;

  const identify = (track) => {
    if (asked === track.key) return;
    asked = track.key;
    match(track.made, { first: true }).then(
      (full) => engine.replace(track.key, { ...track, sid: songIdOf(full), result: full }),
      () => {
        if (asked === track.key) asked = null;
      }
    );
  };

  const explain = (track) => {
    match(track.made, { first: true }).then(
      () => {
        /* Si existe: una peticion nueva, una vez. */
        if (!still(track.key) || !engine.getState().failed || retried === track.key) return;
        retried = track.key;
        engine.reloadAt(engine.getState().time);
      },
      (e) => {
        if (e.code !== "none" || !still(track.key)) return;
        engine.replace(track.key, previewOf(track.made));
        show(`No encontramos entera «${track.title}». Suena el avance de 30 s.`);
      }
    );
  };

  const noPreview = async (track) => {
    const status = online() ? await previewStatus(track.src, fetchFn) : -1;
    if (!still(track.key) || !engine.getState().failed) return;
    if (status === 200 && retried !== track.key) {
      retried = track.key;
      engine.reloadAt(0);
    } else if (status === 404) {
      show(`No hay avance de «${track.title}».`);
      engine.next("end");
    } else {
      show(status === -1 ? PREVIEWS_OFFLINE : "No se pudo cargar el avance. Prueba otra vez en un momento.");
    }
  };

  const onState = () => {
    const last = was;
    was = engine.getState();
    const { track, playing, buffering, failed } = was;
    if (track?.key !== retried && !failed) retried = null;
    if (!track?.made) return;
    if (failed) {
      if (last.failed && last.track?.key === track.key) return;
      if (track.kind === "preview") noPreview(track);
      else if (isPending(track)) explain(track);
    } else if (playing && !buffering && isPending(track)) identify(track);
  };

  engine.subscribeState(onState);
  return {
    listen: (fn) => {
      show = fn;
      onState();
    },
  };
}

let follower = null;
/* Idempotente: la llama StreamErrors en cuanto el motor lleva una de estas
   (tambien una sesion retomada al abrir la app). */
export function follow(show) {
  follower ||= createFollower(appEngine);
  follower.listen(show);
}
