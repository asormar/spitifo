import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareVisibleStream, watchVisible } from "./rows.jsx";

const json = (data) => ({ ok: true, json: async () => data });
const tick = () => new Promise((done) => setTimeout(done));
const flush = async () => { for (let i = 0; i < 200; i += 1) await Promise.resolve(); };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("prepareVisibleStream en conexion cara", () => {
  it("con datos moviles o Save-Data no prepara nada; en wifi si", async () => {
    const fetchMock = vi.fn(async () => json({}));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("navigator", { connection: { type: "cellular" } });
    prepareVisibleStream("https://z-vmet/1");
    expect(fetchMock).not.toHaveBeenCalled();
    vi.stubGlobal("navigator", { connection: { type: "wifi", saveData: true } });
    prepareVisibleStream("https://z-vmet/2");
    expect(fetchMock).not.toHaveBeenCalled();
    vi.stubGlobal("navigator", { connection: { type: "wifi" } });
    prepareVisibleStream("https://z-vmet/3");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ url: "https://z-vmet/3" });
    await tick();
  });
});

describe("la puerta de prepares de las filas", () => {
  it("a lo sumo 2 en vuelo: lo que no pasa no se marca y se puede reintentar", async () => {
    const resolvers = [];
    const fetchMock = vi.fn(() => new Promise((r) => resolvers.push(() => r(json({})))));
    vi.stubGlobal("fetch", fetchMock);
    for (let i = 0; i < 5; i += 1) prepareVisibleStream(`https://z-gate/${i}`);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    while (resolvers.length) resolvers.shift()();
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    prepareVisibleStream("https://z-gate/2");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    while (resolvers.length) resolvers.shift()();
    await tick();
  });

  it("watchVisible prepara la fila al entrar en pantalla y la desobserva", async () => {
    const ios = [];
    const observed = new Set();
    const unobserved = [];
    class FakeIO {
      constructor(cb) { this.cb = cb; ios.push(this); }
      observe(el) { observed.add(el); }
      unobserve(el) { unobserved.push(el); observed.delete(el); }
    }
    vi.stubGlobal("IntersectionObserver", FakeIO);
    vi.stubGlobal("requestAnimationFrame", (cb) => { cb(); return 1; });
    const fetchMock = vi.fn(async () => json({}));
    vi.stubGlobal("fetch", fetchMock);
    const el = { dataset: { streamUrl: "https://z-vis/1" } };
    watchVisible(el);
    expect(observed.has(el)).toBe(true);
    ios[0].cb([{ target: el, isIntersecting: false }]);
    expect(fetchMock).not.toHaveBeenCalled();
    ios[0].cb([{ target: el, isIntersecting: true }]);
    expect(unobserved).toEqual([el]);
    expect(fetchMock.mock.calls.map(([, o]) => JSON.parse(o.body).url)).toEqual(["https://z-vis/1"]);
    await tick();
  });

  it("a lo sumo 60 arranques por minuto; pasado el minuto vuelve a dejar pasar", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => json({}));
    vi.stubGlobal("fetch", fetchMock);
    /* Fuera de la ventana de los tests anteriores. */
    vi.advanceTimersByTime(4_500_000);
    for (let i = 0; i < 60; i += 1) {
      prepareVisibleStream(`https://z-vmin/${i}`);
      await flush();
    }
    expect(fetchMock).toHaveBeenCalledTimes(60);
    prepareVisibleStream("https://z-vmin/60");
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(60);
    vi.advanceTimersByTime(61_000);
    prepareVisibleStream("https://z-vmin/60");
    expect(fetchMock).toHaveBeenCalledTimes(61);
  });
});
