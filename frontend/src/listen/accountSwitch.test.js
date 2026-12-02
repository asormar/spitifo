import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createArt } from "./art.js";
import { createHistory } from "./history.js";
import { createPlaylists } from "./playlists.js";
import { createSaved } from "./saved.js";

/* Mientras el backend cambia de cuenta de Drive, una peticion que cogio el
   adapter viejo recibe 503 `account_changed`. Repetida una vez, ya va con la
   nueva: ni una lectura falla ni una escritura se pierde. */

const json = (status, data) => ({ ok: status < 400, status, json: async () => data });
const switched = () => json(503, { code: "account_changed" });

/* Un fetch que contesta `answers` en orden y se queda con la ultima. */
const sequence = (...answers) => {
  const calls = [];
  const fetchFn = vi.fn(async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET", body: init.body ? JSON.parse(init.body) : null });
    return answers[Math.min(calls.length, answers.length) - 1];
  });
  return { fetchFn, calls };
};

/* La espera corta entre intento e intento corre con el reloj de mentira. */
const settle = (promise) => Promise.all([promise, vi.advanceTimersByTimeAsync(5_000)]).then(([v]) => v);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("playlists", () => {
  it("una lista guardada durante el cambio de cuenta no se pierde", async () => {
    const { fetchFn, calls } = sequence(
      json(200, { playlists: [] }),
      switched(),
      json(200, { id: "id-1", name: "Rock", keys: ["a.mp3"], updated_at: 2 }),
    );
    const store = createPlaylists({ fetchFn, uuid: () => "id-1" });
    const errors = [];
    store.onError((m) => errors.push(m));
    await settle(store.load());
    store.create("Rock", ["a.mp3"]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls.map((c) => c.method)).toEqual(["GET", "PUT", "PUT"]);
    expect(calls[2].body).toEqual(calls[1].body);
    expect(errors).toEqual([]);
    expect(store.getState().list.map((p) => p.name)).toEqual(["Rock"]);
  });

  it("un borrado durante el cambio de cuenta tambien llega", async () => {
    const { fetchFn, calls } = sequence(
      json(200, { playlists: [{ id: "a", name: "A", keys: [], updated_at: 1 }] }),
      switched(),
      json(200, { ok: true }),
    );
    const store = createPlaylists({ fetchFn });
    const errors = [];
    store.onError((m) => errors.push(m));
    await settle(store.load());
    store.remove("a");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls.map((c) => c.method)).toEqual(["GET", "DELETE", "DELETE"]);
    expect(errors).toEqual([]);
    expect(store.getState().list).toEqual([]);
  });

  it("la lectura que recibe el 503 una vez acaba bien", async () => {
    const { fetchFn } = sequence(switched(), json(200, { playlists: [{ id: "a", name: "A", keys: [], updated_at: 1 }] }));
    const store = createPlaylists({ fetchFn });
    await settle(store.load());
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(store.getState()).toMatchObject({ ready: true, error: false });
  });

  it("si la repeticion tambien falla, se ve el error de siempre", async () => {
    const { fetchFn } = sequence(json(200, { playlists: [] }), switched(), switched());
    const store = createPlaylists({ fetchFn, uuid: () => "id-1" });
    const errors = [];
    store.onError((m) => errors.push(m));
    await settle(store.load());
    store.create("Rock");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(errors).toEqual(["No se pudo guardar «Rock». Se deshizo el cambio."]);
  });
});

describe("guardadas", () => {
  const song = { id: "yt:abc", title: "Tema" };

  it("una guardada durante el cambio de cuenta no se pierde", async () => {
    const { fetchFn, calls } = sequence(switched(), json(200, { songs: [song] }));
    const store = createSaved({ fetchFn });
    expect(await settle(store.save(song))).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(["PUT", "PUT"]);
    expect(store.getState().byId.has("yt:abc")).toBe(true);
  });

  it("quitar una guardada tambien aguanta el cambio", async () => {
    const { fetchFn, calls } = sequence(switched(), json(200, {}));
    const store = createSaved({ fetchFn });
    expect(await settle(store.remove(["yt:abc"]))).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("la lectura que recibe el 503 una vez acaba bien", async () => {
    const { fetchFn } = sequence(switched(), json(200, { songs: [song] }));
    const store = createSaved({ fetchFn });
    await settle(store.load());
    expect(store.getState()).toMatchObject({ ready: true, error: false });
    expect(store.getState().byId.has("yt:abc")).toBe(true);
  });
});

describe("fotos", () => {
  it("la lectura que recibe el 503 una vez acaba bien", async () => {
    const { fetchFn } = sequence(switched(), json(200, { art: { "album:x": { key: "k" } } }));
    const store = createArt({ fetchFn });
    await settle(store.load());
    expect(store.getState()).toMatchObject({ ready: true, error: false });
    expect(store.getState().byTarget.has("album:x")).toBe(true);
  });
});

describe("historial", () => {
  it("la lectura que recibe el 503 una vez acaba bien", async () => {
    const { fetchFn } = sequence(switched(), json(200, { tracks: {}, recent: [] }));
    const store = createHistory({ fetchFn, cache: null });
    await settle(store.load());
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(store.getState()).toMatchObject({ ready: true, error: false });
  });
});
