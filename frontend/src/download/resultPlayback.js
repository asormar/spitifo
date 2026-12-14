import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { rowKey } from "../shared/api.js";
import { useShow } from "../listen/Notice.jsx";
import { engine } from "../player/engine.js";
import { useEngine } from "../player/useEngine.js";
import { prepareStream } from "./api.js";
import { listenArchive } from "./ArchiveListenButton.jsx";
import { resolveResult } from "./resolveResult.js";
import { rowPlayPlan } from "./rowPlayPlan.js";
import { mainArtist } from "./searchQueue.js";
import { fetchTrackMatch } from "./searchWaves.js";
import { auditionKey, canStream, previewKey, previewTrack, streamKey, streamQueue, streamTrack } from "./streamTrack.js";

/* ---------------------------------------------------------------------------
   TOQUE DE UNA FILA DE BUSCAR

   Los botones que habia en la fila se juntan aqui: la misma cola de StreamButton,
   la misma verificacion de ArchiveListenButton y la misma pista de PreviewButton.
   La decision de cual usar vive en rowPlayPlan.js (puro). Resolver es asincrono:
   un numero de intento descarta respuestas viejas y desmontar aborta la peticion,
   asi una busqueda nueva no deja la fila «buscando…» colgada.
   ------------------------------------------------------------------------- */

/* Tiempo del raton quieto sobre una fila antes de preparar su stream: pasar
   por encima de camino a otra cosa no gasta una peticion a YouTube. */
export const HOVER_INTENT_MS = 150;

/* Un dedo que empieza a desplazar la lista tambien baja sobre una fila, pero
   el navegador lo convierte en scroll (pointercancel) en unas decenas de ms:
   esperar esto antes de preparar evita gastar datos en cada desplazamiento,
   y un toque (~70-120 ms) sigue llegando con ventaja. */
export const TOUCH_INTENT_MS = 40;

/* Los avisos de puntero de una fila: el boton del raton llama a `warm` en el
   acto, el dedo tras `TOUCH_INTENT_MS` si no se convirtio en scroll, y el
   raton (no el dedo) que se queda `delay` ms encima, tambien. */
export function pointerIntent(warm, delay = HOVER_INTENT_MS) {
  let timer;
  const cancel = () => clearTimeout(timer);
  return {
    cancel,
    handlers: {
      onPointerDown: (e) => {
        cancel();
        if (e?.pointerType === "mouse") warm();
        else timer = setTimeout(warm, TOUCH_INTENT_MS);
      },
      onPointerCancel: cancel,
      onPointerEnter: (e) => {
        if (e?.pointerType !== "mouse") return;
        cancel();
        timer = setTimeout(warm, delay);
      },
      onPointerLeave: cancel,
    },
  };
}

/* Clave del motor para esta fila, segun lo que vaya a sonar. */
export function rowTrackKey(t) {
  const plan = rowPlayPlan(t);
  if (plan === "stream") return streamKey(t.extra?.webpage_url);
  if (plan === "archive") return auditionKey(t);
  if (plan === "preview" || plan === "eager") return previewKey(t);
  return null;
}

/* ¿Es esta fila la pista que suena ahora? Puro: con la foto del motor y la
   clave/rowKey ya calculadas decide si el toque debe alternar pausa en vez de
   empezar de nuevo. En los resultados que hay que resolver `key` es null (la
   clave definitiva no se conoce hasta que llega la respuesta), asi que ahi se
   compara por el rowKey del resultado guardado en la pista del motor. */
export function isMine(state, { key, rk }) {
  if (!state?.track) return false;
  if (key && state.track.key === key) return true;
  return Boolean(rk) && rowKey(state.track.result) === rk;
}

/* La misma pista, pero para la cola del menu ⋯: resuelve primero si hace falta
   y deja que el motor decida si la pone a continuacion o al final. */
export async function resultTrackFor(t, { query = "", source = null } = {}) {
  const plan = rowPlayPlan(t);
  if (plan === "stream") return streamTrack(t, source);
  if (plan === "preview") return previewTrack(t);
  if (plan === "archive") {
    let track = null;
    const ok = await listenArchive(t, query || t.title, {
      player: { play: (pista) => { track = pista; } },
    });
    return ok ? track : null;
  }
  if (plan === "resolve" || plan === "eager") {
    const full = plan === "eager" ? await fetchTrackMatch(t, undefined, true) : await resolveResult(t, query);
    if (canStream(full)) return streamTrack(full, source);
    if (full?.preview_url || t.preview_url) {
      return previewTrack({ ...t, preview_url: full?.preview_url || t.preview_url });
    }
  }
  return null;
}

/* La cola llega como lista o como funcion que la devuelve: Buscar pasa una
   funcion estable para que un lote nuevo no repinte todas las filas (memo);
   la lista se lee recien al tocar. */
export const queueOf = (queue) => (typeof queue === "function" ? queue() : queue);

/* `afterQueue` (solo la lista de canciones de Buscar): lista de pistas —o
   funcion estable llamada con el resultado elegido— que sigue a esta fila en
   la cola. Sin el, la cola es la de siempre: los resultados de la lista. Con
   el, suena solo la elegida y detras vienen esas pistas (la biblioteca del
   mismo artista); si no hay ninguna, la cola termina en la elegida y el
   origen que se anuncia es el de siempre. */
