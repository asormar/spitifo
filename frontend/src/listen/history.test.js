import { afterEach, describe, expect, it, vi } from "vitest";
import { mixEntries } from "./mixes.js";
import {
  continueListening,
  createHistory,
  mostPlayed,
} from "./history.js";
import { topItems } from "./home.js";

const json = (status, data) => ({
  ok: status < 400,
  status,
  json: async () => data,
});

function setup(response) {
  const calls = [];
  const store = createHistory({
    fetchFn: async (url) => {
      calls.push(url);
      return response;
    },
    now: () => 1000,
    cache: null,
  });
  return { store, calls };
}

const event = (patch = {}) => ({
  t: 1000,
  k: "A/A - Uno.mp3",
  d: 200_000,
  l: 200_000,
  p: 200_000,
  r: "end",
  o: "play",
  ...patch,
});

describe("load", () => {
  it("fills tracks and recent and marks the store ready", async () => {
    const { store, calls } = setup(json(200, {
      tracks: { k: { plays: 2, skips: 0, listened_ms: 1, last: 1, score: 1, pos: 1, dur: 2 } },
      recent: [{ key: "k", last: 1, pos: 1, dur: 2, o: "play" }],
    }));
    await store.load();
    expect(calls).toEqual(["/api/listens/summary"]);
    expect(store.getState()).toMatchObject({
      ready: true,
      error: false,
      tracks: { k: { plays: 2 } },
      recent: [{ key: "k" }],
    });
  });

  it("does not repeat the request once ready unless forced", async () => {
    const { store, calls } = setup(json(200, { tracks: {}, recent: [] }));
    await store.load();
    await store.load();
    expect(calls).toHaveLength(1);
    await store.load(true);
    expect(calls).toHaveLength(2);
  });

  it("flags a failure", async () => {
    const { store } = setup(json(500, {}));
    await store.load();
    expect(store.getState()).toMatchObject({ ready: false, error: true });
  });
});

describe("load while recording", () => {
  it("keeps a listen recorded while the summary was on its way", async () => {
    let answer;
    const store = createHistory({
      fetchFn: () => new Promise((resolve) => { answer = resolve; }),
      now: () => 1000,
      cache: null,
    });
    const loading = store.load();
    store.record(event({ k: "nueva", t: 1500 }));
    answer(json(200, {
      tracks: { vieja: { plays: 3, skips: 0, listened_ms: 1, last: 900, score: 3, pos: 0, dur: 2 } },
      recent: [{ key: "vieja", last: 900, pos: 0, dur: 2, o: "play" }],
    }));
    await loading;
    const state = store.getState();
    expect(state.tracks.nueva).toMatchObject({ plays: 1, last: 1500 });
    expect(state.tracks.vieja).toMatchObject({ plays: 3 });
    expect(state.recent.map((e) => e.key)).toEqual(["nueva", "vieja"]);
    expect(state.plays.get("nueva")).toBe(1);
  });

  it("does not replay it on the next load", async () => {
    let answer;
    const summary = { tracks: {}, recent: [] };
    const store = createHistory({
      fetchFn: () => new Promise((resolve) => { answer = resolve; }),
      now: () => 1000,
      cache: null,
    });
    const first = store.load();
    store.record(event({ k: "nueva", t: 1500 }));
    answer(json(200, summary));
    await first;
    const second = store.load(true);
    answer(json(200, summary));
    await second;
    expect(store.getState().tracks).not.toHaveProperty("nueva");
  });
});

describe("record", () => {
  it("applies a play immediately and moves the key to the front", () => {
    const { store } = setup(json(200, {}));
    store.record(event({ t: 10, k: "viejo", last: 10 }));
    store.record(event({ t: 20, k: "nuevo", l: 5_000, p: 5_000, o: "partial" }));
    expect(store.getState().recent.map((e) => e.key)).toEqual(["nuevo", "viejo"]);
    expect(store.getState().tracks.nuevo).toMatchObject({
      plays: 0,
      listened_ms: 5_000,
      last: 20,
      pos: 5_000,
      dur: 200_000,
    });
  });

  it("bumps plays and skips and keeps a distinct recent", () => {
    const { store } = setup(json(200, {}));
    store.record(event({ t: 10, k: "k" }));
    store.record(event({ t: 20, k: "k", o: "skip", r: "next", l: 1_000, p: 1_000 }));
    const state = store.getState();
    expect(state.tracks.k).toMatchObject({ plays: 1, skips: 1, last: 20 });
    expect(state.recent).toEqual([
      { key: "k", last: 20, pos: 1_000, dur: 200_000, o: "skip" },
    ]);
  });

  it("ignores events without a key", () => {
    const { store } = setup(json(200, {}));
    expect(store.record({})).toBe(false);
    expect(store.getState().recent).toEqual([]);
  });
});

