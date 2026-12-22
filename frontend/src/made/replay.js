import { hash32 } from "../shared/cover.js";
import { dayKey, mondayOf } from "./dates.js";

/* ---------------------------------------------------------------------------
   «VUELVE A ESCUCHARLAS»

   Sale entera de la biblioteca y del historial, sin pedir nada: canciones con
   3 escuchas o mas que llevan dos meses sin sonar. Cambia cada lunes; dentro de
   la semana es siempre la misma, aunque escuches alguna (si no, desapareceria
   de la lista al tocarla). Con menos de 10 no hay lista.
   ------------------------------------------------------------------------- */

export const REPLAY_SIZE = 30;
export const REPLAY_MIN = 10;
const MIN_PLAYS = 3;
const REST_S = 61 * 86_400;
const CACHE_KEY = "spitifo:made:replay";

/* Azar con semilla: el mismo texto da siempre el mismo orden. */
export function seeded(text) {
  let a = hash32(text) || 1;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffleWith(list, random) {
  const out = list.slice();
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/* Las candidatas de la semana de `now`: [{ entry, plays, last }]. Dos claves de
   una misma cancion (el archivo y su id) suman. El corte es el lunes, no hoy:
   asi la lista no crece entre semana. */
export function replayPool({ plays, lasts }, byKey, now) {
  const limit = mondayOf(now).getTime() / 1000 - REST_S;
  const rows = new Map();
  for (const [key, n] of plays || []) {
    const entry = byKey.get(key);
    if (!entry || entry.kind === "video" || !(n > 0)) continue;
    const row = rows.get(entry) || { entry, plays: 0, last: 0 };
    row.plays += n;
    row.last = Math.max(row.last, Number(lasts?.get(key)) || 0);
    rows.set(entry, row);
  }
  return [...rows.values()].filter((r) => r.plays >= MIN_PLAYS && r.last > 0 && r.last <= limit);
}

/* La lista de la semana. Con mas de 30 candidatas se sortea entre las 90 mas
   escuchadas: cada lunes salen otras. */
export function pickReplay(state, byKey, now = new Date()) {
  const week = dayKey(mondayOf(now));
  const pool = replayPool(state, byKey, now)
    .sort((a, b) => b.plays - a.plays || a.last - b.last || (a.entry.key < b.entry.key ? -1 : 1))
    .slice(0, REPLAY_SIZE * 3);
  if (pool.length < REPLAY_MIN) return { week, rows: [] };
  return { week, rows: shuffleWith(pool, seeded(week)).slice(0, REPLAY_SIZE) };
}

const localStore = {
  read: () => {
    try {
      return JSON.parse(localStorage.getItem(CACHE_KEY));
    } catch {
      return null;
    }
  },
  write: (v) => {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(v));
    } catch {
      /* Sin almacenamiento se vuelve a elegir: la semilla da casi lo mismo. */
    }
  },
};

/* La guardada de esta semana, si sus canciones siguen en la biblioteca; si no,
   se elige y se guarda. `last` se guarda tambien: es de cuando se eligio. */
export function weekReplay(state, byKey, now = new Date(), store = localStore) {
  const week = dayKey(mondayOf(now));
  const kept = store.read();
  if (kept?.week === week && Array.isArray(kept.rows)) {
    const rows = kept.rows.map(([key, last]) => ({ entry: byKey.get(key), last })).filter((r) => r.entry);
    if (rows.length >= REPLAY_MIN) return { week, rows };
  }
  const fresh = pickReplay(state, byKey, now);
  if (fresh.rows.length) store.write({ week, rows: fresh.rows.map((r) => [r.entry.key, r.last]) });
  return fresh;
}
