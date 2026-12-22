import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMatcher } from "./match.js";
import { matched, ownedMade } from "./owned.js";
import { pendingTrack, previewOf, trackOf } from "./tracks.js";
import { createFollower, playSongs } from "./play.js";
import { saveMany, savedText } from "./save.js";
import { saving } from "./saving.js";
import { createLists, joinSongs, PAGE, readAnswer, releaseGroups, sortSongs } from "./lists.js";
import { createSummary, shelfCards } from "./summary.js";
import { pickReplay, REPLAY_SIZE, replayPool, weekReplay } from "./replay.js";
import { pickRange, songItem } from "./items.js";
import { checkedOn, dayKey, lastTime, mondayOf, nextMonday, parseDay } from "./dates.js";
import { copyName, genreMeta, listIdOf, newsMeta, replayMeta, thousands, weeklyMeta } from "./meta.js";

const song = (id, extra = {}) => ({
  source: "listenbrainz", source_id: id, title: `Tema ${id}`, artist: "Marea Lenta", album: "Nueve pisos", duration_s: 200, artwork_url: null, ...extra,
  extra: { mbid: id, rank: 1, match_state: "lazy", needs_resolve: true, ...extra.extra },
});
const yt = (n) => String(n).padStart(11, "x");
const full = (id, n = id) => song(id, { extra: { match_state: "full", webpage_url: `https://www.youtube.com/watch?v=${yt(n)}` } });
const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
const tick = () => new Promise((r) => setTimeout(r, 0));
const LIB = { entries: [], byKey: new Map(), savedById: new Map() };

beforeEach(() => matched.clear());

describe("matcher", () => {
  it("nunca pregunta por más de dos a la vez, y la que suena pasa delante", async () => {
    const free = [];
    const asked = [];
    const m = createMatcher({ fetchFn: (url) => new Promise((done) => {
      const id = /match\/([^?]+)/.exec(url)[1];
      asked.push(id);
      free.push(() => done(json(200, { track: full(id) })));
    }) });
    const all = ["1", "2", "3", "4"].map((id) => m.matchSong(song(id)));
    const now = m.matchSong(song("9"), { first: true });
    expect(asked).toEqual(["1", "2"]);
    free.shift()();
    await tick();
    expect(asked).toEqual(["1", "2", "9"]);
    while (free.length) {
      free.shift()();
      await tick();
    }
    expect((await Promise.all([...all, now])).map((t) => t.source_id)).toEqual(["1", "2", "3", "4", "9"]);
  });

  it("solo `none` dice que no existe entera: un 503 se puede repetir", async () => {
    const answers = [json(503, { code: "busy" }), json(200, { track: song("1", { extra: { match_state: "none" } }) })];
    const m = createMatcher({ fetchFn: async () => answers.shift() });
    await expect(m.matchSong(song("1"))).rejects.toMatchObject({ code: "busy" });
    expect(m.stateOf(song("1"))).toBe("lazy");
    await expect(m.matchSong(song("1"))).rejects.toMatchObject({ code: "none" });
    expect(m.stateOf(song("1"))).toBe("none");
    expect(songItem(song("1"), LIB, m).only30).toBe(true);
  });

  it("sin red falla con `offline` y no lo recuerda", async () => {
    const m = createMatcher({ fetchFn: async () => { throw new TypeError("red"); } });
    await expect(m.matchSong(song("1"))).rejects.toMatchObject({ code: "offline" });
    expect(m.stateOf(song("1"))).toBe("lazy");
  });
});

describe("lo que ya es tuyo", () => {
  const entry = (extra) => ({ key: "a.mp3", title: "Tema 1", artist: "Marea Lenta feat. Otra", duration: 203, ...extra });
  it("se reconoce por artista, título y una duración parecida", () => {
    expect(ownedMade(song("1"), [entry()])?.key).toBe("a.mp3");
    expect(ownedMade(song("1"), [entry({ duration: 260 })])).toBeNull();
    expect(ownedMade(song("1"), [entry({ artist: "Otra" })])).toBeNull();
    expect(ownedMade(song("1"), [entry({ kind: "video" })])).toBeNull();
  });
  it("o por el id con el que se guardó, aunque el título no coincida", () => {
    matched.set("1", `yt:${yt(1)}`);
    const e = entry({ key: `yt:${yt(1)}`, sid: `yt:${yt(1)}`, title: "Otro nombre" });
    expect(ownedMade(song("1"), [e], new Map(), new Map([[e.key, e]]))).toBe(e);
  });
});

