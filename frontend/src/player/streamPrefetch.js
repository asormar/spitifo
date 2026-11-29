import { API } from "../shared/api.js";
import { addBoundedSet } from "../shared/bounded.js";

/* ---------------------------------------------------------------------------
   ADELANTAR EL SIGUIENTE STREAM

   El backend resuelve la URL del formato en ~0,2 s en el PC, pero en un
   telefono yt-dlp tarda mas, y "siguiente" se puede tocar en cualquier
   momento. Por eso se preparan, en toda la cola, los DOS streams que siguen a
   la pista actual, de cualquier fuente. Cada URL y calidad se pide una vez,
   sin esperar respuesta, y solo cuando la cola se queda quieta un instante:
   saltar rapido no dispara una rafaga. La URL preparada vale horas (el backend
   la guarda).
   ------------------------------------------------------------------------- */

export const PREPARE_DELAY_MS = 600;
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

/* Sin el guard de "la actual es stream": una pista de biblioteca puede ir
   seguida de una emision, y esa transicion tambien tiene que estar caliente.
   `restore` deja playing y buffering a false, asi que no gasta red al volver. */
export function shouldPrepareAhead(state) {
  if (!state?.track || !(state.playing || state.buffering)) return [];
  return nextPrepares(state);
}

export function bindStreamPrefetch(engine, { fetchFn = (...a) => fetch(...a) } = {}) {
  const prepared = new Set();
  let wanted = "";
  let timer;
  const prepare = (body) => {
    if (prepared.has(body)) return;
    addBoundedSet(prepared, body, PREPARED_CAP);
    /* El aviso nunca puede romper la reproduccion; uno que falla se olvida y
       se vuelve a pedir en el proximo cambio. */
    new Promise((done) => done(fetchFn(`${API}/stream/prepare`, { method: "POST", body })))
      .catch(() => prepared.delete(body));
  };
  const subscribe = engine.subscribeState || engine.subscribe;
  const off = subscribe(() => {
    const bodies = shouldPrepareAhead(engine.getState());
    if (bodies.join() === wanted) return;
    wanted = bodies.join();
    clearTimeout(timer);
    timer = setTimeout(() => bodies.forEach(prepare), PREPARE_DELAY_MS);
  });
  return () => {
    clearTimeout(timer);
    off();
  };
}
