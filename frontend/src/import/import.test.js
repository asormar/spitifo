import { describe, expect, it, vi } from "vitest";
import { createImports, progressOf } from "./importStore.js";
import { unfollowArtist } from "./unfollow.js";
import { countsText, errorText, nf, ofDate } from "./services.js";
import { PROMO_MAX_SONGS, showPromo } from "./importPrefs.js";
import { importMissing, resultOf, savedTrack, tracksFor } from "../player/savedTrack.js";
import { isMissing, playableEntries, rowState } from "../listen/offline.js";
import { nextImports } from "../player/streamPrefetch.js";
import { songIdOf } from "../shared/songId.js";

const imported = (imp, extra = {}) => ({
  id: "imp:0123456789abcdef0123",
  title: "Mar, sal y ceniza",
  artist: "Rosalía",
  album: "Disco",
  duration: 200,
  artwork_url: null,
  source: "import",
  source_id: "0123456789abcdef0123",
  file_key: null,
  imp: { batch: "b1", svc: "spotify", meta: "ok", src: "pending", ...imp },
  ...extra,
});

/* Temporizadores a mano: el reloj lo mueve el test. */
function fakeTimers() {
  let n = 0;
  const due = new Map();
  return {
    setTimeout: (fn) => (due.set(++n, fn), n),
    clearTimeout: (id) => due.delete(id),
    run: () => {
      const all = [...due.values()];
      due.clear();
      all.forEach((fn) => fn());
    },
  };
}

describe("canciones importadas en el motor", () => {
  it("una pendiente suena por /api/import/stream y conserva su id", () => {
    const t = savedTrack(imported({}));
    expect(t.sid).toBe("imp:0123456789abcdef0123");
    expect(t.src).toMatch(/\/import\/stream\/0123456789abcdef0123/);
    expect(t.result.source).toBe("import");
    /* Sin fuente no hay id de YouTube: el corazón usa el sid. */
    expect(songIdOf(t.result)).toBeNull();
  });

  it("con fuente suena como una de YouTube pero sigue siendo la misma canción", () => {
    const t = savedTrack(imported({ src: "ok", stream: "yt:dQw4w9WgXcQ" }));
    expect(t.sid).toBe("imp:0123456789abcdef0123");
    expect(t.src).toContain(encodeURIComponent("https://www.youtube.com/watch?v=dQw4w9WgXcQ"));
    expect(resultOf(t.song).extra.webpage_url).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  });

  it("una sin encontrar no entra en la cola", () => {
    const miss = imported({ src: "none" });
    expect(importMissing(miss)).toBe(true);
    expect(savedTrack(miss)).toBeNull();
    const entries = [{ key: miss.id, sid: miss.id, song: miss, kind: "stream" }];
    expect(tracksFor(entries, new Map(), new Map())).toEqual([]);
  });

  it("la fila sin encontrar se bloquea con su aviso y sale de la cola", () => {
    const miss = { key: "k", title: "Tema", song: imported({ src: "none" }), downloaded: false };
    const ok = { key: "j", title: "Otra", song: imported({}), downloaded: false };
    expect(isMissing(miss)).toBe(true);
    expect(rowState(miss, true)).toMatchObject({ blocked: true, missing: true });
    expect(rowState(miss, true).notice).toContain("Búscala a mano");
    expect(playableEntries([miss, ok], true)).toEqual([ok]);
  });

  it("la cola pide primero las importadas pendientes que vienen", () => {
    const pending = savedTrack(imported({}));
    const done = savedTrack(imported({ src: "ok", stream: "yt:dQw4w9WgXcQ" }, { id: "imp:ffffffffffffffffffff" }));
    const state = { queue: [{ key: "a" }, pending, done], index: 0 };
    expect(nextImports(state)).toEqual([pending.sid]);
  });
});