describe("selectors", () => {
  const state = {
    tracks: {
      a: { plays: 3, last: 10 },
      b: { plays: 3, last: 20 },
      c: { plays: 1, last: 30 },
      d: { plays: 0, last: 40 },
    },
    recent: [
      { key: "c", pos: 199_000, dur: 200_000, last: 30 },
      { key: "b", pos: 50_000, dur: 200_000, last: 20 },
      { key: "a", pos: 10_000, dur: 200_000, last: 10 },
    ],
  };

  it("continueListening keeps the unfinished ones, newest first", () => {
    expect(continueListening(state, 5).map((e) => e.key)).toEqual(["b", "a"]);
    expect(continueListening(state, 1).map((e) => e.key)).toEqual(["b"]);
  });

  it("continueListening falls back to the last played", () => {
    const finished = {
      ...state,
      recent: [{ key: "c", pos: 200_000, dur: 200_000, last: 30 }],
    };
    expect(continueListening(finished).map((e) => e.key)).toEqual(["c"]);
  });

  it("mostPlayed sorts by plays and then by last", () => {
    expect(mostPlayed(state, 5)).toEqual(["b", "a", "c", "d"]);
    expect(mostPlayed(state, 2)).toEqual(["b", "a"]);
  });
});

describe("history cache", () => {
  const memoryCache = (initial) => {
    let saved = initial;
    return { read: () => saved, write: (v) => { saved = v; }, saved: () => saved };
  };

  it("starts from the previous snapshot before the summary arrives", () => {
    const cache = memoryCache({ tracks: { "A/A - Uno.mp3": { plays: 2 } }, recent: [{ key: "A/A - Uno.mp3" }] });
    const store = createHistory({ fetchFn: async () => json(200, {}), cache });
    expect(store.getState()).toMatchObject({ ready: false, recent: [{ key: "A/A - Uno.mp3" }] });
  });

  it("saves what it loads and what it records, once the write is flushed", async () => {
    const cache = memoryCache(null);
    const store = createHistory({
      fetchFn: async () => json(200, { tracks: {}, recent: [] }),
      now: () => 1000,
      cache,
    });
    await store.load();
    store.record(event());
    /* La escritura no es sincronica con el evento (P-large-library-scale-9):
       sin flushear, el cache todavia no vio el play nuevo. */
    expect(cache.saved()).toBeNull();
    store.flush();
    expect(cache.saved().recent[0].key).toBe("A/A - Uno.mp3");
  });

  it("coalesces several records into one write", async () => {
    const cache = memoryCache(null);
    let writes = 0;
    const counting = { read: cache.read, write: (v) => { writes += 1; cache.write(v); } };
    const store = createHistory({ fetchFn: async () => json(200, {}), now: () => 1000, cache: counting });
    store.record(event({ k: "a" }));
    store.record(event({ k: "b" }));
    store.record(event({ k: "c" }));
    expect(writes).toBe(0);
    store.flushCache();
    expect(writes).toBe(1);
    expect(Object.keys(cache.saved().tracks).sort()).toEqual(["a", "b", "c"]);
  });

  it("ignores a broken snapshot", () => {
    const store = createHistory({ fetchFn: async () => json(200, {}), cache: memoryCache({ tracks: 3, recent: "x" }) });
    expect(store.getState()).toMatchObject({ tracks: {}, recent: [] });
  });

  it("debounces repeated writes into one, a second after the last event", () => {
    vi.useFakeTimers();
    let writes = 0;
    const cache = { read: () => null, write: () => { writes += 1; } };
    const store = createHistory({ fetchFn: async () => json(200, {}), now: () => 1000, cache });

    store.record(event({ k: "a" }));
    store.record(event({ t: 1001, k: "b" }));
    store.record(event({ t: 1002, k: "c" }));
    expect(writes).toBe(0);
    expect(store.getState().tracks).toHaveProperty("c");

    vi.advanceTimersByTime(1000);
    expect(writes).toBe(1);
    vi.useRealTimers();
  });

  it("flush writes immediately and cancels the pending debounce", () => {
    vi.useFakeTimers();
    let writes = 0;
    const cache = { read: () => null, write: () => { writes += 1; } };
    const store = createHistory({ fetchFn: async () => json(200, {}), now: () => 1000, cache });

    store.record(event());
    store.flush();
    expect(writes).toBe(1);
    vi.advanceTimersByTime(2000);
    expect(writes).toBe(1);
    vi.useRealTimers();
  });
});