describe("pistas", () => {
  it("sin buscar aún suena por stream y sin `sid`; el avance es otra pista", () => {
    const m = createMatcher();
    expect(trackOf(song("1"), LIB, "full", m)).toMatchObject({ key: "made:1", kind: "stream", sid: null, mid: "1" });
    expect(trackOf(song("1"), LIB, "full", m).src).toContain("/api/made/stream/1");
    expect(trackOf(song("1"), LIB, "preview", m)).toMatchObject({ key: "madepv:1", kind: "preview", src: expect.stringContaining("/api/made/preview/1") });
  });
  it("con la versión entera, la misma clave que tendrá al guardarse", async () => {
    const m = createMatcher({ fetchFn: async () => json(200, { track: full("1") }) });
    await m.matchSong(song("1"));
    expect(trackOf(song("1"), LIB, "full", m)).toMatchObject({ sid: `yt:${yt(1)}`, mid: "1" });
  });
});

describe("playSongs", () => {
  const engine = () => ({ play: vi.fn(), setShuffle: vi.fn(), getState: () => ({ shuffle: false }) });
  const songs = ["1", "2", "3"].map((id) => song(id));
  it("pone la cola entera y empieza por la tocada", () => {
    const e = engine();
    expect(playSongs(songs, { at: 1, lib: LIB, online: true, source: "made:X", engine: e })).toBe(true);
    const [track, opts] = e.play.mock.calls[0];
    expect(track.mid).toBe("2");
    expect(opts).toMatchObject({ index: 1, source: "made:X" });
    expect(opts.queue).toHaveLength(3);
  });
  it("sin red solo suena lo descargado, y si no hay nada lo dice", () => {
    const e = engine();
    const show = vi.fn();
    expect(playSongs(songs, { lib: LIB, online: false, engine: e, show })).toBe(false);
    expect(show).toHaveBeenCalledWith("Sin conexión. Ninguna de estas canciones está descargada.");
    const own = { key: "a.mp3", title: "Tema 2", artist: "Marea Lenta", duration: 200, downloaded: true };
    playSongs(songs, { lib: { ...LIB, entries: [own], byKey: new Map([[own.key, own]]) }, online: false, engine: e, show });
    expect(e.play.mock.calls[0][1].queue.map((t) => t.mid)).toEqual(["2"]);
  });
});

describe("follower", () => {
  function setup(opts) {
    let state = { track: null };
    let fn;
    const engine = {
      getState: () => state, subscribeState: (f) => (fn = f), replace: vi.fn((key, t) => { state = { ...state, track: t }; }), reloadAt: vi.fn(), next: vi.fn(),
    };
    const show = vi.fn();
    createFollower(engine, { online: () => true, ...opts }).listen(show);
    return { engine, show, go: async (next) => { state = next; fn(); await tick(); await tick(); } };
  }
  it("al sonar le pone el id guardable sin cambiar el audio", async () => {
    const { engine, go } = setup({ match: async () => full("1") });
    const track = pendingTrack(song("1"));
    await go({ track, playing: true });
    expect(engine.replace).toHaveBeenCalledWith("made:1", expect.objectContaining({ key: track.key, src: track.src, sid: `yt:${yt(1)}` }));
  });
  it("si no existe entera sigue con el avance y lo dice", async () => {
    const { engine, show, go } = setup({ match: async () => { throw Object.assign(new Error(), { code: "none" }); } });
    await go({ track: pendingTrack(song("1")), failed: true });
    expect(engine.replace.mock.calls[0][1]).toMatchObject({ kind: "preview", mid: "1" });
    expect(show).toHaveBeenCalledWith("No encontramos entera «Tema 1». Suena el avance de 30 s.");
  });
  it("un 503 no la convierte en avance", async () => {
    const { engine, go } = setup({ match: async () => { throw Object.assign(new Error(), { code: "busy" }); } });
    await go({ track: pendingTrack(song("1")), failed: true });
    expect(engine.replace).not.toHaveBeenCalled();
  });
  it("un avance que no existe pasa a la siguiente; uno ocupado, no", async () => {
    const gone = setup({ fetchFn: async () => ({ status: 404 }) });
    await gone.go({ track: previewOf(song("1")), failed: true });
    expect(gone.engine.next).toHaveBeenCalled();
    const busy = setup({ fetchFn: async () => ({ status: 503 }) });
    await busy.go({ track: previewOf(song("1")), failed: true });
    expect(busy.engine.next).not.toHaveBeenCalled();
    expect(busy.show).toHaveBeenCalledWith("No se pudo cargar el avance. Prueba otra vez en un momento.");
  });
});

