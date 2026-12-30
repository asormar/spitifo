import { afterEach, describe, expect, it, vi } from "vitest";
import { autoSaver, quality } from "../settings/playbackSettings.js";
import { DOWNLOAD_MEDIA_KEY } from "../settings/downloadPrefs.js";
import { fetchFormats, formatsCache, prepareTopStreams, warmDownload } from "./api.js";

const json = (data) => ({ ok: true, json: async () => data });

afterEach(() => {
  vi.useRealTimers();
  formatsCache.clear();
  vi.unstubAllGlobals();
});

describe("fetchFormats", () => {
  it("una segunda llamada con la misma URL no vuelve a pedir", async () => {
    const fetchMock = vi.fn(async () => json({ duration_s: 1, resolutions: [] }));
    vi.stubGlobal("fetch", fetchMock);
    await fetchFormats("https://x/1");
    await fetchFormats("https://x/1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("se acota a 100 entradas: la mas vieja se desaloja y se vuelve a pedir", async () => {
    const fetchMock = vi.fn(async () => json({ duration_s: 1, resolutions: [] }));
    vi.stubGlobal("fetch", fetchMock);
    for (let i = 0; i < 101; i += 1) await fetchFormats(`https://x/${i}`);
    expect(formatsCache.size).toBe(100);

    const before = fetchMock.mock.calls.length;
    await fetchFormats("https://x/0");
    expect(fetchMock.mock.calls.length).toBe(before + 1);
  });
});

describe("warmDownload", () => {
  it("avisa una sola vez por URL dentro del tope", () => {
    const fetchMock = vi.fn(async () => json({}));
    vi.stubGlobal("fetch", fetchMock);
    warmDownload("https://y/1");
    warmDownload("https://y/1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("dice que quiere video si es lo elegido, y avisa de nuevo al cambiarlo", () => {
    const fetchMock = vi.fn(async () => json({}));
    vi.stubGlobal("fetch", fetchMock);
    const url = "https://y-video/1";
    const store = {};
    vi.stubGlobal("localStorage", store);
    warmDownload(url);
    store[DOWNLOAD_MEDIA_KEY] = "both";
    warmDownload(url);
    warmDownload(url);
    expect(fetchMock.mock.calls.map(([, o]) => JSON.parse(o.body))).toEqual([{ url }, { url, media: "both" }]);
  });

  it("con el almacen bloqueado avisa igual, como audio", () => {
    const fetchMock = vi.fn(async () => json({}));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("localStorage", new Proxy({}, { get: () => { throw new Error("SecurityError"); } }));
    warmDownload("https://y-blocked/1");
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ url: "https://y-blocked/1" });
  });

  /* El backend guarda la extraccion 15 min (WARM_TTL_S). */
  it("vuelve a avisar a los 15 min", () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => json({}));
    vi.stubGlobal("fetch", fetchMock);
    warmDownload("https://y-ttl/1");
    vi.advanceTimersByTime(15 * 60_000 - 1);
    warmDownload("https://y-ttl/1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    warmDownload("https://y-ttl/1");
    warmDownload("https://y-ttl/1");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("un aviso que falla se repite una sola vez", async () => {
    const fetchMock = vi.fn(async () => ({ ok: false }));
    vi.stubGlobal("fetch", fetchMock);
    for (let i = 0; i < 4; i += 1) {
      warmDownload("https://y-fail/1");
      await new Promise((done) => setTimeout(done));
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("se acota: tras 201 URLs distintas, la primera vuelve a avisar", () => {
    const fetchMock = vi.fn(async () => json({}));
    vi.stubGlobal("fetch", fetchMock);
    /* Prefijo propio: "y/1" ya lo marco el test de arriba (el Set no se
       limpia entre tests, es el mismo modulo), asi que no puede ser la mas
       vieja de ESTE lote. */
    for (let i = 0; i < 201; i += 1) warmDownload(`https://y-cap/${i}`);
    const before = fetchMock.mock.calls.length;
    warmDownload("https://y-cap/0");
    expect(fetchMock.mock.calls.length).toBe(before + 1);
  });
});

describe("prepareTopStreams", () => {
  const streamable = (url) => ({ extra: { webpage_url: url } });

  it("solo prepara los 2 primeros streameables y una sola vez cada uno", () => {
    const fetchMock = vi.fn(async () => json({}));
    vi.stubGlobal("fetch", fetchMock);
    const results = [streamable("https://z/1"), streamable("https://z/2"), streamable("https://z/3")];
    prepareTopStreams(results);
    prepareTopStreams(results);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("vuelve a preparar pasada una hora", () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => json({}));
    vi.stubGlobal("fetch", fetchMock);
    const results = [streamable("https://z-ttl/1")];
    prepareTopStreams(results);
    vi.advanceTimersByTime(60 * 60_000 - 1);
    prepareTopStreams(results);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    prepareTopStreams(results);
    prepareTopStreams(results);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("un prepare que falla se repite una sola vez", async () => {
    const fetchMock = vi.fn(() => Promise.reject(new Error("sin red")));
    vi.stubGlobal("fetch", fetchMock);
    for (let i = 0; i < 4; i += 1) {
      prepareTopStreams([streamable("https://z-fail/1")]);
      await new Promise((done) => setTimeout(done));
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("manda la calidad elegida y vuelve a preparar si cambia", () => {
    const fetchMock = vi.fn(async () => json({}));
    vi.stubGlobal("fetch", fetchMock);
    const results = [streamable("https://z-q/1")];
    autoSaver.set(false);
    try {
      for (const level of ["auto", "saver", "saver", "high"]) {
        quality.set(level);
        prepareTopStreams(results);
      }
    } finally {
      quality.set("auto");
      autoSaver.set(true);
    }
    expect(fetchMock.mock.calls.map(([, o]) => JSON.parse(o.body))).toEqual([
      { url: "https://z-q/1" },
      { url: "https://z-q/1", quality: "saver" },
      { url: "https://z-q/1", quality: "high" },
    ]);
  });

  it("se acota: tras 201 URLs distintas, la primera vuelve a prepararse", () => {
    const fetchMock = vi.fn(async () => json({}));
    vi.stubGlobal("fetch", fetchMock);
    /* Prefijo propio por la misma razon que en warmDownload: "z/1" y "z/2" ya
       quedaron marcados por el test de arriba. */
    for (let i = 0; i < 201; i += 1) prepareTopStreams([streamable(`https://z-cap/${i}`)]);
    const before = fetchMock.mock.calls.length;
    prepareTopStreams([streamable("https://z-cap/0")]);
    expect(fetchMock.mock.calls.length).toBe(before + 1);
  });
});
