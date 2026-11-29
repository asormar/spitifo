import { useSyncExternalStore } from "react";
import { API } from "../shared/api.js";

/* ---------------------------------------------------------------------------
   HISTORIAL DE ESCUCHA

   Un almacen externo como playlists.js: una foto inmutable que se reemplaza
   entera y se avisa a los suscriptores. `load` trae el resumen del backend y
   `record` aplica un evento local al instante, para que "Seguir escuchando" y
   "Mas escuchadas" se muevan sin esperar al servidor.

   El tracker (player/listens.js) llama a `record` con cada evento que emite;
   el backend es quien guarda la verdad definitiva y `load(force)` la recupera
   al abrir la app o al cambiar de dispositivo.
   ------------------------------------------------------------------------- */

const EMPTY = Object.freeze({ ready: false, error: false, tracks: {}, recent: [] });
const HALF_LIFE_DAYS = 60;
const DAY_SECONDS = 86400;
const RECENT_LIMIT = 30;
const FINISHED_MS = 10_000;

/* Con Drive el resumen tarda mas de un segundo: sin foto previa "Seguir
   escuchando" apareceria tarde arriba de todo y empujaria la pantalla. Igual
   que la biblioteca, se pinta la de la vez anterior y la real la reemplaza. */
const CACHE_KEY = "spitifo:history";

/* Tope de `tracks`: sin el, cada evento copia y guarda todo lo escuchado
   alguna vez. Al pasarlo se recorta a TRIM_TO de una vez (asi no se ordena en
   cada pista nueva): quedan las NEWEST_KEPT usadas mas recientemente (lo que
   suena ahora no se cae aunque tenga una sola escucha) y, del resto, las de
   mas reproducciones, que son las que pinta "Lo que mas escuchas". Es solo la
   foto local: el backend conserva todas las escuchas. */
const TRACKS_CAP = 2_000;
const TRIM_TO = 1_900;
const NEWEST_KEPT = 500;

const num = (v) => Number(v) || 0;
/* Sobre pares [clave, pista]. */
const byLast = ([, a], [, b]) => num(b?.last) - num(a?.last);
const byPlays = (a, b) => num(b[1]?.plays) - num(a[1]?.plays) || byLast(a, b);

function capTracks(tracks) {
  if (Object.keys(tracks).length <= TRACKS_CAP) return tracks;
  const newest = Object.entries(tracks).sort(byLast);
  const rest = newest.splice(NEWEST_KEPT).sort(byPlays);
  return Object.fromEntries(newest.concat(rest.slice(0, TRIM_TO - NEWEST_KEPT)));
}

/* El JSON de cada pista, guardado por objeto: un cambio crea un objeto nuevo,
   asi que cada escritura solo serializa lo que cambio y pega el resto. */
const fragments = new WeakMap();
const fragment = (key, track) => {
  let text = fragments.get(track);
  if (!text) {
    text = `${JSON.stringify(key)}:${JSON.stringify(track)}`;
    if (track && typeof track === "object") fragments.set(track, text);
  }
  return text;
};
const serialize = ({ tracks, recent }) =>
  `{"tracks":{${Object.keys(tracks)
    .map((key) => fragment(key, tracks[key]))
    .join(",")}},"recent":${JSON.stringify(recent)}}`;

const localCache = {
  read: () => {
    try {
      return JSON.parse(localStorage.getItem(CACHE_KEY));
    } catch {
      return null;
    }
  },
  write: (snapshot) => {
    try {
      localStorage.setItem(CACHE_KEY, serialize(snapshot));
    } catch {
      /* Sin almacenamiento se sigue sin foto. */
    }
  },
};

/* `plays` por clave, para desempatar busquedas (model.plays en
   ListenProvider). Lleva TODAS las claves, tambien las que capTracks deja
   fuera: no se copia ni se guarda. Un Map MUTABLE que nunca cambia de
   identidad: actualizarlo en record() es O(1) en vez de reconstruirlo entero
   (Object.fromEntries sobre TODO tracks) en cada evento, y al no cambiar de
   referencia no invalida el memo de ListenProvider que lo usa
   (P-large-library-scale-5). */
const playsOf = (tracks) => {
  const m = new Map();
  for (const [key, t] of Object.entries(tracks || {})) m.set(key, t?.plays || 0);
  return m;
};

/* Escribir en localStorage es sincrono y el JSON a guardar llega a cientos de
   KB: hacerlo en CADA evento bloquea el hilo principal. Se agrupan los
   escritos de un segundo en uno: el estado en memoria (lo que lee la UI)
   sigue actualizandose al instante, solo el disco se retrasa un poco. */
const WRITE_DEBOUNCE_MS = 1_000;