describe("saveMany", () => {
  const own = { key: "a.mp3", title: "Tema 1", artist: "Marea Lenta", duration: 200 };
  const lib = { ...LIB, entries: [own] };
  it("conserva el orden, no repite lo tuyo, cuenta las que fallan y avisa del avance", async () => {
    const seen = [];
    const stop = saving.subscribe(() => seen.push(`${saving.getState().done}/${saving.getState().total}`));
    const save = vi.fn(async (list) => ({ keys: list.map((t) => `k${t.source_id}`), fresh: list.map((t) => t.source_id) }));
    const out = await saveMany(["1", "2", "3", "4", "5", "6", "7"].map((id) => song(id)), lib, {
      save, match: async (t) => { if (t.source_id === "4") throw new Error("none"); return t; },
    });
    stop();
    expect(out).toEqual({ keys: ["a.mp3", "k2", "k3", "k5", "k6", "k7"], fresh: ["2", "3", "5", "6", "7"], failed: 1 });
    expect(save).toHaveBeenCalledTimes(2);
    expect(seen).toEqual(["0/6", "4/6", "0/0"]);
    expect(savedText(out)).toBe("5 canciones guardadas en Tu biblioteca. Una no se pudo guardar.");
  });
  it("si el guardado falla, la tanda cuenta como fallida", async () => {
    const out = await saveMany([song("2"), song("3")], LIB, { match: async (t) => t, save: async () => null });
    expect(out).toEqual({ keys: [], fresh: [], failed: 2 });
    expect(savedText(out)).toBe("No se pudo guardar ninguna de las 2.");
    expect(savedText({ fresh: [], failed: 0 })).toBe("Ya estaban en Tu biblioteca.");
  });
});

describe("el estado de una lista", () => {
  const page = (from, n, total) => ({ state: "ready", total, more: from + n < total, songs: Array.from({ length: n }, (_, i) => song(`s${from + i}`)) });
  it("lee cada respuesta: vacía, pocas, preparando y rara", () => {
    expect(readAnswer("genre:x", { state: "ready", songs: [] }).status).toBe("empty");
    expect(readAnswer("weekly:current", { state: "few", have: 2, need: 5 })).toMatchObject({ status: "few", have: 2, need: 5 });
    expect(readAnswer("news", { state: "ready", releases: [] }).status).toBe("empty");
    expect(readAnswer("news", { state: "building" }).status).toBe("building");
    expect(readAnswer("genre:x", { state: "???" }).status).toBe("error");
  });
  it("carga, pide más sin repetir y conserva orden y cuenta al volver", async () => {
    const urls = [];
    const store = createLists({ fetchFn: async (url) => {
      urls.push(url);
      return json(200, url.includes("offset=0") ? page(0, 50, 80) : page(48, 32, 80));
    } });
    await store.ensure("genre:dream pop");
    expect(urls[0]).toContain("genre=dream%20pop&offset=0&limit=50");
    store.setView("genre:dream pop", { sort: "rare", shown: PAGE * 2 });
    expect(await store.more("genre:dream pop")).toBe(true);
    expect(store.get("genre:dream pop")).toMatchObject({ status: "ready", more: false, view: { sort: "rare", shown: 50 } });
    expect(store.get("genre:dream pop").songs).toHaveLength(80);
    await store.ensure("genre:dream pop");
    expect(urls).toHaveLength(2);
  });
  it("si falla dice error, y reintentar la trae", async () => {
    const answers = [json(503, { code: "busy" }), json(200, page(0, 3, 3))];
    const store = createLists({ fetchFn: async () => answers.shift() });
    await store.load("genre:x");
    expect(store.get("genre:x").status).toBe("error");
    await store.load("genre:x");
    expect(store.get("genre:x").status).toBe("ready");
  });
  it("una recarga que falla no borra lo que se ve, y «más» que falla se puede repetir", async () => {
    const answers = [json(200, page(0, 50, 80)), json(503, { code: "busy" }), json(503, {})];
    let clock = 0;
    const store = createLists({ fetchFn: async () => answers.shift(), now: () => clock });
    await store.ensure("genre:x");
    expect(await store.more("genre:x")).toBe(false);
    expect(store.get("genre:x")).toMatchObject({ moreError: true, loadingMore: false });
    clock = 1e9;
    await store.ensure("genre:x");
    expect(store.get("genre:x")).toMatchObject({ status: "ready" });
    expect(store.get("genre:x").songs).toHaveLength(50);
  });
  it("sin red dice `offline` solo si lo dice el servidor", async () => {
    const store = createLists({ fetchFn: async () => json(503, { code: "offline" }) });
    await store.load("news");
    expect(store.get("news").status).toBe("offline");
  });
});

