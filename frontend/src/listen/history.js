import { useSyncExternalStore } from "react";
import { API, retrySwitch } from "../shared/api.js";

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

/* De las pistas recortadas se guarda aparte lo justo para saber que se oyeron,
   su cuenta, recuperarlas si vuelven a sonar y desempatar por la hora:
   `[clave, plays, skips, ms, last]`. El tope es solo del disco: en la sesion
   el registro va entero. Con 65 a 80 caracteres por pista, el tope ronda los
   630.000 (un 13 % de una cuota de localStorage de 5 millones) y, con
   `tracks`, casi 10.000 pistas recordadas sin servidor. */
const DROPPED_KEY = "spitifo:history:dropped";
const DROPPED_CAP = 8_000;

const num = (v) => Number(v) || 0;
/* Sobre pares [clave, pista]. */
const byLast = ([, a], [, b]) => num(b?.last) - num(a?.last);
const byPlays = (a, b) => num(b[1]?.plays) - num(a[1]?.plays) || byLast(a, b);

/* Las pistas que quedan y los pares [clave, pista] que se recortan. `keep`
   (la que se acaba de registrar) no se recorta aunque su hora sea antigua. */
function capTracks(tracks, keep) {
  if (Object.keys(tracks).length <= TRACKS_CAP) return { tracks, cut: [] };
  const newest = Object.entries(tracks).sort(
    (a, b) => (b[0] === keep) - (a[0] === keep) || byLast(a, b)
  );
  const rest = newest.splice(NEWEST_KEPT).sort(byPlays);
  const cut = rest.splice(TRIM_TO - NEWEST_KEPT);
  return { tracks: Object.fromEntries(newest.concat(rest)), cut };
}

/* El registro tras un recorte: delante lo recien recortado y detras lo que ya
   habia (sin lo que volvio a `tracks`), asi el tope suelta lo mas antiguo. */
function addDropped(dropped, { tracks, cut }) {
  if (!cut.length) return dropped;
  const next = new Map();
  for (const [key, t] of cut) {
    const stats = [num(t?.plays), num(t?.skips), num(t?.listened_ms)];
    if (stats.some(Boolean)) next.set(key, [...stats, num(t?.last)]);
  }
  for (const [key, stats] of dropped) {
    if (!next.has(key) && !Object.hasOwn(tracks, key)) next.set(key, stats);
  }
  return next;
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
  /* Las dos escrituras devuelven `false` si no caben. */
  write: (snapshot) => {
    try {
      localStorage.setItem(CACHE_KEY, serialize(snapshot));
      return true;
    } catch {
      return false;
    }
  },
  readDropped: () => {
    try {
      return JSON.parse(localStorage.getItem(DROPPED_KEY));
    } catch {
      return null;
    }
  },
  writeDropped: (rows) => {
    try {
      localStorage.setItem(DROPPED_KEY, JSON.stringify(rows));
      return true;
    } catch {
      return false;
    }
  },
};

const droppedFrom = (rows) =>
  new Map(
    (Array.isArray(rows) ? rows : [])
      .filter((row) => Array.isArray(row) && typeof row[0] === "string")
      .map(([key, ...stats]) => [key, [0, 1, 2, 3].map((i) => num(stats[i]))])
  );

/* `plays` por clave, para desempatar busquedas (model.plays en
   ListenProvider) y para la ficha; `lasts`, la hora del ultimo evento, y
   `heard`, las claves con algun reproducir u omitir, para "Sin escuchar
   todavia". Llevan TODAS las claves, tambien las que capTracks deja fuera; no
   se copian y `tracks` manda sobre el registro. Son Map y Set MUTABLES que no cambian de identidad entre eventos: actualizarlos
   en record() es O(1) en vez de reconstruirlos sobre TODO tracks, y al no
   cambiar de referencia no invalidan el memo de ListenProvider que usa `plays`
   (P-large-library-scale-5). */
const note = ({ plays, lasts, heard }, key, count, skips, last) => {
  plays.set(key, count);
  lasts.set(key, last);
  if (count > 0 || skips > 0) heard.add(key);
};
const indexOf = (dropped, tracks) => {
  const index = { plays: new Map(), lasts: new Map(), heard: new Set() };
  for (const [key, [plays, skips, , last]] of dropped) note(index, key, plays, skips, last);
  for (const [key, t] of Object.entries(tracks || {})) {
    note(index, key, num(t?.plays), num(t?.skips), num(t?.last));
  }
  return index;
};

/* Escribir en localStorage es sincrono y el JSON a guardar llega a cientos de
   KB: hacerlo en CADA evento bloquea el hilo principal. Se agrupan los
   escritos de un segundo en uno: el estado en memoria (lo que lee la UI)
   sigue actualizandose al instante, solo el disco se retrasa un poco. */
const WRITE_DEBOUNCE_MS = 1_000;

