import { API } from "../shared/api.js";
import { PREPARE_TTL_MS, askOnce } from "../shared/bounded.js";
import { imports } from "../import/importStore.js";

/* ---------------------------------------------------------------------------
   ADELANTAR EL SIGUIENTE STREAM

   El backend resuelve la URL del formato en ~0,2 s en el PC, pero en un
   telefono yt-dlp tarda mas, y "siguiente" se puede tocar en cualquier
   momento. Por eso se preparan, en toda la cola, los DOS streams que siguen a
   la pista actual, de cualquier fuente. Cada URL y calidad se pide una vez
   cada `PREPARE_TTL_MS` (la URL preparada caduca en el backend), sin esperar
   respuesta, y solo cuando la cola se queda quieta un instante: saltar rapido
   no dispara una rafaga.

   Si la pista sigue sonando un rato (`WIDE_DELAY_MS`), se preparan tambien
   las siguientes hasta `WIDE_AHEAD`: tocar una de ellas en la vista Cola
   arranca con la URL ya resuelta y su cabeza en la memoria del backend, sin
   esperar a YouTube. Son pocas peticiones: la ventana avanza de a una.
   ------------------------------------------------------------------------- */

export const PREPARE_DELAY_MS = 600;
export const WIDE_DELAY_MS = 4000;
export const WIDE_AHEAD = 5;
/* El mismo tope que la cache del backend (`CACHE_MAX`). */
const PREPARED_CAP = 64;

const streamUrl = (t) => {
  if (t?.kind !== "stream") return null;
  const url = t.result?.extra?.webpage_url;
  if (url) return url;
  return typeof t.key === "string" && t.key.startsWith("stream:")
    ? t.key.slice(7)
    : null;
};

/* El cuerpo de /api/stream/prepare. La calidad sale del `src` de la pista y no
   del ajuste de ahora: es la que pedira /api/stream, o sea la misma clave de
   cache. `auto` no viaja en ninguno de los dos. */
const prepareBody = (t) => {
  const url = streamUrl(t);
  return url && JSON.stringify({ url, quality: /[?&]quality=(\w+)/.exec(t.src)?.[1] });
};

/* Los cuerpos de los hasta 2 streams que siguen en la cola, sin repetidos. */
export function nextPrepares(state, count = 2) {
  const bodies = new Set();
  const queue = state?.queue || [];
  const from = Number.isInteger(state?.index) ? state.index + 1 : 0;
  for (let i = from; i < queue.length && bodies.size < count; i += 1) {
    const body = prepareBody(queue[i]);
    if (body) bodies.add(body);
  }
  return [...bodies];
}

/* Canciones importadas (T115) sin fuente aún, en la actual y las que siguen:
   se piden primero al backend para que estén listas al llegar. */
export const IMPORT_AHEAD = 10;
export function nextImports(state, count = IMPORT_AHEAD) {
  const queue = state?.queue || [];
  const from = Number.isInteger(state?.index) ? state.index : 0;
  const ids = [];
  for (let i = Math.max(0, from); i < queue.length && ids.length < count; i += 1) {
    const t = queue[i];
    if (t?.sid?.startsWith("imp:") && t.result?.source === "import") ids.push(t.sid);
  }
  return ids;
}

/* Sin el guard de "la actual es stream": una pista de biblioteca puede ir
   seguida de una emision, y esa transicion tambien tiene que estar caliente.
   `restore` deja playing y buffering a false, asi que no gasta red al volver. */
export function shouldPrepareAhead(state) {
  if (!state?.track || !(state.playing || state.buffering)) return [];
  return nextPrepares(state);
}

export function bindStreamPrefetch(engine, {
  fetchFn = (...a) => fetch(...a),
  prioritizeImports = imports.prioritize,
} = {}) {
  const prepared = new Map();
  let wanted = "";
  let timer;
  /* El aviso nunca puede romper la reproduccion; uno que falla se vuelve a
     pedir, una vez, en el proximo cambio. */
  const prepare = (body) => {
    const send = () => fetchFn(`${API}/stream/prepare`, { method: "POST", body });
    askOnce(prepared, body, send, PREPARE_TTL_MS, PREPARED_CAP);
  };
  const subscribe = engine.subscribeState || engine.subscribe;
  let wideTimer;
  const off = subscribe(() => {
    const state = engine.getState();
    const pendingImports = nextImports(state);
    if (pendingImports.length) prioritizeImports(pendingImports, true);
    const bodies = shouldPrepareAhead(state);
    if (bodies.join() === wanted) return;
    wanted = bodies.join();
    clearTimeout(timer);
    clearTimeout(wideTimer);
    timer = setTimeout(() => bodies.forEach(prepare), PREPARE_DELAY_MS);
    if (!bodies.length) return;
    wideTimer = setTimeout(() => {
      /* Solo si sigue la misma cola y la misma pista. */
      const now = shouldPrepareAhead(engine.getState());
      if (now.join() !== wanted) return;
      nextPrepares(engine.getState(), WIDE_AHEAD).forEach(prepare);
    }, WIDE_DELAY_MS);
  });
  return () => {
    clearTimeout(timer);
    clearTimeout(wideTimer);
    off();
  };
}
