/* ---------------------------------------------------------------------------
   MOTOR DE REPRODUCCION

   UN solo motor de audio para toda la app. Antes cada fila de la biblioteca y
   cada preview de una tarjeta tenian el suyo: con 300 filas habia 300 elementos
   y podian sonar varios a la vez. Ahora el motor es el dueno del audio (dos
   <audio> intercambiables: el que suena y el que precarga la siguiente), de la
   cancion actual y de la cola; las filas, los previews y el mini-reproductor
   solo pintan su estado y le mandan ordenes.

   El estado es una foto inmutable que se reemplaza entera en cada cambio y se
   avisa a los suscriptores. Nada fuera de aqui toca los <audio>: si dos vistas
   guardaran su copia, volveriamos a tener estados desincronizados.

   El elemento se crea en el PRIMER uso (play, seek o volumen), no al importar:
   este modulo tiene que poder cargarse sin window/document/navigator (tests en
   Node) y no hay motivo para reservar un <audio> vacio antes de que suene algo.
   ------------------------------------------------------------------------- */

import { API, jsonBody } from "../shared/api.js";
import { askOnce, setBoundedMap } from "../shared/bounded.js";
import { pauseVideo } from "./videoStore.js";
import { effectiveCrossfade, getSkipSilence, volumeStore } from "./playbackSettings.js";

const DEFAULT_VOLUME = 0.8;
/* Topes del salto de silencios, por borde: pasado el tope ese borde no se
   recorta (el backend guarda el valor medido; el tope lo aplica el motor). */
const MAX_LEAD_S = 5;
const MAX_TAIL_S = 15;
/* Sin datos durante esto, se avisa "red lenta" (sin tapar los controles) y se
   reintenta una vez solo, recargando el src (no solo resume()): un stream
   (`/api/stream?url=`) re-resuelve en el backend con cada peticion nueva, asi
   que una URL caducada necesita una peticion nueva, no seguir pulsando play
   sobre la misma. */
const STALL_MS = 8000;
/* Volumen con que entra la pista en un crossfade. Nunca 0: con la app en
   segundo plano Chromium toma un elemento a volumen 0 por un video sin sonido
   y lo pausa «para ahorrar», y la cancion se quedaba en 0:00. */
const FADE_FLOOR = 0.01;
/* Portadas de sesiones larguisimas (horas, cientos de temas): basta con la
   de las ultimas pistas para que volver atras siga teniendo su foto. */
const BASE_ART_CAP = 50;

/* `track`: { key, src, title, meta, duration, artwork, kind, label }
   - key identifica la pista en la cola (es lo que mueve prev/next).
   - kind es "library", "preview" o "stream"; solo las de biblioteca se
     prefetchean aqui (el stream tiene su propio aviso al final de la pista).
   - label es el nombre accesible que usan los botones ("Reproducir X").
   `play(track, { queue, index, restart, at, source, endless })`: `at` son los
   segundos desde los que se retoma ("Seguir escuchando"); `source` etiqueta
   quien pidio la reproduccion (la Mezcla de Inicio) y `endless` hace que la
   cola de la vuelta sola, barajada de nuevo en cada vuelta. */
