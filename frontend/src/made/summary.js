import { useSyncExternalStore } from "react";
import { API } from "../shared/api.js";
import { POLL_MS } from "./lists.js";
import { checkedOn, longDay, parseDay } from "./dates.js";

/* ---------------------------------------------------------------------------
   EL RESUMEN DE «HECHAS PARA TI»

   GET /api/made, que nunca espera a la red. Se pide con Inicio ya pintado
   (MadeSlot.jsx); la ultima respuesta se guarda para que la proxima vez el
   estante salga entero al instante. `opened`: lo que ya se abrio, para quitar
   la etiqueta «Nueva».
   ------------------------------------------------------------------------- */

const CACHE_KEY = "spitifo:made";
const SEEN_KEY = "spitifo:made:seen";
const FRESH_MS = 60_000;

const read = (key) => {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
};
const write = (key, value) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* Sin almacenamiento se pide cada vez. */
  }
};

export function createSummary({ fetchFn = (...a) => fetch(...a), now = () => Date.now() } = {}) {
  const cached = read(CACHE_KEY);
  let state = { data: cached?.weekly ? cached : null, error: false, seen: read(SEEN_KEY) || {} };
  let at = 0;
  let loading = null;
  const listeners = new Set();
  const set = (patch) => {
    state = { ...state, ...patch };
    listeners.forEach((fn) => fn());
  };
  const load = (force = false) => {
    if (loading) return loading;
    if (!force && at && now() - at < FRESH_MS && !waiting()) return Promise.resolve();
    loading = fetchFn(`${API}/made`)
      .then(async (r) => {
        const d = await r.json();
        if (!r.ok || !d?.weekly || !d?.news) throw new Error("http");
        at = now();
        write(CACHE_KEY, d);
        set({ data: d, error: false });
      })
      .catch(() => set({ error: true }))
      .finally(() => {
        loading = null;
      });
    return loading;
  };
  const waiting = () => state.data?.weekly.state === "building" || state.data?.news.state === "building";
  const markSeen = (what, stamp) => {
    if (!stamp || state.seen[what] === stamp) return;
    const seen = { ...state.seen, [what]: stamp };
    write(SEEN_KEY, seen);
    set({ seen });
  };
  return {
    getState: () => state,
    load,
    waiting,
    markSeen,
    pollMs: POLL_MS,
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

export const summary = createSummary();
export const useSummary = () => useSyncExternalStore(summary.subscribe, summary.getState);

/* Lo que ensena el estante: `few` (la tarjeta que cuenta artistas), `failed` (el
   aviso con Reintentar) y las tarjetas. `replay`: cuantas canciones tiene
   «Vuelve a escucharlas». `home`: en Inicio las novedades vacias no salen. */
export function shelfCards({ data, error, seen }, replay, { home = false, now = new Date() } = {}) {
  const cards = [];
  const w = data?.weekly;
  const n = data?.news;
  const failed = error || ["offline", "busy", "error"].includes(w?.state);
  const few = w?.state === "few";
  if (w?.state === "ready" && w.count > 0) {
    cards.push({ id: "weekly", list: "weekly", title: "Descubrimiento semanal", sub: `${w.count} canciones · nueva cada lunes`, isNew: seen.weekly !== w.week });
  } else if (w?.previous && !few) {
    /* La de esta semana aun no esta: sigue la anterior. */
    const week = parseDay(w.week);
    if (week) week.setDate(week.getDate() - 7);
    cards.push({ id: "previous", list: "weekly", title: "Descubrimiento semanal", sub: week ? `Semana del ${longDay(week)}` : "Semana pasada", isNew: false });
  }
  if (n && (n.count > 0 || (!home && n.state === "ready"))) {
    const text = checkedOn(n.checked_at, now);
    cards.push({ id: "news", list: "news", title: "Novedades de tus artistas", sub: text ? text[0].toUpperCase() + text.slice(1) : "Últimos 30 días", isNew: n.count > 0 && Boolean(n.latest) && seen.news !== n.latest });
  }
  if (replay > 0) cards.push({ id: "replay", list: "replay", title: "Vuelve a escucharlas", sub: `${replay} canciones tuyas`, isNew: false });
  return { cards, few: few ? { have: w.have || 0, need: w.need || 5 } : null, failed: failed && !few, building: w?.state === "building" && !w.previous };
}