describe("orden y grupos", () => {
  const songs = [song("a", { extra: { rank: 9 } }), song("b", { extra: { rank: 5 } }), song("c", { extra: { rank: 7 } })];
  const ids = (l) => l.map((t) => t.source_id).join("");
  it("ordena un género de las tres formas", () => {
    expect(ids(sortSongs(songs, "top"))).toBe("abc");
    expect(ids(sortSongs(songs, "rare"))).toBe("bca");
    expect(ids(sortSongs(songs, "new", (t) => t.source_id === "b"))).toBe("ac");
    expect(ids(joinSongs(songs, [songs[1], song("d")]))).toBe("abcd");
  });
  it("parte las novedades en 7 y 30 días, y un tipo va seguido", () => {
    const now = new Date(2026, 11, 22);
    const r = [{ id: 1, type: "single", date: "2026-12-15" }, { id: 2, type: "album", date: "2026-12-14" }];
    expect(releaseGroups(r, "all", now).map((g) => [g.title, g.items.length])).toEqual([["Últimos 7 días", 1], ["Últimos 30 días", 1]]);
    expect(releaseGroups(r, "album", now)).toEqual([{ title: null, items: [r[1]] }]);
  });
  it("Mayús elige todo el tramo, hacia arriba o hacia abajo", () => {
    expect([...pickRange(["a", "b", "c", "d"], new Set(["a"]), "d", "b")].sort()).toEqual(["a", "b", "c", "d"]);
    expect([...pickRange(["a", "b"], new Set(), "x", "b")]).toEqual(["b"]);
  });
});

describe("Vuelve a escucharlas", () => {
  const now = new Date(2026, 11, 22, 12);
  const old = new Date(2026, 8, 1).getTime() / 1000;
  const make = (n, over = {}) => {
    const byKey = new Map();
    const plays = new Map();
    const lasts = new Map();
    for (let i = 0; i < n; i += 1) {
      const key = `k${i}`;
      byKey.set(key, { key, title: key });
      plays.set(key, over.plays ?? 5);
      lasts.set(key, over.last ?? old);
    }
    return { byKey, state: { plays, lasts } };
  };
  const memory = () => {
    let v = null;
    return { read: () => v, write: (x) => { v = JSON.parse(JSON.stringify(x)); } };
  };
  it("elige las de 3 escuchas o más con dos meses sin sonar", () => {
    const { byKey, state } = make(4);
    state.plays.set("k0", 2);
    state.lasts.set("k1", now.getTime() / 1000 - 30 * 86400);
    byKey.get("k2").kind = "video";
    state.plays.set("borrada", 9);
    expect(replayPool(state, byKey, now).map((r) => r.entry.key)).toEqual(["k3"]);
  });
  it("suma el archivo y su id, y cuenta la última de los dos", () => {
    const e = { key: "a.mp3" };
    const byKey = new Map([["a.mp3", e], ["yt:1", e]]);
    const state = { plays: new Map([["a.mp3", 1], ["yt:1", 2]]), lasts: new Map([["a.mp3", old], ["yt:1", old + 9]]) };
    expect(replayPool(state, byKey, now)).toEqual([{ entry: e, plays: 3, last: old + 9 }]);
  });
  it("con menos de 10 no hay lista; con muchas, 30", () => {
    const few = make(9);
    expect(pickReplay(few.state, few.byKey, now).rows).toEqual([]);
    const many = make(100);
    expect(pickReplay(many.state, many.byKey, now).rows).toHaveLength(REPLAY_SIZE);
  });
  it("no cambia en la semana aunque escuches una, y el lunes sí", () => {
    const { byKey, state } = make(60);
    const store = memory();
    const keys = (d) => weekReplay(state, byKey, d, store).rows.map((r) => r.entry.key);
    const first = keys(now);
    state.lasts.set(first[0], now.getTime() / 1000);
    expect(keys(new Date(2026, 11, 27, 23))).toEqual(first);
    const next = keys(new Date(2026, 11, 28, 1));
    expect(next).not.toEqual(first);
    expect(next).not.toContain(first[0]);
  });
});