describe("tracks cap", () => {
  const CAP = 2000;
  const stat = (plays, last) => ({
    plays, skips: 0, listened_ms: 0, last, score: plays, pos: 0, dur: 200_000,
  });
  /* `n` pistas en el formato guardado hasta ahora: una sola escucha y mas
     recientes cuanto mayor el indice. */
  const many = (n, extra = {}) => {
    const tracks = {};
    for (let i = 0; i < n; i++) tracks[`k${i}`] = stat(1, 1000 + i);
    return { ...tracks, ...extra };
  };
  const fromServer = async (tracks, cache = null) => {
    const store = createHistory({
      fetchFn: async () => json(200, { tracks, recent: [] }),
      now: () => 1_000_000,
      cache,
      windowRef: null,
    });
    await store.load();
    return store;
  };
  const size = (store) => Object.keys(store.getState().tracks).length;
  const writtenBy = (snapshot) => {
    let saved = null;
    return {
      read: () => snapshot,
      write: (v) => { saved = v; },
      saved: () => saved,
    };
  };

  it("keeps at most the cap from the server summary", async () => {
    const store = await fromServer(many(5000));
    expect(size(store)).toBeLessThanOrEqual(CAP);
    expect(size(store)).toBeGreaterThan(CAP - 200);
  });

  it("keeps the most played and the most recently used", async () => {
    /* Las favoritas son viejisimas; las ultimas usadas solo tienen un omitir. */
    const store = await fromServer(
      many(5000, { favorita: stat(90, 1), otra: stat(40, 2), recien: stat(0, 999_999) })
    );
    const { tracks } = store.getState();
    expect(tracks).toHaveProperty("favorita");
    expect(tracks).toHaveProperty("otra");
    expect(tracks).toHaveProperty("recien");
    expect(tracks).toHaveProperty("k4999");
    expect(tracks).toHaveProperty("k4600");
    expect(tracks).not.toHaveProperty("k0");
    expect(mostPlayed(store.getState(), 2)).toEqual(["favorita", "otra"]);
  });

  it("stays at the cap while recording new tracks", async () => {
    const store = await fromServer(many(CAP, { favorita: stat(90, 1) }));
    for (let i = 0; i < 500; i++) {
      store.record(event({ t: 500_000 + i, k: `nueva${i}` }));
      expect(size(store)).toBeLessThanOrEqual(CAP);
      expect(store.getState().tracks).toHaveProperty(`nueva${i}`);
    }
    expect(store.getState().tracks).toHaveProperty("favorita");
    expect(store.getState().tracks).toHaveProperty("nueva0");
  });

  it("does not trim below the cap", async () => {
    const store = await fromServer(many(CAP));
    expect(size(store)).toBe(CAP);
  });

  it("keeps the play count of a dropped track that sounds again", async () => {
    const store = await fromServer(many(5000));
    expect(store.getState().tracks).not.toHaveProperty("k0");
    /* plays sigue completo: desempata las busquedas sin guardarse. */
    expect(store.getState().plays.get("k0")).toBe(1);
    store.record(event({ t: 2_000_000, k: "k0" }));
    expect(store.getState().tracks.k0.plays).toBe(2);
    expect(store.getState().plays.get("k0")).toBe(2);
  });

  it("writes a snapshot that does not grow with the history", async () => {
    const written = [];
    for (const n of [5000, 20000]) {
      const cache = writtenBy(null);
      const store = await fromServer(many(n), cache);
      store.record(event({ t: 2_000_000, k: "otra" }));
      store.flush();
      written.push(Object.keys(cache.saved().tracks).length);
    }
    expect(written[0]).toBeLessThanOrEqual(CAP);
    expect(written[1]).toBe(written[0]);
  });

  it("serializes only the changed track on each write, whatever the size", async () => {
    vi.useFakeTimers();
    const cost = [];
    for (const n of [100, 1800]) {
      let saved = null;
      vi.stubGlobal("localStorage", {
        getItem: () => null,
        setItem: (_, text) => { saved = text; },
      });
      const store = createHistory({
        fetchFn: async () => json(200, { tracks: many(n), recent: [] }),
        now: () => 1_000_000,
        windowRef: null,
      });
      await store.load();
      store.flush();
      store.record(event({ t: 2_000_000, k: 'con "comillas"/ñ.mp3' }));
      const spy = vi.spyOn(JSON, "stringify");
      store.flush();
      cost.push(spy.mock.results.reduce((sum, r) => sum + r.value.length, 0));
      spy.mockRestore();
      const { tracks, recent } = store.getState();
      expect(JSON.parse(saved)).toEqual({ tracks, recent });
    }
    expect(cost[1]).toBe(cost[0]);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("reads an oversized snapshot saved by the previous version and trims it", () => {
    const snapshot = {
      tracks: many(5000, { favorita: stat(90, 1) }),
      recent: [{ key: "k4999", last: 5999, pos: 1, dur: 2, o: "play" }],
    };
    const cache = writtenBy(snapshot);
    const store = createHistory({ fetchFn: async () => json(200, {}), cache, windowRef: null });
    expect(size(store)).toBeLessThanOrEqual(CAP);
    expect(store.getState().tracks.favorita).toEqual(stat(90, 1));
    expect(store.getState().recent).toEqual(snapshot.recent);
    store.flush();
    expect(Object.keys(cache.saved().tracks)).toHaveLength(size(store));
  });

  it("reads a small snapshot saved by the previous version untouched", () => {
    const snapshot = { tracks: many(3), recent: [] };
    const store = createHistory({
      fetchFn: async () => json(200, {}),
      cache: writtenBy(snapshot),
      windowRef: null,
    });
    expect(store.getState().tracks).toEqual(snapshot.tracks);
  });
});

describe("tracks dropped by the cap", () => {
  const DROPPED_KEY = "spitifo:history:dropped";
  const stat = (plays, skips, ms, last) => ({
    plays, skips, listened_ms: ms, last, score: plays, pos: 0, dur: 200_000,
  });
  /* 3.000 pistas recientes: `soloOmitida` y `vieja` son las que caen. */
  const summaryOf = (n = 3000) => {
    const tracks = {
      soloOmitida: stat(0, 3, 4_000, 5),
      vieja: stat(1, 2, 90_000, 6),
    };
    for (let i = 0; i < n; i++) tracks[`k${i}`] = stat(1, 0, 1, 1000 + i);
    return tracks;
  };
  const lib = [
    { key: "soloOmitida", kind: "audio" },
    { key: "vieja", kind: "audio" },
    { key: "nunca", kind: "audio" },
  ];
  const unheard = (store) => mixEntries("new", lib, store.getState(), new Map()).map((e) => e.key);

  /* El almacenamiento real del store, en memoria y contando escrituras. */
  const storage = () => {
    const items = new Map();
    const writes = [];
    vi.stubGlobal("localStorage", {
      getItem: (k) => items.get(k) ?? null,
      setItem: (k, text) => { writes.push(k); items.set(k, text); },
    });
    return {
      items,
      dropped: () => JSON.parse(items.get(DROPPED_KEY) ?? "[]"),
      droppedWrites: () => writes.filter((k) => k === DROPPED_KEY).length,
    };
  };
  const open = (tracks) =>
    createHistory({
      fetchFn: async () => (tracks ? json(200, { tracks, recent: [] }) : json(500, {})),
      now: () => 1_000_000,
      windowRef: null,
    });
  /* Una sesion con servidor que guarda, y otra que arranca sin el. */
  const restarted = async (tracks = summaryOf()) => {
    const first = open(tracks);
    await first.load();
    first.flush();
    const second = open(null);
    await second.load();
    return second;
  };

  afterEach(() => vi.unstubAllGlobals());

  it("does not put a skipped-only dropped track back in the unheard mix", async () => {
    storage();
    const store = open(summaryOf());
    await store.load();
    expect(store.getState().tracks).not.toHaveProperty("soloOmitida");
    expect(unheard(store)).toEqual(["nunca"]);
  });

  it("remembers dropped tracks after a restart without the server", async () => {
    storage();
    const store = await restarted();
    expect(store.getState().tracks).not.toHaveProperty("vieja");
    expect(unheard(store)).toEqual(["nunca"]);
    expect(store.getState().plays.get("vieja")).toBe(1);
    expect(store.getState().plays.get("soloOmitida")).toBe(0);
  });

  it("gives a dropped track back its skips and time when it sounds again", async () => {
    storage();
    const store = await restarted();
    store.record(event({ t: 2_000_000, k: "vieja", l: 1_000 }));
    expect(store.getState().tracks.vieja).toMatchObject({ plays: 2, skips: 2, listened_ms: 91_000 });
    store.record(event({ t: 2_000_001, k: "soloOmitida", o: "skip", l: 500 }));
    expect(store.getState().tracks.soloOmitida).toMatchObject({ plays: 0, skips: 4, listened_ms: 4_500 });
  });

  it("recovers them too within the session that dropped them", async () => {
    storage();
    const store = open(summaryOf());
    await store.load();
    store.record(event({ t: 2_000_000, k: "vieja", l: 1_000 }));
    expect(store.getState().tracks.vieja).toMatchObject({ plays: 2, skips: 2, listened_ms: 91_000 });
  });

  it("migrates an oversized snapshot of the previous version", async () => {
    const { items } = storage();
    items.set("spitifo:history", JSON.stringify({ tracks: summaryOf(), recent: [] }));
    open(null).flush();
    expect(unheard(open(null))).toEqual(["nunca"]);
  });

  it("keeps the earlier dropped tracks when recording trims again", async () => {
    const disk = storage();
    const store = await restarted();
    for (let i = 0; i < 250; i++) store.record(event({ t: 2_000_000 + i, k: `nueva${i}` }));
    store.flush();
    const next = open(null);
    expect(unheard(next)).toEqual(["nunca"]);
    expect(next.getState().plays.get("vieja")).toBe(1);
    const keys = disk.dropped().map(([key]) => key);
    expect(new Set(keys).size).toBe(keys.length);
    const kept = next.getState().tracks;
    expect(keys.filter((key) => key in kept)).toEqual([]);
  });

  it("caps the side record", async () => {
    const disk = storage();
    const store = open(summaryOf(15_000));
    await store.load();
    store.flush();
    expect(disk.dropped()).toHaveLength(8_000);
    for (let i = 0; i < 250; i++) store.record(event({ t: 2_000_000 + i, k: `nueva${i}` }));
    store.flush();
    expect(disk.dropped()).toHaveLength(8_000);
  });

  it("writes the side record only when it trims", async () => {
    const disk = storage();
    const store = open(summaryOf(1998));
    await store.load();
    store.flush();
    store.record(event({ t: 2_000_000, k: "k1" }));
    store.flush();
    expect(disk.droppedWrites()).toBe(0);
    store.record(event({ t: 2_000_001, k: "una mas" }));
    store.flush();
    expect(disk.droppedWrites()).toBe(1);
    store.record(event({ t: 2_000_002, k: "otra mas" }));
    store.flush();
    expect(disk.droppedWrites()).toBe(1);
  });

  it("empties the side record when the server no longer overflows", async () => {
    const disk = storage();
    await restarted();
    const store = open({});
    await store.load();
    store.flush();
    expect(disk.dropped()).toEqual([]);
    expect(unheard(store)).toEqual(["soloOmitida", "vieja", "nunca"]);
  });

  /* Una cuota como la de localStorage: cuenta claves y valores de todo. */
  const quota = (limit = Infinity) => {
    const disk = storage();
    const state = { limit };
    const { setItem } = localStorage;
    localStorage.setItem = (k, text) => {
      let used = k.length + text.length;
      for (const [key, value] of disk.items) {
        if (key !== k) used += key.length + value.length;
      }
      if (used > state.limit) throw new Error("QuotaExceededError");
      setItem(k, text);
    };
    const photo = () => JSON.parse(disk.items.get("spitifo:history"));
    return { ...disk, state, photo };
  };
  /* Lo que ocupan en disco la foto recortada y el registro entero. */
  const sizes = async () => {
    const disk = storage();
    const store = open(summaryOf());
    await store.load();
    store.flush();
    return {
      photo: disk.items.get("spitifo:history").length,
      record: disk.items.get(DROPPED_KEY).length,
    };
  };

  it("migrates an oversized snapshot with the storage nearly full, losing nothing", () => {
    const disk = quota();
    const old = JSON.stringify({ tracks: summaryOf(), recent: [] });
    disk.items.set("spitifo:history", old);
    disk.state.limit = old.length + 1_000;
    open(null).flush();
    expect(Object.keys(disk.photo().tracks).length).toBeLessThanOrEqual(2000);
    expect(unheard(open(null))).toEqual(["nunca"]);
    expect(open(null).getState().plays.get("vieja")).toBe(1);
  });

  it("keeps saving the snapshot when the side record only fits in part", async () => {
    const { photo, record } = await sizes();
    const disk = quota(photo + Math.round(record * 0.7));
    const store = open(summaryOf());
    await store.load();
    store.flush();
    /* La foto crece escucha a escucha: el registro le va cediendo sitio. */
    for (let i = 0; i < 90; i++) {
      store.record(event({ t: 2_000_000 + i, k: `nueva${i}` }));
      store.flush();
      expect(disk.photo().recent[0].key).toBe(`nueva${i}`);
    }
    const rows = disk.dropped();
    expect(rows.length).toBeGreaterThan(0);
    const [key] = rows[0];
    const next = open(null);
    expect(next.getState().tracks).not.toHaveProperty(key);
    expect(next.getState().heard.has(key)).toBe(true);
    expect(mixEntries("new", [{ key, kind: "audio" }], next.getState(), new Map())).toEqual([]);
  });

  it("saves the snapshot even when not one dropped row fits", async () => {
    const { photo } = await sizes();
    const disk = quota(photo + 45);
    const store = open(summaryOf());
    await store.load();
    store.flush();
    expect(Object.keys(disk.photo().tracks)).toHaveLength(1900);
    expect(disk.dropped()).toEqual([]);
  });

  it("writes the whole side record again once there is room", async () => {
    const { photo, record } = await sizes();
    const disk = quota(photo + Math.round(record * 0.7));
    const store = open(summaryOf());
    await store.load();
    store.flush();
    expect(disk.dropped().map(([key]) => key)).not.toContain("vieja");
    disk.state.limit = Infinity;
    store.record(event({ t: 2_000_000, k: "k2999" }));
    store.flush();
    expect(unheard(open(null))).toEqual(["nunca"]);
    expect(open(null).getState().tracks.k2999.plays).toBe(2);
  });

  it("reads side rows saved with four fields, without the time", () => {
    const disk = storage();
    disk.items.set(DROPPED_KEY, JSON.stringify([["vieja", 4, 1, 90_000], ["soloOmitida", 0, 3, 4_000]]));
    const store = open(null);
    expect(store.getState().plays.get("vieja")).toBe(4);
    expect(store.getState().lasts.get("vieja")).toBe(0);
    expect(unheard(store)).toEqual(["nunca"]);
    store.record(event({ k: "vieja", t: 2_000_000 }));
    expect(store.getState().tracks.vieja).toMatchObject({ plays: 5, skips: 1, listened_ms: 290_000 });
  });

  it("does not search again from the whole side record on every save while it only fits in part", async () => {
    const { photo, record } = await sizes();
    /* Cabe algo menos de una sexta parte: sin memoria, cada guardado probaba
       entero, la mitad, la cuarta, la octava y la dieciseisava parte. */
    const disk = quota(photo + Math.round(record * 0.15));
    let tries = 0;
    const { setItem } = localStorage;
    localStorage.setItem = (k, text) => {
      if (k === DROPPED_KEY) tries += 1;
      return setItem(k, text);
    };
    const store = open(summaryOf());
    await store.load();
    store.flush();
    store.record(event({ t: 2_000_000, k: "nueva0" }));
    store.flush();
    tries = 0;
    store.record(event({ t: 2_000_001, k: "nueva1" }));
    store.flush();
    /* Dos intentos por guardado del registro (entero y lo que cupo la vez
       anterior); el guardado lo prueba antes y despues de la foto. */
    expect(tries).toBeLessThanOrEqual(4);
    expect(disk.dropped().length).toBeGreaterThan(0);
  });

  it("keeps a returned track in the side record until a snapshot with it is saved", async () => {
    const disk = storage();
    const store = open(summaryOf());
    await store.load();
    store.flush();
    const { setItem } = localStorage;
    localStorage.setItem = (k, text) => {
      if (k === "spitifo:history") throw new Error("SecurityError");
      setItem(k, text);
    };
    /* `vieja` vuelve a `tracks` y el recorte siguiente reescribe el registro. */
    store.record(event({ t: 2_000_000, k: "vieja" }));
    for (let i = 0; i < 100; i++) store.record(event({ t: 2_000_001 + i, k: `nueva${i}` }));
    store.flush();
    expect(store.getState().tracks).toHaveProperty("vieja");
    expect(disk.items.get("spitifo:history")).not.toContain('"vieja"');
    expect(unheard(open(null))).toEqual(["nunca"]);
    /* Con la foto ya guardada, la fila sobrante sale en el recorte siguiente. */
    localStorage.setItem = setItem;
    store.flush();
    for (let i = 100; i < 250; i++) store.record(event({ t: 2_000_001 + i, k: `nueva${i}` }));
    store.flush();
    expect(disk.dropped().map(([key]) => key)).not.toContain("vieja");
    expect(unheard(open(null))).toEqual(["nunca"]);
  });

  it("breaks a tie in the most played by the latest event, dropped or not", async () => {
    storage();
    const tracks = { ...summaryOf(1998), vieja: stat(1, 2, 90_000, 900) };
    tracks.soloOmitida = stat(0, 3, 4_000, 5);
    tracks.k0 = stat(1, 0, 1, 7);
    const dropped = (state) => {
      const byKey = new Map(["vieja", "k0"].map((key) => [key, { key, kind: "audio" }]));
      return topItems(state, byKey, 2).map((t) => [t.entry.key, t.last]);
    };
    for (let i = 1998; i < 2100; i++) tracks[`k${i}`] = stat(1, 0, 1, 1000 + i);
    const first = open(tracks);
    await first.load();
    first.flush();
    expect(first.getState().tracks).not.toHaveProperty("vieja");
    expect(dropped(first.getState())).toEqual([["vieja", 900], ["k0", 7]]);
    const second = open(null);
    expect(dropped(second.getState())).toEqual([["vieja", 900], ["k0", 7]]);
    /* Un evento atrasado no le quita la hora que ya tenia. */
    second.record(event({ t: 800, k: "vieja", o: "skip" }));
    expect(second.getState().tracks.vieja.last).toBe(900);
  });

  it("keeps skips and time within the session for a row beyond the saved cap", async () => {
    storage();
    const tracks = summaryOf(15_000);
    const store = open(tracks);
    await store.load();
    store.record(event({ t: 2_000_000, k: "vieja", l: 1_000 }));
    expect(store.getState().tracks.vieja).toMatchObject({ plays: 2, skips: 2, listened_ms: 91_000 });
  });

  it("does not drop the track that has just been recorded, however old its time", async () => {
    storage();
    const store = open(summaryOf(1998));
    await store.load();
    store.record(event({ t: 1, k: "atrasada" }));
    expect(store.getState().tracks).toHaveProperty("atrasada");
    expect(Object.keys(store.getState().tracks).length).toBeLessThanOrEqual(2000);
  });

  it("ignores a broken side record", () => {
    const { items } = storage();
    for (const text of ["{", '{"a":1}', '[null,3,["a"],[1,2,3,4]]']) {
      items.set(DROPPED_KEY, text);
      expect(() => open(null)).not.toThrow();
    }
  });
});

describe("plays map", () => {
  it("starts from the cached tracks and stays the same reference across records", () => {
    const cache = { read: () => ({ tracks: { a: { plays: 2 }, b: { plays: 1 } }, recent: [] }), write: () => {} };
    const store = createHistory({ fetchFn: async () => json(200, {}), cache });
    const plays = store.getState().plays;
    expect(plays.get("a")).toBe(2);
    expect(plays.get("b")).toBe(1);

    store.record(event({ k: "a" }));
    expect(store.getState().plays).toBe(plays); // misma instancia: no invalida memos
    expect(plays.get("a")).toBe(3);
  });

  it("a full load() rebuilds it from the server's tracks", async () => {
    const store = createHistory({
      fetchFn: async () => json(200, { tracks: { x: { plays: 5 }, y: { plays: 0 } }, recent: [] }),
      cache: null,
    });
    await store.load();
    expect(store.getState().plays.get("x")).toBe(5);
    expect(store.getState().plays.get("y")).toBe(0);
    expect(store.getState().plays.get("nunca-sonada")).toBeUndefined();
  });
});
