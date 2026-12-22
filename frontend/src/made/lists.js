import { useEffect, useSyncExternalStore } from "react";
import { API } from "../shared/api.js";
import { setBoundedMap } from "../shared/bounded.js";
import { madeId } from "./owned.js";
import { daysBetween, parseDay } from "./dates.js";

/* ---------------------------------------------------------------------------
   LAS LISTAS Y SU ESTADO

   Un almacen por lista (`genre:cumbia`, `weekly:current`, `weekly:previous`,
   `news`, `release:<id>`) fuera de las paginas: Atras, girar el telefono o
   volver a montar la pagina la dejan como estaba, con lo cargado, el orden y el
   filtro. Cada lista es { status, songs, … }:
     status  loading · ready · building · empty · few · offline · busy · error
     view    lo que elige quien mira: { sort, shown, filter }
   ------------------------------------------------------------------------- */

export const PAGE = 25;
const FETCH = 50;
/* Una lista abierta hace mas de esto se vuelve a pedir en silencio al entrar. */
const FRESH_MS = 10 * 60_000;
export const POLL_MS = 4000;
const CAP = 40;

const VIEW = Object.freeze({ sort: "top", shown: PAGE, filter: "all" });
export const EMPTY_LIST = Object.freeze({ status: "loading", songs: [], groups: [], releases: [], view: VIEW });

const STATES = new Set(["ready", "building", "empty", "few", "offline", "busy"]);
const list = (v) => (Array.isArray(v) ? v : []);

/* La misma cancion no sale dos veces (dos paginas pueden solaparse). */
export function joinSongs(a, b) {
  const seen = new Set(a.map(madeId));
  return [...a, ...b.filter((t) => t && madeId(t) && !seen.has(madeId(t)) && seen.add(madeId(t)))];
}

/* La respuesta de cada ruta, en una sola forma. */
export function readAnswer(id, d) {
  const status = STATES.has(d?.state) ? d.state : "error";
  if (id === "news") {
    const releases = list(d.releases);
    return { status: status === "ready" && !releases.length ? "empty" : status, releases, checkedAt: d.checked_at ?? null };
  }
  if (id.startsWith("weekly:")) {
    const groups = list(d.groups).map((g) => ({ because: g.because, songs: joinSongs([], list(g.songs)) }))
      .filter((g) => g.songs.length);
    return { status, groups, songs: joinSongs([], groups.flatMap((g) => g.songs)), week: d.week, next: d.next, have: d.have ?? 0, need: d.need ?? 5 };
  }
  const songs = joinSongs([], list(d.songs));
  return { status: status === "ready" && !songs.length ? "empty" : status, songs, total: Math.max(Number(d.total) || 0, songs.length), more: Boolean(d.more) };
}

const urlOf = (id, offset = 0) => {
  const at = id.indexOf(":");
  const rest = id.slice(at + 1);
  if (id === "news") return `${API}/made/news`;
  if (id.startsWith("weekly:")) return `${API}/made/weekly?week=${rest}`;
  if (id.startsWith("release:")) return `${API}/made/release/${encodeURIComponent(rest)}`;
  return `${API}/genre-songs?genre=${encodeURIComponent(rest)}&offset=${offset}&limit=${FETCH}`;
};