export function useResultPlayback({ t, query = "", queue = [], source = null, afterQueue = null }) {
  const show = useShow();
  const [resolving, setResolving] = useState(false);
  const seq = useRef(0);
  const busy = useRef(false);
  const abort = useRef(null);
  const alive = useRef(true);

  useEffect(() => () => {
    alive.current = false;
    seq.current += 1;
    abort.current?.abort();
  }, []);

  const key = rowTrackKey(t);
  const rk = rowKey(t);
  const mine = (s) => isMine(s, { key, rk });
  const isCurrent = useEngine(mine);
  const playing = useEngine((s) => mine(s) && s.playing);

  /* La fila conserva su key de React entre busquedas: si cambian el resultado
     o la consulta mientras resuelve, sube el intento, corta la peticion y deja
     la fila lista para el nuevo toque. Asi no suena la respuesta que llega
     tarde de la busqueda anterior. */
  useEffect(() => {
    seq.current += 1;
    abort.current?.abort();
    abort.current = null;
    busy.current = false;
    setResolving(false);
  }, [key, rk, query]);

  const fail = useCallback(() => {
    show?.(`No se puede reproducir «${t?.title || "este resultado"}»`);
  }, [show, t]);

  /* Intencion de tocar: el dedo o el boton del raton bajan ~100 ms antes del
     click, y el raton que se queda encima de la fila avisa aun antes. Ese rato
     alcanza para que el backend resuelva la URL y baje la cabeza del audio:
     el toque arranca desde memoria en vez de esperar a YouTube. */
  const warm = useCallback(() => {
    if (rowPlayPlan(t) !== "stream" || mine(engine.getState())) return;
    prepareStream(t.extra?.webpage_url);
  }, [t, key, rk]);
  const intent = useMemo(() => pointerIntent(warm), [warm]);
  useEffect(() => intent.cancel, [intent]);

  const play = useCallback(async () => {
    const plan = rowPlayPlan(t);
    if (!plan) return fail();
    /* Si esta fila ya es la pista del motor, alternar pausa sin importar el
       plan: resolver de nuevo reiniciaria la cancion mientras la fila dice
       «Pausar». Antes del plan para que tambien valga en stream, archive,
       resolve y preview. */
    const state = engine.getState();
    if (mine(state)) return engine.toggle();

    /* Lo que sigue a la elegida y el origen que se anuncia: con biblioteca
       detras, «Más de <artista> en tu biblioteca»; sin ella, el de la fila. */
    const afterFor = (played) => {
      if (!afterQueue) return null;
      const after = (typeof afterQueue === "function" ? afterQueue(played) : afterQueue) || [];
      return {
        after,
        source: after.length ? `libartist:${mainArtist(played?.artist)}` : source,
      };
    };
    const playAfter = (track, a) =>
      engine.play(track, { queue: [track, ...a.after], index: 0, source: a.source });

    if (plan === "stream") {
      const a = afterFor(t);
      if (a) return playAfter(streamTrack(t, a.source), a);
      const { queue: lista, index } = streamQueue(queueOf(queue), t, source);
      return engine.play(lista[index], { queue: lista, index, source });
    }
    if (plan === "archive") {
      const intento = ++seq.current;
      /* El toque se reconoce en el mismo fotograma: la fila dice «Buscando…»
         mientras la red contesta, igual que en resolve y eager. */
      setResolving(true);
      try {
        const a = afterFor(t);
        const opts = a
          ? { player: { play: (pista) => playAfter(pista, a) } }
          : undefined;
        const ok = await listenArchive(t, query || t.title, opts);
        if (!alive.current || intento !== seq.current) return;
        if (!ok) fail();
      } finally {
        if (alive.current && intento === seq.current) setResolving(false);
      }
      return;
    }
    if (plan === "preview") {
      const a = afterFor(t);
      const track = previewTrack(t);
      return a ? playAfter(track, a) : engine.play(track);
    }

    /* resolve y eager (fila de una ola): un toque a la vez, y solo cuenta
       el ultimo. Los dos comparten el spinner y las guardias de seq. */
    if (busy.current) return;
    busy.current = true;
    const intento = ++seq.current;
    const ac = new AbortController();
    abort.current = ac;
    setResolving(true);
    try {
      const full = plan === "eager"
        ? await fetchTrackMatch(t, ac.signal, true)
        : await resolveResult(t, query, (url, opts) => fetch(url, { ...opts, signal: ac.signal }));
      if (!alive.current || intento !== seq.current) return;
      if (canStream(full)) {
        const a = afterFor(full);
        if (a) {
          playAfter(streamTrack(full, a.source), a);
        } else {
          const { queue: lista, index } = streamQueue([full], full, source);
          engine.play(lista[index], { queue: lista, index, source });
        }
      } else if (full?.preview_url || t.preview_url) {
        const a = afterFor(t);
        const track = previewTrack({ ...t, preview_url: full?.preview_url || t.preview_url });
        if (a) playAfter(track, a);
        else engine.play(track);
      } else {
        fail();
      }
    } catch (e) {
      if (e?.name === "AbortError" || !alive.current || intento !== seq.current) return;
      fail();
    } finally {
      abort.current = null;
      busy.current = false;
      if (alive.current && intento === seq.current) setResolving(false);
    }
  }, [t, query, queue, source, afterQueue, show, fail, key]);

  return { play, intent: intent.handlers, isCurrent, playing, resolving };
}