export function createHistory({
  fetchFn = (...a) => fetch(...a),
  now = () => Date.now() / 1000,
  cache = localCache,
  windowRef = typeof window === "undefined" ? null : window,
} = {}) {
  const cached = cache?.read();
  const initialTracks = cached?.tracks && typeof cached.tracks === "object" ? cached.tracks : {};
  let state = {
    ...EMPTY,
    tracks: capTracks(initialTracks),
    recent: Array.isArray(cached?.recent) ? cached.recent : [],
    plays: playsOf(initialTracks),
  };
  const listeners = new Set();
  let loading = null;
  let writeTimer = null;

  /* Escribe ya mismo y cancela el aviso pendiente, si lo habia. Se usa al
     cerrar la pagina: un timer de setTimeout no llega a disparar despues de
     eso, asi que el ultimo evento se perderia sin este flush. */
  const flush = () => {
    if (writeTimer) {
      clearTimeout(writeTimer);
      writeTimer = null;
    }
    cache?.write({ tracks: state.tracks, recent: state.recent });
  };

  const scheduleWrite = () => {
    if (!cache || writeTimer) return;
    writeTimer = setTimeout(() => {
      writeTimer = null;
      cache.write({ tracks: state.tracks, recent: state.recent });
    }, WRITE_DEBOUNCE_MS);
  };

  const emit = (patch) => {
    state = { ...state, ...patch };
    if ("tracks" in patch || "recent" in patch) scheduleWrite();
    listeners.forEach((fn) => fn());
  };
  const subscribe = (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };
  windowRef?.addEventListener("pagehide", flush);
  /* En Android la app pasa a segundo plano sin pagehide: al ocultarse se
     escribe lo pendiente, por si el sistema la cierra despues. */
  windowRef?.document?.addEventListener?.("visibilitychange", () => {
    if (writeTimer && windowRef.document.visibilityState === "hidden") flush();
  });

  const load = (force = false) => {
    if (loading) return loading;
    if (state.ready && !force) return Promise.resolve();
    loading = fetchFn(`${API}/listens/summary`)
      .then(async (r) => {
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error("http");
        const tracks = d.tracks && typeof d.tracks === "object" ? d.tracks : {};
        emit({
          ready: true,
          error: false,
          tracks: capTracks(tracks),
          recent: Array.isArray(d.recent) ? d.recent.slice(0, RECENT_LIMIT) : [],
          /* Una recarga entera (arranque o cambio de dispositivo) es la UNICA
             vez que plays se reconstruye entero: no es un evento por tecla
             ni por reproduccion. */
          plays: playsOf(tracks),
        });
      })
      .catch(() => emit({ ready: false, error: true }))
      .finally(() => {
        loading = null;
      });
    return loading;
  };

  /* Aplica UN evento a la foto local. El score local repite la regla del
     backend (vida media de 60 dias) para que la lista no salte al recargar. */
  const record = (event) => {
    if (!event || typeof event.k !== "string" || !event.k) return false;
    const t = Number(event.t) || Math.floor(now());
    const previous = state.tracks[event.k] || {
      /* Una recortada que vuelve a sonar no empieza de cero. */
      plays: state.plays.get(event.k) || 0,
      skips: 0,
      listened_ms: 0,
      last: 0,
      score: 0,
      pos: 0,
      dur: 0,
    };
    const elapsed = previous.last ? Math.max(0, t - previous.last) : 0;
    let score =
      (Number(previous.score) || 0) *
      2 ** (-(elapsed / DAY_SECONDS) / HALF_LIFE_DAYS);
    const outcome = event.o;
    if (outcome === "play") score += 1;
    else if (outcome === "skip") score = Math.max(0, score - 0.5);
    score = Math.max(0, score);

    const latest = t >= (previous.last || 0);
    const track = {
      ...previous,
      plays: previous.plays + (outcome === "play" ? 1 : 0),
      skips: previous.skips + (outcome === "skip" ? 1 : 0),
      listened_ms: previous.listened_ms + (Number(event.l) || 0),
      last: latest ? t : previous.last,
      score,
      pos: latest ? Number(event.p) || 0 : previous.pos,
      dur: latest ? Number(event.d) || 0 : previous.dur,
    };

    const entry = {
      key: event.k,
      last: track.last,
      pos: track.pos,
      dur: track.dur,
      o: latest ? outcome : state.recent.find((e) => e.key === event.k)?.o,
    };
    const recent = [entry, ...state.recent.filter((e) => e.key !== event.k)]
      .sort((a, b) => b.last - a.last)
      .slice(0, RECENT_LIMIT);

    /* La MISMA instancia de Map, mutada: ver playsOf() arriba. */
    state.plays.set(event.k, track.plays);
    emit({ tracks: capTracks({ ...state.tracks, [event.k]: track }), recent });
    return true;
  };

  return { subscribe, getState: () => state, load, record, flush, flushCache: flush };
}

export const history = createHistory();

export function useHistory(selector = (s) => s) {
  return useSyncExternalStore(history.subscribe, () => selector(history.getState()));
}

/* "Seguir escuchando": lo que quedo a medias. Si no hay nada a medias se
   devuelve la ultima pista, para que la seccion no quede vacia. */
export function continueListening(state, n = 5) {
  const recent = state?.recent || [];
  const unfinished = recent.filter(
    (e) => Number(e.pos) < Number(e.dur) - FINISHED_MS
  );
  const list = unfinished.length ? unfinished : recent.slice(0, 1);
  return list.slice(0, Math.max(0, n));
}

/* "Mas escuchadas": claves por plays y, en empate, por el ultimo evento. */
export function mostPlayed(state, n = 5) {
  const tracks = state?.tracks || {};
  return Object.entries(tracks)
    .sort(byPlays)
    .slice(0, Math.max(0, n))
    .map(([key]) => key);
}