describe("almacén de importaciones", () => {
  it("junta los pedidos de un instante en uno, sin perder ninguno", () => {
    const timers = fakeTimers();
    const fetchFn = vi.fn(() => Promise.resolve({ ok: true }));
    const st = createImports({ fetchFn, timers, store: {} });
    st.prioritize(["imp:a", "yt:x"]);
    st.prioritize(["imp:b", "imp:a"], true);
    timers.run();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchFn.mock.calls[0][1].body);
    expect(body).toEqual({ ids: ["imp:a", "imp:b"], sources: true });
  });

  it("aplica a la biblioteca lo que cambió y sigue preguntando mientras corre", async () => {
    const timers = fakeTimers();
    const store = { restore: vi.fn(), hide: vi.fn(), load: vi.fn() };
    const reply = { batches: [{ id: "b1", progress: { done: 1, total: 3 } }], running: true, rev: 4,
      songs: [{ id: "imp:a" }], removed: ["imp:z"] };
    const fetchFn = vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve(reply) }));
    const st = createImports({ fetchFn, timers, store });
    await st.refresh();
    expect(fetchFn.mock.calls[0][0]).toMatch(/status\?since=-1$/);
    expect(store.restore).toHaveBeenCalledWith([{ id: "imp:a" }]);
    expect(store.hide).toHaveBeenCalledWith(["imp:z"]);
    expect(st.getState()).toMatchObject({ ready: true, running: true, rev: 4 });
    timers.run();
    await Promise.resolve();
    expect(fetchFn.mock.calls[1][0]).toMatch(/since=4$/);
  });

  describe("artistas que se siguen", () => {
    const setup = (artists = ["Kiko", "Marta Quiroga"]) => {
      const net = { batches: [{ id: "b1", counts: { artists: 2 } }], fail: false, posts: [], asked: 0 };
      const fetchFn = vi.fn(async (url, opts) => {
        if (net.fail && !url.includes("/status")) return { ok: false };
        if (url.endsWith("/import/artists")) {
          net.asked += 1;
          return { ok: true, json: async () => ({ artists: artists.map((name) => ({ name })) }) };
        }
        if (opts) net.posts.push([url, JSON.parse(opts.body)]);
        return { ok: true, json: async () => ({ batches: net.batches, running: false, rev: 1 }) };
      });
      return { net, st: createImports({ fetchFn, timers: fakeTimers(), store: {} }) };
    };

    it("se piden una vez por importación y se van al borrarla", async () => {
      const { net, st } = setup();
      await st.refresh();
      await st.refresh();
      expect(net.asked).toBe(1);
      expect(st.getState().artists).toEqual(["Kiko", "Marta Quiroga"]);
      net.batches = [];
      await st.refresh();
      expect(st.getState().artists).toEqual([]);
      expect(net.asked).toBe(1);
    });

    it("si fallan, se vuelven a pedir en la siguiente pregunta", async () => {
      const { net, st } = setup();
      net.fail = true;
      await st.refresh();
      expect(st.getState()).toMatchObject({ ready: true, artists: [] });
      net.fail = false;
      await st.refresh();
      expect(st.getState().artists).toHaveLength(2);
    });

    it("dejar de seguir se deshace, o se escribe al irse el aviso", async () => {
      const { net, st } = setup();
      await st.refresh();
      const show = vi.fn();
      unfollowArtist("Kiko", show, st);
      expect(st.getState().artists).toEqual(["Marta Quiroga"]);
      const [text, action] = show.mock.calls[0];
      expect(text).toBe("Ya no sigues a Kiko");
      action.run();
      expect(st.getState().artists).toEqual(["Kiko", "Marta Quiroga"]);
      expect(net.posts).toEqual([]);

      unfollowArtist("Kiko", show, st);
      await show.mock.calls[1][1].commit();
      expect(net.posts).toEqual([[expect.stringMatching(/\/import\/unfollow$/), { name: "Kiko" }]]);
      expect(st.getState().artists).toEqual(["Marta Quiroga"]);
      expect(show).toHaveBeenCalledTimes(2);
    });

    it("si no se pudo escribir, vuelve y se dice", async () => {
      const { net, st } = setup();
      await st.refresh();
      const show = vi.fn();
      unfollowArtist("Kiko", show, st);
      net.fail = true;
      await show.mock.calls[0][1].commit();
      expect(st.getState().artists).toHaveLength(2);
      expect(show.mock.calls[1][0]).toContain("No se pudo dejar de seguir a Kiko");
    });
  });

  it("suma el avance de todas las importaciones", () => {
    expect(progressOf([{ progress: { done: 2, total: 5 } }, { progress: { done: 3, total: 3 } }]))
      .toEqual({ done: 5, total: 8, albums: 0, active: true });
    expect(progressOf([{ progress: { done: 3, total: 3 } }]).active).toBe(false);
  });
});

describe("textos", () => {
  it("separa los miles con un espacio fino", () => {
    expect(nf(1518)).toBe("1\u00a0518");
    expect(nf(20000)).toBe("20\u00a0000");
  });

  it("dice de dónde viene un archivo de otro servicio", () => {
    const e = errorText("otro", "spotify", "youtube");
    expect(e.title).toBe("Este archivo es de YouTube Music");
    expect(e.retryAs).toBe("youtube");
  });

  it("fecha del borrado", () => {
    const now = Date.UTC(2026, 11, 22, 12);
    expect(ofDate(now / 1000, now)).toBe("de hoy");
  });

  it("cuenta lo que se trae", () => {
    expect(typeof countsText({ songs: 3, playlists: 1 })).toBe("string");
  });
});

describe("tarjeta «¿Vienes de otra app?»", () => {
  it("solo con poca música, sin importaciones y sin «Ahora no»", () => {
    expect(showPromo({ songs: 0, batches: [], hidden: false })).toBe(true);
    expect(showPromo({ songs: PROMO_MAX_SONGS, batches: [], hidden: false })).toBe(false);
    expect(showPromo({ songs: 3, batches: [{ id: "b" }], hidden: false })).toBe(false);
    expect(showPromo({ songs: 3, batches: [], hidden: true })).toBe(false);
  });
});