export function createEngine({
  createAudio = () => new Audio(),
  fetchFn = (...a) => fetch(...a),
  onPlayStart = () => {},
  random = Math.random,
  volumeStore = null,
} = {}) {
  const heard = volumeStore?.get();
  let state = {
    track: null,
    queue: [],
    index: -1,
    playing: false,
    buffering: false,
    failed: false,
    /* Buffering hace rato (STALL_MS) sin playing: "red lenta", distinto de un
       buffering normal de arranque. */
    stalled: false,
    time: 0,
    duration: 0,
    volume: heard?.volume ?? DEFAULT_VOLUME,
    muted: heard?.muted ?? false,
    shuffle: false,
    repeat: "off",
    /* Quien lanzo la cola ("mix:top") y si da la vuelta sin repeat. Solo los
       fija play(); next/prev/playAt/enqueue los conservan. */
    source: null,
    endless: false,
  };

  /* Tres canales: `listeners` ve TODO (incluido el reloj), `stateListeners`
     solo los cambios de pista/estado y `timeListeners` solo el timeupdate. Las
     filas y los controles no tienen por que despertarse 4 veces por segundo:
     el reloj lo consume unicamente la barra de progreso. El puente nativo y la
     Media Session siguen en `listeners` porque necesitan la posicion. */
  const listeners = new Set();
  const stateListeners = new Set();
  const timeListeners = new Set();
  /* Portada original por clave: la foto propia se aplica sobre la pista, pero
     al volver a la original tiene que volver a la del sidecar/fuente. */
  const baseArt = new Map();
  /* Avisos de cierre/cambio de pista: el historial de escucha necesita saber
     POR QUE se cerro la sesion, cosa que el estado (una foto) no dice. */
  const trackEvents = new Set();
  /* Un seek es un cambio de tiempo como otro en la foto, pero el puente nativo
     necesita distinguirlo del timeupdate: la barra del sistema no debe esperar
     al siguiente informe de posicion. Se avisa ANTES de emitir para que el
     suscriptor pueda marcar el cambio como forzado. */
  const seekEvents = new Set();
  let audio = null;
  /* Segundo elemento: precarga la siguiente pista para cambiar sin silencio.
     En cada cambio los dos intercambian papeles. Se crea solo cuando hay
     siguiente. `preloadSrc` guarda la URL tal como se pidio: `element.src` la
     devuelve absoluta y no sirve para comparar. En `ready` esta el elemento cuyo
     `src` actual ya dio `canplay` sin `error` despues. */
  let preload = null;
  let preloadKey = null;
  let preloadSrc = null;
  /* Tercer elemento: la pista que acaba de sonar, con sus datos todavia
     decodificados, para que "anterior" (o volver a tocarla en la cola) sea un
     intercambio como el de la siguiente y no una carga nueva. */
  let back = null;
  let backKey = null;
  let backSrc = null;
  const ready = new WeakSet();
  /* Elementos cuyo `src` actual dio `error`, y la URL cuya precarga ya se
     repitio. */
  const broken = new WeakSet();
  let retriedSrc = null;
  /* Crossfade en curso: `from` es el elemento que sale, ya como `preload`. */
  let fade = null;
  /* Claves ya pedidas de las siguientes a la actual (marcas de `askOnce`). Evita
     repetir el POST al reanudar una pausa. */
  const prefetched = new Map();
  /* Recorte pedido a /api/silence por clave: valor conocido, pedido en vuelo
     y desconocido (204 o fallo, que no se repite en cada timeupdate; solo se
     re-pregunta justo antes del intercambio). */
  const silenceCache = new Map();
  const silencePending = new Set();
  const silenceUnknown = new Set();
  /* Cola en su orden de usuario, sin barajar. No entra en el estado porque la
     vista solo necesita la cola efectiva; se guarda para poder deshacer el
     shuffle sin perder las pistas anadidas mientras estaba activo. */
  let original = [];

  const REPEAT_MODES = ["off", "all", "one"];

  /* Al final de la cola se da la vuelta con repeat all o con una cola sin fin. */
  const wraps = () => state.repeat === "all" || state.endless;

  /* Fisher-Yates sobre una copia. `random` se inyecta para que los tests
     puedan fijar el orden sin depender del azar del navegador. */
  const shuffled = (items) => {
    const out = items.slice();
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      const tmp = out[i];
      out[i] = out[j];
      out[j] = tmp;
    }
    return out;
  };

  /* La pista pedida va primero y el resto se baraja: asi el shuffle nunca
     arranca en medio de la lista ni cambia lo que el usuario acaba de pulsar. */
  const shuffledFrom = (track, list) =>
    [track, ...shuffled(list.filter((t) => t.key !== track.key))];

  /* Inserta `track` justo despues de `anchorKey`, quitando antes una aparicion
     posterior de la misma clave. Se usa sobre `original` para que el orden de
     usuario siga el mismo criterio que la cola efectiva. */
  const insertAfter = (list, anchorKey, track) => {
    const out = list.slice();
    const anchor = out.findIndex((t) => t.key === anchorKey);
    if (anchor < 0) {
      out.push(track);
      return out;
    }
    const later = out.findIndex((t, i) => i > anchor && t.key === track.key);
    if (later >= 0) out.splice(later, 1);
    out.splice(anchor + 1, 0, track);
    return out;
  };

  const emit = (patch) => {
    let time = false;
    let other = false;
    for (const k of Object.keys(patch)) {
      if (Object.is(patch[k], state[k])) continue;
      if (k === "time") time = true;
      else other = true;
    }
    if (!time && !other) return;
    state = { ...state, ...patch };
    listeners.forEach((l) => l());
    /* Si cambian el reloj y algo mas, se enteran los dos canales. */
    if (other) stateListeners.forEach((l) => l());
    if (time) timeListeners.forEach((l) => l());
  };

  const notifyTrack = (event) => {
    trackEvents.forEach((fn) => fn(event));
  };

  const durationNow = (track = state.track) =>
    Number.isFinite(audio?.duration) && audio.duration > 0
      ? audio.duration
      : track?.duration || 0;

  /* Si el fallo llego sonando (o arrancando): solo entonces la vuelta de la
     red la reanuda sola. Una pista en pausa espera a que la toquen. */
  let failedPlaying = false;

  /* Un fallo real de play() no llega por el evento `error`. */
  const playFailed = () => {
    endFade();
    failedPlaying = true;
    emit({ failed: true, playing: false, buffering: false });
  };

  /* AbortError es solo la pausa (o el cambio) antes de arrancar y no se pinta
     como fallo; el rechazo de un elemento que ya no es el activo, tampoco. */
  const start = (onError = playFailed) => {
    const element = ensureAudio();
    onPlayStart();
    element.play()?.catch?.((err) => {
      if (element === audio && err?.name !== "AbortError") onError();
    });
  };

  /* Nada suena ni esta arrancando. Un fallo que llego sonando no es una pausa. */
  const idle = () =>
    !state.playing && !state.buffering && !(state.failed && failedPlaying);

  /* Adelanta hasta las DOS siguientes pistas de biblioteca, sin esperar
     respuesta: si falla, al final se bajara igual. Antias se hacia solo la
     inmediata y solo al emitir `playing`, asi que la primera pista y los
     saltos llegaban frios. Ahora se arma tambien al cargar. Los previews (30 s
     remotos) no se tocan; el guardia evita repetir una clave ya pedida (si la
     peticion fallo, se repite una vez) y la olvida al dejar de ser de las
     siguientes. El backend puede perderla despues del 202 (cola llena, bajada
     fallida, cache llena): las que siguen por delante viajan en `keep` con la
     proxima peticion, sin peticiones de mas. */
  const PREFETCH_AHEAD = 2;
  const prefetchNext = () => {
    const candidates = state.queue.slice(
      state.index + 1,
      state.index + 1 + PREFETCH_AHEAD
    );
    /* Con repeat all (o sin fin) la ultima pista tendra continuacion: la
       primera. Barajado no se sabe cual sera: la vuelta se baraja al llegar. */
    if (
      !candidates.length &&
      wraps() &&
      !state.shuffle &&
      state.queue.length
    ) {
      candidates.push(state.queue[0]);
    }
    for (const key of prefetched.keys()) {
      if (!candidates.some((t) => t.key === key)) prefetched.delete(key);
    }
    /* Las marcas que quedan; el backend ignora la propia clave. */
    const keep = [...prefetched.keys()];
    for (const candidate of candidates) {
      if (candidate?.kind !== "library" || !candidate.key) continue;
      askOnce(prefetched, candidate.key, () =>
        fetchFn(`${API}/prefetch`, jsonBody({ key: candidate.key, keep }))
      );
    }
  };

  /* La que deberia sonar despues: la de abajo, o la primera si la cola da la
     vuelta en orden (barajada, la vuelta no se conoce hasta llegar). */
  const upcoming = () =>
    state.queue[state.index + 1] ||
    (wraps() && !state.shuffle && state.queue.length > 1
      ? state.queue[0]
      : null);

  const preloaded = (track) =>
    ready.has(preload) && preloadKey === track?.key && preloadSrc === track.src;

  const backed = (track) =>
    ready.has(back) && backKey === track?.key && backSrc === track.src;

  const setSrc = (element, src) => {
    ready.delete(element);
    broken.delete(element);
    element.src = src;
  };

  /* Suelta la precarga: sin `src` y con load() el navegador aborta la descarga.
     Durante un crossfade ese elemento aun suena: no se toca. */
  const dropPreload = () => {
    if (fade || preloadKey === null) return;
    preloadKey = null;
    ready.delete(preload);
    preload.removeAttribute?.("src");
    preload.load?.();
  };

  /* Suelta la que acaba de sonar (sale de la cola o se retoma otra sesion). */
  const dropBack = () => {
    if (backKey === null) return;
    backKey = null;
    backSrc = null;
    ready.delete(back);
    back.removeAttribute?.("src");
    back.load?.();
  };

  const dropRemovedPreload = () => {
    if (!state.queue.some((t) => t.key === preloadKey)) dropPreload();
    if (!state.queue.some((t) => t.key === backKey)) dropBack();
  };

  /* Antes de reutilizar el elemento de precarga: si guarda la pista de justo
     antes (la que acaba de sonar), pasa a `back` en vez de perderse. */
  const keepPrevious = () => {
    const before = state.queue[state.index - 1];
    if (!before || preloadKey !== before.key || !ready.has(preload)) return;
    const spare = back;
    back = preload;
    backKey = preloadKey;
    backSrc = preloadSrc;
    preload = spare;
    preloadKey = null;
    preloadSrc = null;
  };

  /* Deja la siguiente pista pedida y decodificada en el segundo <audio>. Es
     idempotente (se llama tambien desde el reloj, asi sigue los cambios de la
     cola) y no repite sola una precarga fallida (ver `retryPreload`).
     Solo pide cuando la actual ya suena, para no quitarle red al arranque ni a
     un rebuffering. Durante un crossfade el segundo elemento aun suena. */
  const preloadNext = () => {
    if (fade) return;
    dropRemovedPreload();
    const next = upcoming();
    if (!state.playing || state.buffering) return;
    if (!next?.src || next.kind === "preview") return;
    askSilence(next);
    if (preloadKey === next.key && preloadSrc === next.src) {
      /* El que acaba de sonar (cola de dos) se rebobina ya, no en el cambio. */
      if (preload.currentTime) preload.currentTime = 0;
      return;
    }
    keepPrevious();
    if (!preload) {
      preload = createAudio();
      wire(preload);
    }
    if (retriedSrc !== next.src) retriedSrc = null;
    preloadKey = next.key;
    preloadSrc = next.src;
    preload.preload = "auto";
    setSrc(preload, next.src);
    try {
      preload.load?.();
    } catch {
      /* un audio falso puede no cargar: el cambio normal seguira funcionando */
    }
  };

  /* Una precarga fallida se vuelve a pedir UNA vez, cuando la actual vuelve a
     avisar `playing`; si falla tambien, ese cambio sera una carga normal. */
  const retryPreload = () => {
    if (fade || preloadKey === null || retriedSrc === preloadSrc) return;
    if (!broken.has(preload)) return;
    retriedSrc = preloadSrc;
    preloadKey = null;
  };

  /* Corta la rampa: calla al que sale y deja al activo en el volumen elegido.
     La llaman la propia rampa al terminar y todo lo que la interrumpe (otra
     pista, pausa, error). El volumen no la interrumpe: la reescala. */
  const endFade = () => {
    if (!fade) return;
    clearInterval(fade.timer);
    const { from } = fade;
    fade = null;
    from.pause();
    audio.volume = state.volume;
  };

  /* Rampa de volumen para el crossfade: el activo sube desde
     `FADE_FLOOR` y `from` baja.
     Se mide con el reloj, no contando pasos: en segundo plano el navegador
     espacia los timers y la rampa duraria mucho mas. */
  const startFade = (from, seconds) => {
    const began = Date.now();
    const rise = (k) => {
      audio.volume = Math.max(Math.min(FADE_FLOOR, state.volume), state.volume * k);
    };
    rise(0);
    const ramp = () => {
      const k = Math.min(1, Math.max(0, (Date.now() - began) / (seconds * 1000)));
      if (k < 1) {
        from.volume = state.volume * (1 - k);
        rise(k);
        return;
      }
      endFade();
      preloadNext();
    };
    fade = { from, ramp, timer: setInterval(ramp, 50) };
  };

  /* La consulta se crea una vez (el reloj pregunta 4 veces por segundo);
     `matches` sigue vivo si el usuario cambia el ajuste. */
  let motionQuery = null;
  const crossfadeSeconds = () => {
    motionQuery ||= globalThis.window?.matchMedia?.(
      "(prefers-reduced-motion: reduce)"
    );
    return effectiveCrossfade(undefined, Boolean(motionQuery?.matches));
  };

  /* Bordes a saltar en coordenadas crudas: [lead, tail] con topes y guardia.
     Sin ajuste o sin dato el borde vale 0; pasado el tope, ese borde solo.
     Si lead + tail cubre casi toda la pista, el recorte se ignora entero.
     `dur` manda en la guardia; sin duracion conocida no hay fin util. */
  const trimEdges = (track, dur = track?.duration || 0) => {
    if (!track || !getSkipSilence()) return [0, 0];
    const cached = silenceCache.get(track.key);
    let lead = track.leadS ?? cached?.leadS ?? 0;
    let tail = track.tailS ?? cached?.tailS ?? 0;
    lead = lead > 0 && lead <= MAX_LEAD_S ? lead : 0;
    tail = tail > 0 && tail <= MAX_TAIL_S ? tail : 0;
    return dur > 0 && lead + tail >= dur - 0.5 ? [0, 0] : [lead, tail];
  };

  /* Reanudar manda; sin posicion pedida se arranca en el lead recortable. */
  const startAt = (track, at, dur) => (at > 0 ? at : trimEdges(track, dur)[0]);

  const endAt = (track, dur) =>
    dur > 0 ? dur - trimEdges(track, dur)[1] : Infinity;

  /* Consulta /api/silence una vez por clave en vuelo. Solo biblioteca, solo
     con el ajuste encendido y solo si ese borde aun no se conoce. */
  const askSilence = (track, force = false) => {
    const key = track?.key;
    if (
      !key ||
      track.kind !== "library" ||
      !getSkipSilence() ||
      silenceCache.has(key) ||
      silencePending.has(key) ||
      (track.leadS != null && track.tailS != null) ||
      (!force && silenceUnknown.has(key))
    )
      return;
    silencePending.add(key);
    let req;
    try {
      req = fetchFn(`${API}/silence?key=${encodeURIComponent(key)}`);
    } catch {
      silencePending.delete(key);
      silenceUnknown.add(key);
      return;
    }
    Promise.resolve(req)
      .then(async (res) => {
        if (res?.status !== 204 && res?.ok) {
          const data = await res.json();
          setBoundedMap(
            silenceCache,
            key,
            { leadS: Number(data?.lead_s), tailS: Number(data?.tail_s) },
            200
          );
          /* Llego con la pista recien puesta: si aun va por su silencio
             inicial no se ha oido nada de ella, y se salta ahora. */
          if (state.track?.key === key) {
            const [lead] = trimEdges(state.track);
            if (audio?.currentTime < lead) audio.currentTime = lead;
          }
        } else silenceUnknown.add(key);
      })
      .catch(() => silenceUnknown.add(key))
      .finally(() => silencePending.delete(key));
  };

  let trimTimer = null;
  const clearTrim = () => {
    if (trimTimer !== null) {
      clearInterval(trimTimer);
      trimTimer = null;
    }
  };

  /* Cierre comun del fin util y del `ended` real: repetir, avanzar o parar.
     Por el fin util el elemento aun suena, asi que al parar hay que callarlo
     antes de rebobinar; en el `ended` real ya viene parado. */
  const finishTrack = () => {
    clearTrim();
    if (state.repeat === "one") {
      notifyTrack({ type: "end", track: state.track, repeatOne: true });
      seek(startAt(state.track, 0));
      start();
      return;
    }
    if (next("end")) return;
    notifyTrack({ type: "end", track: state.track, repeatOne: false });
    audio.pause();
    emit({ playing: false, time: 0 });
    audio.currentTime = 0;
  };

  /* El crossfade empieza ANTES del final (al llegar `ended` ya no queda nada que
     fundir), y solo si la siguiente esta lista. En pistas muy cortas no ocupa
     mas de la mitad. Con recorte, el final que manda es el util. */
  const fadeDue = (a) => {
    if (a.paused || fade || state.repeat === "one" || !preloaded(upcoming())) {
      return false;
    }
    const dur = durationNow(state.track);
    const left = endAt(state.track, dur) - a.currentTime;
    return left > 0 && left <= Math.min(crossfadeSeconds(), dur / 2);
  };

  /* A menos de 1 s del fin util, un intervalo de 50 ms acierta el corte entre
     timeupdates (~250 ms). En segundo plano el navegador lo espacia como al
     fundido; el `ended` real sigue cerrando al final del archivo. */
  const armTrim = (a) => {
    if (trimTimer !== null) return;
    trimTimer = setInterval(() => {
      if (a !== audio || a.paused) {
        clearTrim();
        return;
      }
      if (fadeDue(a)) {
        next("end");
        return;
      }
      if (a.currentTime >= endAt(state.track, durationNow(state.track)))
        finishTrack();
    }, 50);
  };

  /* Un stream colgado: 8 s en "waiting" sin pasar a "playing" avisa "red
     lenta" y reintenta recargando el src UNA vez (autoRetried evita un bucle
     si el reintento tambien se queda esperando). Un timer por intento, nunca
     dos a la vez. */
  let stallTimer = null;
  let autoRetried = false;
  const clearStall = () => {
    if (stallTimer !== null) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
  };
  const armStall = () => {
    if (stallTimer !== null) return;
    stallTimer = setTimeout(() => {
      stallTimer = null;
      /* Si "playing" o "pause" hubieran llegado, ya habrian limpiado este
         timer (clearStall): llegar aca es buffering de verdad, sin resolver. */
      if (!state.buffering) return;
      emit({ stalled: true });
      if (!autoRetried) {
        autoRetried = true;
        reloadAt(state.time);
      }
    }, STALL_MS);
  };

  /* Los eventos se enganchan una sola vez, al crear cada elemento. Los dos se
     cablean igual, pero solo el ACTIVO manda sobre el estado: el que precarga (o
     se apaga en un crossfade) no puede pisar a la pista que suena. */
  const wire = (a) => {
    const on = (event, fn) =>
      a.addEventListener(event, () => {
        if (a === audio) fn();
      });
    a.addEventListener("canplay", () => ready.add(a));
    a.addEventListener("error", () => {
      ready.delete(a);
      broken.add(a);
    });
    on("play", () => emit({ playing: true }));
    on("playing", () => {
      clearStall();
      autoRetried = false;
      emit({ playing: true, buffering: false, stalled: false });
      prefetchNext();
      retryPreload();
      preloadNext();
    });
    on("waiting", () => {
      emit({ buffering: true });
      armStall();
    });
    on("pause", () => {
      clearTrim();
      clearStall();
      /* Tambien la pausa del sistema (auriculares, otra app) calla al que sale. */
      endFade();
      /* Al acabar sola la pista avisa `pause` justo antes de `ended`, que ya
         decide que sigue (finishTrack). Contar esa pausa quita a Android el
         servicio en primer plano, y en segundo plano no deja recuperarlo: una
         siguiente sin precargar se quedaba parada. */
      if (a.ended) return;
      emit({ playing: false, buffering: false });
    });
    on("timeupdate", () => {
      emit({ time: a.currentTime });
      preloadNext();
      const dur = durationNow(state.track);
      const left = dur - a.currentTime;
      /* La actual sin dato: pedirla a ~20 s del final para recortar su cola. */
      if (left > 0 && left <= 20) askSilence(state.track);
      if (fadeDue(a)) next("end");
      else {
        const tail = trimEdges(state.track, dur)[1];
        if (tail > 0 && left <= tail) finishTrack();
        else if (tail > 0 && left - tail < 1) armTrim(a);
      }
    });
    on("durationchange", () => emit({ duration: durationNow() }));
    on("loadedmetadata", () => emit({ duration: durationNow() }));
    on("error", () => {
      clearTrim();
      clearStall();
      endFade();
      failedPlaying = state.playing || state.buffering;
      emit({ failed: true, playing: false, buffering: false, stalled: false });
    });
    /* El `ended` real y el fin util cierran igual (finishTrack); repeat one
       repite sin recargar el src: asignarlo de nuevo haria un viaje al backend
       y cortaria el buffer ya descargado. */
    on("ended", finishTrack);
  };

  const ensureAudio = () => {
    if (audio) return audio;
    audio = createAudio();
    audio.volume = state.volume;
    audio.muted = state.muted;
    wire(audio);
    return audio;
  };

  /* El camino normal: el elemento activo pide la pista. */
  const assign = (src, at) => {
    const a = ensureAudio();
    a.preload = "auto";
    setSrc(a, src);
    /* Retomar: con el src recien puesto el navegador guarda la posicion y la
       aplica al cargar los metadatos. */
    if (at > 0) a.currentTime = at;
    a.volume = state.volume;
    a.muted = state.muted;
    start();
  };

  /* Deja la pista puesta y en pausa. Sin precarga: un stream no se pide (ni se
     resuelve en YouTube) hasta que el usuario toca reproducir. */
  const park = (src, at) => {
    const a = ensureAudio();
    a.preload = "none";
    setSrc(a, src);
    if (at > 0) a.currentTime = at;
    a.volume = state.volume;
    a.muted = state.muted;
  };

  /* Cargar una pista SIEMPRE pasa por aqui (salvo `restore`), asi que la cola y
     el indice no pueden quedar desfasados del audio. */
  const load = (track, queue, index, reason = "change", at = 0, meta = {}) => {
    const q = queue && queue.length ? queue : [track];
    const i = index >= 0 && index < q.length ? index : 0;
    const old = ensureAudio();
    /* «Siguiente» y «Anterior» respetan la pausa. El final de una pista (`end`)
       no pasa por aqui: sigue sonando la siguiente (#301). */
    const hold = (reason === "next" || reason === "prev") && idle();
    endFade();
    clearTrim();
    /* La cola nunca lleva la foto propia: siempre se guarda la de origen. */
    setBoundedMap(baseArt, track.key, track.artwork || null, BASE_ART_CAP);
    /* Se avisa ANTES de reemplazar la foto: quien escucha (el historial)
       todavia puede leer la pista y la posicion que se estan cerrando. */
    if (state.track) {
      notifyTrack({ type: "change", reason, track, previous: state.track });
    }

    /* Cambio sin silencio: si el preload (la siguiente) o `back` (la que
       acaba de sonar) ya tiene ESTA pista decodificada, intercambiamos los
       papeles en vez de asignar `src` y volver a descargar. Un reintento pide
       siempre de nuevo. */
    const fromBack = reason !== "retry" && !preloaded(track) && backed(track);
    const swap = reason !== "retry" && (preloaded(track) || fromBack);
    const previous = state.track;
    /* Reanudar manda; sin posicion pedida se arranca en el lead recortable.
       La precarga se busca entera: el salto al lead pasa solo aqui. */
    const startSec = startAt(
      track,
      at,
      track.duration || (swap ? (fromBack ? back : preload)?.duration : 0) || 0
    );
    const common = {
      track,
      queue: q,
      index: i,
      time: startSec,
      /* La duracion conocida evita pedir metadatos de cada fila al abrir la
         biblioteca; el evento loadedmetadata la corrige si hace falta. */
      duration: track.duration || 0,
      failed: false,
      stalled: false,
      ...meta,
    };
    clearStall();

    if (hold) {
      emit({ ...common, buffering: false, playing: false });
      if (!preloaded(upcoming())) dropPreload();
      park(track.src, startSec);
    } else if (swap) {
      if (fromBack) {
        /* Volver atras: la que sonaba pasa a ser la siguiente (queda como
           precarga) y la que se precargaba ya no esta al lado: se suelta. */
        const spare = preload;
        audio = back;
        back = spare;
        backKey = null;
        backSrc = null;
        if (spare) {
          ready.delete(spare);
          spare.removeAttribute?.("src");
          spare.load?.();
        }
      } else {
        audio = preload;
      }
      preload = old;
      /* El que sale conserva su pista: si vuelve a ser la siguiente (cola de
         dos, o tras volver atras) no se pide otra vez, y si no, pasa a `back`
         en la proxima precarga. */
      preloadKey = previous && ready.has(old) ? previous.key : null;
      preloadSrc = previous?.src;
      autoRetried = false;
      /* Sus eventos de metadatos ya pasaron mientras precargaba. Sin spinner: el
         elemento entrante ya tiene datos, anunciar "buffering" seria un parpadeo
         justo en el cambio. */
      emit({
        ...common,
        duration: durationNow(track),
        buffering: false,
        playing: true,
      });
      audio.currentTime = startSec;
      audio.muted = state.muted;
      let seconds = crossfadeSeconds();
      const left = endAt(previous, old.duration) - old.currentTime;
      if (left < seconds) seconds = left;
      if (seconds > 0 && !old.paused) {
        startFade(old, seconds);
      } else {
        audio.volume = state.volume;
        old.pause();
      }
      /* Si el elemento precargado no puede sonar (autoplay por elemento, fuente
         caducada), se vuelve al anterior y se carga como siempre. */
      start(() => {
        endFade();
        [audio, preload] = [preload, audio];
        /* El que fallo suelta la pista: si no, la bajarian los dos. */
        preloadKey = null;
        ready.delete(preload);
        preload.removeAttribute?.("src");
        preload.load?.();
        emit({ buffering: true, playing: false, failed: false });
        assign(track.src, startSec);
      });
    } else {
      emit({ ...common, buffering: true, playing: false });
      /* Una precarga a medias, o que ya no es la siguiente, competiria con la
         pista pedida. */
      if (!preloaded(upcoming())) dropPreload();
      assign(track.src, startSec);
    }

    /* Sin dato todavia: preguntar, sin esperar (el backend la mide si no la
       habia medido nunca). */
    askSilence(track, true);

    /* Armar el adelanto de la cola tambien al cargar, no solo al oir `playing`:
       asi la primera pista y los saltos encuentran la red caliente. */
    prefetchNext();
    preloadNext();
  };

  /* Recarga la pista actual en su misma posicion: una peticion nueva al
     backend (no resume() sobre el mismo <audio>), para un stream cuya URL
     pudo caducar. La usan el reintento automatico del stall y el manual
     ("Reintentar") del aviso. */
  const reloadAt = (time) => {
    if (!state.track) return;
    load(state.track, state.queue, state.index, "retry", time);
  };

  const play = (track, opts = {}) => {
    if (!track) return;
    /* Misma pista: reanudar, no recargar (el src ya esta puesto y volver a
       asignarlo reiniciaria la reproduccion desde cero). Con `restart` (el
       "Reproducir todo") se carga la cola nueva aunque sea la misma pista:
       si no, la lista pedida no sustituiria a la cola actual. */
    if (!opts.restart && state.track?.key === track.key) {
      resume();
      return;
    }
    let queue = opts.queue || [track];
    let index = opts.index ?? queue.findIndex((t) => t.key === track.key);
    if (index < 0) {
      queue = [track];
      index = 0;
    }
    /* `original` guarda el orden de usuario aunque ahora se reproduzca
       barajado: es lo que restaura setShuffle(false). */
    original = queue.slice();
    if (state.shuffle) {
      queue = shuffledFrom(track, original);
      index = 0;
    }
    /* `at` (segundos) retoma la pista donde se quedo; una posicion fuera de la
       pista (o a menos de un segundo del final) se ignora. */
    const at = Number(opts.at);
    const from =
      at > 0 && (!track.duration || at < track.duration - 1) ? at : 0;
    load(track, queue, index, "change", from, {
      source: opts.source || null,
      endless: Boolean(opts.endless),
    });
  };

  const resume = () => {
    if (!state.track) return;
    /* Tras un fallo el elemento se queda sin fuente: play() no pide nada. Hace
       falta una carga nueva, en el punto donde iba. */
    if (state.failed) {
      reloadAt(state.time);
      return;
    }
    ensureAudio();
    /* Solo si estaba parado: un play() sobre algo que ya suena no vuelve a
       emitir `playing` y el spinner se quedaria encendido. */
    if (!state.playing) emit({ buffering: true });
    start();
  };

  /* Retomar al reabrir la app: carga la pista, la cola y la posicion SIN
     arrancar el audio (sin autoplay). El mini-reproductor la ve como
     cualquier otra pista cargada, en pausa, lista para un toque. */
  const restore = (track, queue, index, at = 0, modes = {}) => {
    if (!track) return;
    const q = queue && queue.length ? queue : [track];
    const i = index >= 0 && index < q.length ? index : 0;
    endFade();
    clearTrim();
    dropPreload();
    dropBack();
    baseArt.set(track.key, track.artwork || null);
    /* `order` (posiciones de la cola en su orden de usuario) solo vale si las
       trae todas una vez; si no, la cola guardada es el unico orden. */
    const { order } = modes;
    original =
      Array.isArray(order) &&
      order.length === q.length &&
      q.every((_, n) => order.includes(n))
        ? order.map((n) => q[n])
        : q.slice();
    /* Reanudar manda; sin posicion guardada se arranca en el lead. */
    const startSec = startAt(track, at);
    emit({
      /* La cola guardada ya viene barajada: solo se marca el modo. */
      shuffle: modes.shuffle === true,
      repeat: REPEAT_MODES.includes(modes.repeat) ? modes.repeat : "off",
      track,
      queue: q,
      index: i,
      time: startSec,
      duration: track.duration || 0,
      failed: false,
      buffering: false,
      playing: false,
      stalled: false,
      source: null,
      endless: false,
    });
    /* Retomar es una oferta, no un play. */
    park(track.src, startSec);
  };

  const pause = () => {
    if (!audio) return;
    clearTrim();
    endFade();
    audio.pause();
  };

  const toggle = () => {
    if (state.playing || state.buffering) pause();
    else if (state.track) resume();
  };

  /* Publico y en coordenadas crudas: quien busca a mano puede meterse en el
     silencio si quiere. Solo los reinicios internos van al lead. */
  const seek = (seconds) => {
    clearTrim();
    const a = ensureAudio();
    const dur = state.duration;
    const raw = Number(seconds) || 0;
    const t = dur > 0 ? Math.min(Math.max(raw, 0), dur) : Math.max(raw, 0);
    a.currentTime = t;
    seekEvents.forEach((fn) => fn(t));
    /* Se escribe ya, sin esperar al timeupdate: la barra tiene que seguir al
       dedo aunque el evento tarde. */
    emit({ time: t });
  };

  /* Carga la siguiente SIN tocar la cola: el resto de la lista sigue igual.
     `reason` distingue el boton (next) del final natural (end). */
  const next = (reason = "next") => {
    if (state.index >= 0 && state.index + 1 < state.queue.length) {
      load(state.queue[state.index + 1], state.queue, state.index + 1, reason);
      return true;
    }
    /* repeat all (o sin fin) da la vuelta tambien con una cola de una sola
       pista; repeat one no interviene aqui: el boton manual siempre avanza. */
    if (wraps() && state.queue.length) {
      if (!state.shuffle) {
        load(state.queue[0], state.queue, 0, reason);
        return true;
      }
      /* Barajado, cada vuelta es un orden nuevo y la ultima pista oida queda
         al final: la vuelta nunca abre repitiendo lo que acaba de sonar. */
      const last = state.queue[state.index] || state.track;
      const rest = shuffled(state.queue.filter((t) => t.key !== last.key));
      if (rest.length) load(rest[0], [...rest, last], 0, reason);
      else load(last, [last], 0, reason);
      return true;
    }
    return false;
  };

  /* "Anterior" en un reproductor de musica: pasados 3 s vuelve a empezar la
     actual; antes de eso salta a la de arriba. */
  const prev = () => {
    if (state.index < 0) return;
    if (state.time > 3 || state.index <= 0)
      seek(startAt(state.track, 0, durationNow(state.track)));
    else load(state.queue[state.index - 1], state.queue, state.index - 1,
              "prev");
  };

  /* Saltar a una posicion de la cola tal como esta (la vista Cola). play()
     no sirve: con shuffle activo volveria a barajar y pisaria `original`. */
  const playAt = (i) => {
    if (!Number.isInteger(i) || i < 0 || i >= state.queue.length) return false;
    if (i === state.index) {
      resume();
      return true;
    }
    load(state.queue[i], state.queue, i, "change");
    return true;
  };

  /* Meter una pista "ahora mismo" sin sacar la actual: se coloca justo despues
     y se quita de mas abajo para que no suene dos veces. */
  const playNext = (track) => {
    if (!track) return false;
    if (!state.track) {
      play(track);
      return true;
    }
    if (state.track.key === track.key) return false;
    const queue = state.queue.slice();
    const at = queue.findIndex((t, i) => i > state.index && t.key === track.key);
    if (at >= 0) queue.splice(at, 1);
    queue.splice(state.index + 1, 0, track);
    original = insertAfter(original, state.track.key, track);
    emit({ queue });
    return true;
  };

  /* Al final, sin adelantarse: si la clave ya suena o esta por sonar no hay
     nada que anadir. */
  const enqueue = (track) => {
    if (!track) return false;
    if (!state.track) {
      play(track);
      return true;
    }
    const upcoming = state.queue.some(
      (t, i) => i > state.index && t.key === track.key
    );
    if (state.track.key === track.key || upcoming) return false;
    emit({ queue: [...state.queue, track] });
    original = [...original, track];
    return true;
  };

  /* Reordena solo lo que falta por sonar. Con shuffle activo `original` no se
     toca: el shuffle se deshace tal como estaba antes de mover. */
  const move = (from, to) => {
    const last = state.queue.length - 1;
    if (!Number.isInteger(from) || !Number.isInteger(to)) return false;
    if (from <= state.index || to <= state.index) return false;
    if (from > last || to > last) return false;
    if (from === to) return false;
    const queue = state.queue.slice();
    const [moved] = queue.splice(from, 1);
    queue.splice(to, 0, moved);
    if (!state.shuffle) original = queue.slice();
    emit({ queue });
    return true;
  };

  /* Devuelve a `now` las pistas `gone`, cada una detras de la que tenia delante
     en `was` y nunca antes de `min` (lo ya sonado). La que haya vuelto a entrar
     mientras tanto no se repite. */
  const putBack = (now, was, gone, min) => {
    const out = now.slice();
    let at = min;
    for (const t of was) {
      const i = out.findIndex((o, n) => n >= min - 1 && o.key === t.key);
      if (i >= 0) at = Math.max(min, i + 1);
      else if (gone.has(t)) out.splice(at++, 0, t);
    }
    return out;
  };

  /* Quitar `count` pistas desde una posicion sin tocar la actual: si estaban
     antes, el indice se corre para que siga apuntando a la misma cancion.
     Devuelve como deshacerlo, o false si no habia nada que quitar. */
  const removeAt = (i, count = 1) => {
    if (!Number.isInteger(i) || i < 0 || i >= state.queue.length) return false;
    if (i === state.index) return false;
    const was = state.queue;
    const order = original;
    const gone = new Set(was.slice(i, i + count));
    original = order.filter((t) => !gone.has(t));
    emit({
      /* Por posicion: la misma pista puede estar tambien entre lo ya sonado. */
      queue: was.filter((_, n) => n < i || n >= i + count),
      index: i < state.index ? state.index - 1 : state.index,
    });
    dropRemovedPreload();
    return () => {
      /* Otra cola (otro album, otra lista): ahi ya no hay sitio al que volver. */
      if (!state.queue.some((t) => was.includes(t))) return false;
      original = putBack(original, order, gone, 0);
      emit({ queue: putBack(state.queue, was, gone, state.index + 1) });
      return true;
    };
  };

  /* «Vaciar cola»: todo lo que falta por sonar. Una Mezcla deja de dar la
     vuelta; si no, volveria a llenarse sola. */
  const clearUpcoming = () => {
    const { endless } = state;
    const undo = removeAt(state.index + 1, state.queue.length);
    if (!undo) return false;
    emit({ endless: false });
    return () => undo() && emit({ endless });
  };

  /* Quitar claves que ya no estan en la biblioteca: salen de la cola y, si la
     que suena era una, se salta a la siguiente (o se detiene). A diferencia de
     removeAt, AQUI se puede tocar la pista actual: es la que desaparece del
     disco. Se llama al confirmar el borrado, nunca durante el Deshacer. */
  const purge = (keys) => {
    if (!keys || !keys.length) return 0;
    const gone = new Set(keys);
    const before = state.queue;
    const had = before.reduce((n, t) => n + (gone.has(t.key) ? 1 : 0), 0);
    if (!had) return 0;
    for (const key of gone) prefetched.delete(key);
    const queue = before.filter((t) => !gone.has(t.key));
    original = original.filter((t) => !gone.has(t.key));
    if (!gone.has(state.track?.key)) {
      /* Las de antes corrigen el indice; la actual sigue siendo la misma. */
      let index = 0;
      for (let i = 0; i < state.index && i < before.length; i += 1) {
        if (!gone.has(before[i].key)) index += 1;
      }
      emit({ queue, index });
      dropRemovedPreload();
      return had;
    }

    const nextTrack = before.slice(state.index + 1).find((t) => !gone.has(t.key));
    if (nextTrack) {
      const index = queue.findIndex((t) => t.key === nextTrack.key);
      load(nextTrack, queue, index, "change");
    } else {
      if (audio) {
        endFade();
        audio.pause();
        try {
          audio.currentTime = 0;
        } catch {
          /* un audio falso puede no admitir seek */
        }
      }
      if (state.track) {
        notifyTrack({ type: "end", track: state.track, repeatOne: false });
      }
      emit({
        track: null,
        queue,
        index: -1,
        playing: false,
        buffering: false,
        failed: false,
        time: 0,
        duration: 0,
      });
      dropRemovedPreload();
    }
    return had;
  };

  /* Encender shuffle deja la actual primero porque el usuario acaba de elegir
     escuchar eso; apagarlo devuelve el orden de usuario, no el barajado. */
  const setShuffle = (on) => {
    const shuffle = Boolean(on);
    if (state.shuffle === shuffle) return false;
    if (!state.track) {
      emit({ shuffle });
      return true;
    }
    if (shuffle) {
      emit({
        shuffle,
        queue: shuffledFrom(state.track, original),
        index: 0,
      });
    } else {
      const queue = original.slice();
      const at = queue.findIndex((t) => t.key === state.track.key);
      emit({ shuffle, queue, index: at < 0 ? 0 : at });
    }
    return true;
  };

  const setRepeat = (mode) => {
    if (!REPEAT_MODES.includes(mode)) return false;
    if (state.repeat === mode) return false;
    emit({ repeat: mode });
    return true;
  };

  const cycleRepeat = () =>
    setRepeat(
      REPEAT_MODES[(REPEAT_MODES.indexOf(state.repeat) + 1) % REPEAT_MODES.length]
    );

  const applyVolume = (volume, muted) => {
    const a = ensureAudio();
    a.muted = muted;
    emit({ volume, muted });
    volumeStore?.set({ volume, muted });
    if (!fade) {
      a.volume = volume;
      return;
    }
    fade.from.muted = muted;
    fade.ramp();
  };

  const setVolume = (v) => {
    const volume = Math.min(Math.max(Number(v) || 0, 0), 1);
    applyVolume(volume, volume === 0);
  };

  const toggleMute = () => {
    const muted = !(state.muted || state.volume === 0);
    /* Reactivar desde 0 devolveria el silencio con el icono de sonido. */
    const volume = !muted && state.volume === 0 ? DEFAULT_VOLUME : state.volume;
    applyVolume(volume, muted);
  };

  /* La hoja de foto cambia la portada de la pista que suena sin tocar el audio.
     La cola se deja intacta: al pasar a otra pista se carga su imagen original. */
  const setArtwork = (url) => {
    const t = state.track;
    if (!t) return;
    const artwork = url || baseArt.get(t.key) || null;
    if (Object.is(t.artwork, artwork)) return;
    emit({ track: { ...t, artwork } });
  };

  /* Cambia la ficha de una pista de la cola. Con el mismo `src` no se toca el
     audio (la que suena acaba de saber su id guardable); con otro, si es la que
     suena, se carga desde el principio (no existe entera: su avance). */
  const replace = (key, track) => {
    const swap = (list) =>
      list.some((t) => t.key === key) ? list.map((t) => (t.key === key ? track : t)) : list;
    const old = state.track?.key === key ? state.track : null;
    const queue = swap(state.queue);
    if (!old && queue === state.queue) return false;
    original = swap(original);
    if (old && old.src !== track.src) load(track, queue, state.index, "retry");
    else if (old) emit({ queue, track: { ...track, artwork: old.artwork } });
    else emit({ queue });
    return true;
  };

  const subscribe = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };

  const subscribeState = (listener) => {
    stateListeners.add(listener);
    return () => stateListeners.delete(listener);
  };

  const subscribeTime = (listener) => {
    timeListeners.add(listener);
    return () => timeListeners.delete(listener);
  };

  const onTrackEvent = (fn) => {
    trackEvents.add(fn);
    return () => trackEvents.delete(fn);
  };

  const onSeek = (fn) => {
    seekEvents.add(fn);
    return () => seekEvents.delete(fn);
  };

  /* Vuelve la red: una pista que fallo sonando se reanuda sola, sin que el
     usuario toque nada (recarga con una peticion nueva, no resume() sobre lo
     mismo). La que fallo en pausa no arranca sola. */
  if (typeof window !== "undefined") {
    window.addEventListener("online", () => {
      if (state.failed && state.track && failedPlaying) reloadAt(state.time);
    });
  }

  return {
    subscribe,
    subscribeState,
    subscribeTime,
    onTrackEvent,
    onSeek,
    getState: () => state,
    getOriginal: () => original,
    play,
    resume,
    restore,
    reloadAt,
    pause,
    toggle,
    seek,
    next,
    prev,
    playAt,
    playNext,
    enqueue,
    move,
    removeAt,
    clearUpcoming,
    purge,
    setShuffle,
    setRepeat,
    cycleRepeat,
    setVolume,
    toggleMute,
    setArtwork,
    replace,
  };
}

