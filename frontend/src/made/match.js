import { API } from "../shared/api.js";
import { setBoundedMap } from "../shared/bounded.js";
import { songIdOf } from "../shared/songId.js";
import { madeId, matched } from "./owned.js";

/* ---------------------------------------------------------------------------
   LA VERSION ENTERA DE UNA CANCION

   Una cancion de las listas no tiene id de YouTube hasta que se pregunta a
   /api/made/match/{id}. Aqui se pregunta como mucho por DOS a la vez y se
   recuerda la respuesta durante la sesion:
     - la pista encontrada, que se guarda, se descarga y suena como cualquier
       resultado de Buscar;
     - `none`: solo existe el avance de 30 s. Es lo unico que lo dice.
   Un 503 (ocupado o sin red) NO dice nada de la cancion: se lanza un error con
   su `code` y no se recuerda, para poder repetirlo.
   ------------------------------------------------------------------------- */

const CAP = 3000;
const fail = (code) => Object.assign(new Error(code), { code });

export function createMatcher({ fetchFn = (...a) => fetch(...a), max = 2 } = {}) {
  const known = new Map();
  const flying = new Map();
  const listeners = new Set();
  let version = 0;
  let running = 0;
  const waiting = [];

  const learn = (id, value) => {
    setBoundedMap(known, id, value, CAP);
    if (value !== "none") {
      const sid = songIdOf(value);
      if (sid) setBoundedMap(matched, id, sid, CAP);
    }
    version += 1;
    listeners.forEach((fn) => fn());
  };

  const ask = async (t, id) => {
    let r;
    try {
      r = await fetchFn(`${API}/made/match/${encodeURIComponent(id)}?priority=true`);
    } catch {
      throw fail("offline");
    }
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw fail(d.code || d.detail?.code || "busy");
    const track = d.track;
    if (track?.extra?.match_state === "none") {
      learn(id, "none");
      throw fail("none");
    }
    if (!songIdOf(track)) throw fail("busy");
    const full = { ...track, album: track.album || t.album || null, artwork_url: track.artwork_url || t.artwork_url || null };
    learn(id, full);
    return full;
  };

  const pump = () => {
    while (running < max && waiting.length) {
      const job = waiting.shift();
      running += 1;
      job().finally(() => {
        running -= 1;
        pump();
      });
    }
  };

  const stateOf = (t) => {
    const hit = known.get(madeId(t));
    if (hit) return hit === "none" ? "none" : "full";
    return t?.extra?.match_state === "none" ? "none" : "lazy";
  };

  const resultFor = (t) => {
    const hit = known.get(madeId(t));
    return hit && hit !== "none" ? hit : null;
  };

  /* La pista entera, o un error con `code`: none, offline o busy.
     `first`: lo que suena ahora pasa delante de un guardado en marcha. */
  const matchSong = (t, { first = false } = {}) => {
    const id = madeId(t);
    const hit = resultFor(t);
    if (hit) return Promise.resolve(hit);
    if (stateOf(t) === "none") return Promise.reject(fail("none"));
    if (flying.has(id)) return flying.get(id);
    const p = new Promise((resolve, reject) => {
      waiting[first ? "unshift" : "push"](() => ask(t, id).then(resolve, reject));
    }).finally(() => flying.delete(id));
    flying.set(id, p);
    pump();
    return p;
  };

  return {
    matchSong,
    stateOf,
    resultFor,
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    version: () => version,
  };
}

export const matcher = createMatcher();
export const matchSong = matcher.matchSong;