describe("el almacén sigue atento a lo que llega después", () => {
  const reply = (extra = {}) => ({ batches: [], running: false, sources: false, rev: 5, epoch: "e1", ...extra });
  const mk = (replies, store = { restore: vi.fn(), hide: vi.fn(), load: vi.fn() }) => {
    const timers = fakeTimers();
    const fetchFn = vi.fn((url) => {
      const next = typeof replies === "function" ? replies(url) : replies.shift();
      return Promise.resolve({ ok: true, json: () => Promise.resolve(next) });
    });
    return { timers, fetchFn, store, st: createImports({ fetchFn, timers, store }) };
  };

  it("con solo fuentes por buscar sigue preguntando, más despacio", async () => {
    const waits = [];
    const timers = { setTimeout: (fn, ms) => (waits.push(ms), 1), clearTimeout: () => {} };
    const fetchFn = vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve(reply({ sources: true })) }));
    const st = createImports({ fetchFn, timers, store: {} });
    await st.refresh();
    expect(st.getState()).toMatchObject({ running: false, sources: true });
    expect(waits.at(-1)).toBeGreaterThan(1500);
  });

  it("con nada en marcha no pregunta más", async () => {
    const { st, timers } = mk([reply()]);
    await st.refresh();
    timers.run();
    expect(st.getState().sources).toBe(false);
  });

  it("completando datos pregunta cada 1,5 s aunque haya fuentes", async () => {
    const waits = [];
    const timers = { setTimeout: (fn, ms) => (waits.push(ms), 1), clearTimeout: () => {} };
    const fetchFn = vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve(reply({ running: true, sources: true })) }));
    await createImports({ fetchFn, timers, store: {} }).refresh();
    expect(waits.at(-1)).toBe(1500);
  });

  it("manda el arranque del backend y recarga todo si cambia (se reinició)", async () => {
    const { st, fetchFn, store, timers } = mk([reply(), reply({ epoch: "e2", reload: true, rev: 0 }), reply({ epoch: "e2", rev: 0 })]);
    await st.refresh();
    expect(st.getState().epoch).toBe("e1");
    await st.refresh();
    expect(fetchFn.mock.calls[1][0]).toMatch(/since=5&epoch=e1$/);
    expect(store.load).toHaveBeenCalledWith(true);
    expect(st.getState()).toMatchObject({ epoch: "e2", rev: 0 });
    /* Tras recargar se pregunta una vez más, por si ya hay trabajo. */
    timers.run();
    await Promise.resolve();
    await Promise.resolve();
    expect(fetchFn.mock.calls[2][0]).toMatch(/since=0&epoch=e2$/);
  });

  it("pedir fuentes con prioridad hace que se entere del resultado", async () => {
    const { st, fetchFn, timers } = mk(() => reply({ sources: true }));
    st.prioritize(["imp:a"], true);
    timers.run();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchFn.mock.calls.map((c) => c[0]).some((u) => u.includes("/import/status"))).toBe(true);
    st.prioritize(["imp:b"], false);
    timers.run();
    const before = fetchFn.mock.calls.length;
    await new Promise((r) => setTimeout(r, 0));
    expect(fetchFn.mock.calls.length).toBe(before + 1);   // solo el prioritize
  });
});

describe("por qué no suena una importada", () => {
  const http = (status, body) => vi.fn((url) =>
    Promise.resolve(url.includes("/import/status")
      ? { ok: true, json: () => Promise.resolve({ batches: [], rev: 1 }) }
      : { status, json: () => Promise.resolve(body) }));

  it("404 es «no encontrada» y refresca para que la fila pase a gris", async () => {
    const fetchFn = http(404, { code: "not_found" });
    const st = createImports({ fetchFn, timers: fakeTimers(), store: {} });
    expect(await st.whyFailed("/api/import/stream/abc")).toBe("not_found");
    expect(fetchFn.mock.calls[0][1]).toEqual({ redirect: "manual" });
    expect(fetchFn.mock.calls.some((c) => c[0].includes("/import/status"))).toBe(true);
  });

  it("503 busy es «no se pudo buscar ahora» y 503 offline es sin red", async () => {
    const mkSt = (f) => createImports({ fetchFn: f, timers: fakeTimers(), store: {} });
    expect(await mkSt(http(503, { code: "busy" })).whyFailed("/x")).toBe("busy");
    expect(await mkSt(http(503, { code: "offline" })).whyFailed("/x")).toBe("offline");
  });

  it("una redirección (ya tiene fuente) o un fallo de red", async () => {
    const mkSt = (f) => createImports({ fetchFn: f, timers: fakeTimers(), store: {} });
    expect(await mkSt(http(0, {})).whyFailed("/x")).toBe("ok");
    expect(await mkSt(vi.fn(() => Promise.reject(new Error("net")))).whyFailed("/x")).toBe("offline");
  });
});