/* Adelantar la pista ACTUAL en cuanto se construye la cola: antes solo se
   adelantaba la siguiente y la primera de un grupo llegaba fria de Drive. Sin
   memoria de las pedidas (el backend puede descartarlas): solo se salta la que
   ya es la actual. */
export function prefetchKey(key) {
  if (!key || engine.getState().track?.key === key) return false;
  try {
    fetch(`${API}/prefetch`, jsonBody({ key })).catch(() => {});
  } catch {
    /* nunca puede romper la reproduccion */
  }
  return true;
}

/* Una sola instancia para toda la app. `onPlayStart` conecta el motor con el
   video: cuando empieza a sonar una cancion, el video se pausa. */
export const engine = createEngine({ onPlayStart: pauseVideo, volumeStore });

/* El aviso de «Reproducir a continuacion» y «Añadir a la cola»: con el motor
   parado las dos arrancan la cancion, y eso es lo que hay que decir. */
export const queueNotice = (idle, done, next, many) =>
  idle ? "Reproduciendo"
    : !done ? `Ya est${many ? "án" : "á"} en la cola`
    : next ? "Sonará a continuación"
    : `Añadida${many ? "s" : ""} a la cola`;

/* «Añadir a la cola» de un album o de un grupo: cada pista al final, sin
   repetir las que ya estan. Devuelve el aviso. */
export function enqueueAll(tracks) {
  const idle = !engine.getState().track;
  const added = tracks.filter((t) => engine.enqueue(t)).length;
  return queueNotice(idle, added, false, true);
}