describe("el estante", () => {
  const now = new Date(2026, 11, 22, 12);
  const data = (weekly, news) => ({
    data: { weekly: { state: "ready", week: "2026-12-21", count: 30, ...weekly }, news: { state: "ready", count: 3, latest: "2026-12-21", checked_at: now.getTime() / 1000, ...news } },
    error: false, seen: {},
  });
  const ids = (s, replay = 0, o = { now }) => shelfCards(s, replay, o).cards.map((c) => c.id);
  it("pone solo las tres listas, con «Nueva» hasta abrirlas", () => {
    const { cards } = shelfCards(data(), 24, { now });
    expect(cards.map((c) => [c.title, c.sub, c.isNew])).toEqual([
      ["Descubrimiento semanal", "30 canciones · nueva cada lunes", true],
      ["Novedades de tus artistas", "Actualizada hoy", true],
      ["Vuelve a escucharlas", "24 canciones tuyas", false],
    ]);
    expect(shelfCards({ ...data(), seen: { weekly: "2026-12-21", news: "2026-12-21" } }, 0, { now }).cards.some((c) => c.isNew)).toBe(false);
  });
  it("con pocos artistas cuenta cuántos llevas", () => {
    const out = shelfCards(data({ state: "few", count: 0, have: 2, need: 5 }, { count: 0 }), 0, { home: true, now });
    expect(out).toMatchObject({ cards: [], few: { have: 2, need: 5 }, failed: false });
  });
  it("si falla la de esta semana, avisa y sigue la anterior", () => {
    const out = shelfCards(data({ state: "error", count: 0, previous: true }), 0, { now });
    expect(out.failed).toBe(true);
    expect(out.cards[0]).toMatchObject({ id: "previous", sub: "Semana del 14 de diciembre" });
  });
  it("las novedades vacías no salen en Inicio, pero sí en Tu biblioteca", () => {
    expect(ids(data({}, { count: 0 }), 0, { home: true, now })).toEqual(["weekly"]);
    expect(ids(data({}, { count: 0 }))).toEqual(["weekly", "news"]);
  });
  it("el resumen se pide una vez por minuto y un fallo conserva lo anterior", async () => {
    let clock = 1;
    const answers = [json(200, data().data), json(503, {})];
    const fetchFn = vi.fn(async () => answers.shift());
    const s = createSummary({ fetchFn, now: () => clock });
    await s.load();
    await s.load();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    clock += 61_000;
    await s.load();
    expect(s.getState()).toMatchObject({ error: true, data: { weekly: { count: 30 } } });
  });
});

describe("fechas y textos", () => {
  const now = new Date(2026, 11, 22, 12);
  it("las semanas empiezan en lunes", () => {
    expect(dayKey(mondayOf(new Date(2026, 11, 27)))).toBe("2026-12-21");
    expect(dayKey(nextMonday(new Date(2026, 11, 28)))).toBe("2027-01-04");
    expect(parseDay("no")).toBeNull();
  });
  it("dice cuándo se actualizó y la última vez", () => {
    expect(checkedOn(now.getTime() / 1000, now)).toBe("actualizada hoy");
    expect(checkedOn(new Date(2026, 11, 21).getTime() / 1000, now)).toBe("actualizada ayer");
    expect(checkedOn(null, now)).toBe("");
    expect(lastTime(new Date(2026, 5, 3).getTime() / 1000, now)).toBe("Última vez en junio");
    expect(lastTime(new Date(2025, 5, 3).getTime() / 1000, now)).toBe("Última vez en junio de 2025");
  });
  it("arma las cabeceras", () => {
    expect(thousands(2216)).toBe("2.216");
    expect(genreMeta({ songs: [song("1"), song("2")], more: false, total: 2 })).toBe("2 canciones de 1 artista");
    expect(genreMeta({ songs: [song("1")], more: true, total: 100 })).toBe("100 canciones");
    expect(weeklyMeta({ songs: [song("1"), song("2")], next: "2026-12-28" })).toBe("2 canciones · cambia el lunes 28");
    expect(newsMeta({ releases: [1, 2], checkedAt: null }, now)).toBe("2 lanzamientos");
    expect(replayMeta(24, now)).toBe("24 canciones tuyas · cambia el lunes 28");
    expect(copyName("2026-12-21")).toBe("Descubrimiento del 21 de diciembre");
    expect(listIdOf({ type: "made", id: "previous" })).toBe("weekly:previous");
    expect(listIdOf({ type: "made", id: "otra" })).toBeNull();
  });
});