export function createLists({ fetchFn = (...a) => fetch(...a), now = () => Date.now() } = {}) {
  const lists = new Map();
  const flying = new Map();
  const listeners = new Set();
  const get = (id) => lists.get(id) || EMPTY_LIST;
  const set = (id, patch) => {
    setBoundedMap(lists, id, { ...get(id), ...patch }, CAP);
    listeners.forEach((fn) => fn());
  };
  const setView = (id, patch) => set(id, { view: { ...get(id).view, ...patch } });

  const once = (id, run) => {
    if (flying.has(id)) return flying.get(id);
    const p = run().finally(() => flying.delete(id));
    flying.set(id, p);
    return p;
  };

  const ask = async (id, offset) => {
    const r = await fetchFn(urlOf(id, offset));
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return { state: d.code === "offline" ? "offline" : "error" };
    return d;
  };

  /* Una recarga que falla no borra lo que ya se ve. */
  const load = (id) => once(id, async () => {
    const had = get(id).status === "ready";
    if (!had && get(id).status !== "building") set(id, { status: "loading" });
    let next;
    try {
      next = readAnswer(id, await ask(id, 0));
    } catch {
      next = { status: "error" };
    }
    if (had && next.status !== "ready") return;
    /* Lo que ya se habia cargado de mas se queda detras de lo nuevo. */
    if (had && id.startsWith("genre:")) next.songs = joinSongs(next.songs, get(id).songs);
    if (had && id.startsWith("genre:")) next.more = next.songs.length < next.total;
    set(id, { ...next, at: now() });
  });

  const ensure = (id) => {
    const cur = lists.get(id);
    if (cur?.status === "ready" && now() - cur.at < FRESH_MS) return Promise.resolve();
    return load(id);
  };

  /* La pagina siguiente de un genero. `all`: hasta el final, que es lo que
     hace falta para ordenar o filtrar de verdad. */
  const more = (id, { all = false } = {}) => once(`${id}+`, async () => {
    set(id, { loadingMore: true, moreError: false });
    try {
      do {
        const cur = get(id);
        if (!cur.more) break;
        const next = readAnswer(id, await ask(id, cur.songs.length));
        if (next.status !== "ready" && next.status !== "empty") throw new Error(next.status);
        const songs = joinSongs(cur.songs, next.songs);
        /* Sin nada nuevo no hay mas, diga lo que diga la cuenta. */
        const stuck = songs.length === cur.songs.length;
        set(id, { songs, total: stuck ? songs.length : Math.max(next.total, songs.length), more: next.more && !stuck });
      } while (all);
      set(id, { loadingMore: false });
      return true;
    } catch {
      set(id, { loadingMore: false, moreError: true });
      return false;
    }
  });

  return {
    get,
    load,
    ensure,
    more,
    setView,
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

export const lists = createLists();

/* La lista `id` mientras la pagina se ve: se pide al entrar y, si el servidor
   la esta preparando, se vuelve a preguntar cada 4 s solo con ella delante. */
export function useList(id, active) {
  const state = useSyncExternalStore(lists.subscribe, () => (id ? lists.get(id) : EMPTY_LIST));
  useEffect(() => {
    if (id && active) lists.ensure(id);
  }, [id, active]);
  const building = active && state.status === "building";
  useEffect(() => {
    if (!building) return undefined;
    const timer = setInterval(() => document.visibilityState !== "hidden" && lists.load(id), POLL_MS);
    return () => clearInterval(timer);
  }, [id, building]);
  return state;
}

/* --- Que se ve y en que orden ------------------------------------------------ */

/* Los tres ordenes de un genero. `rank`: mas alto = mas conocida. */
export function sortSongs(songs, sort, isOwned = () => false) {
  if (sort === "new") return songs.filter((t) => !isOwned(t));
  if (sort !== "rare") return songs;
  const rank = (t) => (Number.isFinite(t.extra?.rank) ? t.extra.rank : Infinity);
  return songs.map((t, i) => [t, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || b[1] - a[1]).map(([t]) => t);
}

export function releaseGroups(releases, filter = "all", now = new Date()) {
  if (filter !== "all") return [{ title: null, items: releases.filter((r) => r.type === filter) }];
  const week = [];
  const rest = [];
  for (const r of releases) {
    const d = parseDay(r.date);
    (d && daysBetween(d, now) <= 7 ? week : rest).push(r);
  }
  return [{ title: "Últimos 7 días", items: week }, { title: "Últimos 30 días", items: rest }].filter((g) => g.items.length);
}

/* --- «No me interesa» --------------------------------------------------------- */

/* Se recuerda en este dispositivo: el servidor no tiene donde apuntarlo. */
const HIDDEN_KEY = "spitifo:made:hidden";
const HIDDEN_CAP = 1000;
const readHidden = () => {
  try {
    return new Set(list(JSON.parse(localStorage.getItem(HIDDEN_KEY))));
  } catch {
    return new Set();
  }
};
let hidden = null;
const hiddenListeners = new Set();
const setHidden = (next) => {
  hidden = next;
  try {
    localStorage.setItem(HIDDEN_KEY, JSON.stringify([...next].slice(-HIDDEN_CAP)));
  } catch {
    /* Dura lo que la sesion. */
  }
  hiddenListeners.forEach((fn) => fn());
};
export const hiddenSongs = {
  get: () => (hidden ||= readHidden()),
  hide: (id) => setHidden(new Set(hiddenSongs.get()).add(id)),
  show: (id) => setHidden(new Set([...hiddenSongs.get()].filter((x) => x !== id))),
  subscribe: (fn) => {
    hiddenListeners.add(fn);
    return () => hiddenListeners.delete(fn);
  },
};
export const useHidden = () => useSyncExternalStore(hiddenSongs.subscribe, hiddenSongs.get);
