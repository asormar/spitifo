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