export function createHistory({
  fetchFn: raw = (...a) => fetch(...a),
  now = () => Date.now() / 1000,
  cache = localCache,
  windowRef = typeof window === "undefined" ? null : window,
} = {}) {
  const fetchFn = retrySwitch(raw);
  const cached = cache?.read();
  const initialTracks = cached?.tracks && typeof cached.tracks === "object" ? cached.tracks : {};
  const saved = droppedFrom(cache?.readDropped?.());
  const initial = capTracks(initialTracks);
  let dropped = addDropped(saved, initial);
  /* El registro solo se reescribe cuando un recorte lo cambia. */
  let droppedDirty = initial.cut.length > 0;
  /* El registro que acompana a la foto que hay en disco. */
  let backed = saved;
  let state = {
    ...EMPTY,
    tracks: initial.tracks,
    recent: Array.isArray(cached?.recent) ? cached.recent : [],
    ...indexOf(saved, initialTracks),
  };
  const listeners = new Set();
  let loading = null;
  let writeTimer = null;
  /* Los eventos registrados mientras el resumen viene de camino: el resumen
     los pisaria, asi que se vuelven a aplicar sobre el. */
  let replay = null;
  /* Cuantas filas del registro cupieron la ultima vez que no entro entero:
     la siguiente busqueda empieza ahi, no desde el registro completo. */
  let droppedFit = Infinity;

  /* Las que volvieron a `tracks` siguen en el registro hasta que se guarde una
     foto que las tenga. Si no cabe, se reintenta soltando su mitad mas
     antigua, hasta dejarlo vacio, empezando por lo que cupo la vez anterior.
     `true` si entro entero. */
  const saveDropped = () => {
    const returned = [...backed].filter(
      ([key]) => !dropped.has(key) && Object.hasOwn(state.tracks, key)
    );
    const rows = returned
      .concat([...dropped])
      .slice(0, DROPPED_CAP)
      .map(([key, stats]) => [key, ...stats]);
    if (cache?.writeDropped?.(rows) !== false) {
      droppedFit = Infinity;
      return true;
    }
    for (let n = Math.min(droppedFit, rows.length >> 1); ; n >>= 1) {
      if (cache.writeDropped(rows.slice(0, n)) !== false) {
        droppedFit = n;
        return false;
      }
      if (!n) return false;
    }
  };
  const savePhoto = () => {
    if (cache?.write({ tracks: state.tracks, recent: state.recent }) === false) return false;
    backed = dropped;
    return true;
  };

  /* El registro va primero, para que la foto recortada no deje sin rastro a
     esas pistas, pero la foto se guarda en todo caso: la anterior, mas grande,
     puede ser lo que no le deja sitio al registro. */
  const write = () => {
    let pending = droppedDirty && !saveDropped();
    if (!savePhoto()) {
      /* El registro le cede su sitio. */
      cache.writeDropped?.([]);
      savePhoto();
      pending = true;
    }
    /* Con la foto ya encogida puede que entre entero; si no, sigue pendiente. */
    droppedDirty = pending && !saveDropped();
  };

  /* Escribe ya mismo y cancela el aviso pendiente, si lo habia. Se usa al
     cerrar la pagina: un timer de setTimeout no llega a disparar despues de
     eso, asi que el ultimo evento se perderia sin este flush. */
  const flush = () => {
    if (writeTimer) {
      clearTimeout(writeTimer);
      writeTimer = null;
    }
    write();
  };

  const scheduleWrite = () => {
    if (!cache || writeTimer) return;
    writeTimer = setTimeout(() => {
      writeTimer = null;
      write();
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
    replay = [];
    loading = fetchFn(`${API}/listens/summary`)
      .then(async (r) => {
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error("http");
        const tracks = d.tracks && typeof d.tracks === "object" ? d.tracks : {};
        const capped = capTracks(tracks);
        /* El resumen del servidor esta completo: el registro sale solo de el. */
        droppedDirty ||= dropped.size > 0 || capped.cut.length > 0;
        dropped = addDropped(new Map(), capped);
        emit({
          ready: true,
          error: false,
          tracks: capped.tracks,
          recent: Array.isArray(d.recent) ? d.recent.slice(0, RECENT_LIMIT) : [],
          /* Una recarga entera (arranque o cambio de dispositivo) es la UNICA
             vez que plays y heard se reconstruyen enteros: no es un evento por
             tecla ni por reproduccion. */
          ...indexOf(new Map(), tracks),
        });
        const events = replay;
        replay = null;
        events.forEach(record);
      })
      .catch(() => emit({ ready: false, error: true }))
      .finally(() => {
        loading = null;
        replay = null;
      });
    return loading;
  };

  /* Aplica UN evento a la foto local. El score local repite la regla del
     backend (vida media de 60 dias) para que la lista no salte al recargar. */
  const record = (event) => {
    if (!event || typeof event.k !== "string" || !event.k) return false;
    replay?.push(event);
    const t = Number(event.t) || Math.floor(now());
    /* Una recortada que vuelve a sonar no empieza de cero. */
    const [plays = 0, skips = 0, listened = 0, heardAt = 0] = dropped.get(event.k) || [];
    const previous = state.tracks[event.k] || {
      plays,
      skips,
      listened_ms: listened,
      last: heardAt,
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

    /* Las MISMAS instancias, mutadas: ver indexOf() arriba. */
    note(state, event.k, track.plays, track.skips, track.last);
    const capped = capTracks({ ...state.tracks, [event.k]: track }, event.k);
    if (capped.cut.length) {
      dropped = addDropped(dropped, capped);
      droppedDirty = true;
    }
    emit({ tracks: capped.tracks, recent });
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
