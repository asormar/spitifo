import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* X60: en Windows con adaptadores virtuales navigator.onLine sigue en true sin
   internet. Tras un fallo se pregunta al backend (/api/net) y su respuesta
   manda sobre navigator.onLine hasta que vuelva a decir online. */

let net; /* respuestas pendientes de /api/net, en orden */
let calls;
let win;

const answer = async (online) => {
  net.shift()(online);
  await vi.advanceTimersByTimeAsync(0);
};
const load = async () => {
  vi.resetModules();
  return import("./online.js");
};
const nets = () => calls.filter((u) => u === "/api/net").length;

beforeEach(() => {
  vi.useFakeTimers();
  net = [];
  calls = [];
  win = new EventTarget();
  vi.stubGlobal("window", win);
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("fetch", (url) => {
    calls.push(url);
    return new Promise((resolve) => net.push((online) =>
      resolve({ ok: true, json: () => Promise.resolve({ online }) })));
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("chequeo activo tras un fallo (X60)", () => {
  it("sin fallos no se pregunta nada", async () => {
    const { isOnline } = await load();
    expect(isOnline()).toBe(true);
    await vi.advanceTimersByTimeAsync(60000);
    expect(nets()).toBe(0);
  });

  it("con navigator.onLine en false no se pregunta: ya se sabe", async () => {
    navigator.onLine = false;
    const { isOnline, netFail } = await load();
    netFail();
    expect(nets()).toBe(0);
    expect(isOnline()).toBe(false);
  });

  it("si el backend dice offline, isOnline pasa a false y se avisa", async () => {
    const { isOnline, netFail, subscribe } = await load();
    const seen = vi.fn();
    const off = subscribe(seen);
    netFail();
    expect(nets()).toBe(1);
    expect(isOnline()).toBe(true);
    await answer(false);
    expect(isOnline()).toBe(false);
    expect(seen).toHaveBeenCalled();
    off();
  });

  it("vuelve a true cuando el backend dice online, y se avisa", async () => {
    const { isOnline, netFail, subscribe } = await load();
    const seen = vi.fn();
    subscribe(seen);
    netFail();
    await answer(false);
    seen.mockClear();
    /* Cada 15 s mientras siga sin red. */
    await vi.advanceTimersByTimeAsync(15000);
    expect(nets()).toBe(2);
    await answer(false);
    expect(isOnline()).toBe(false);
    await vi.advanceTimersByTimeAsync(15000);
    await answer(true);
    expect(isOnline()).toBe(true);
    expect(seen).toHaveBeenCalled();
    /* Con la red de vuelta se deja de preguntar. */
    await vi.advanceTimersByTimeAsync(60000);
    expect(nets()).toBe(3);
  });

  it("al volver a primer plano o con el evento online se pregunta otra vez", async () => {
    const { isOnline, netFail } = await load();
    netFail();
    await answer(false);
    win.dispatchEvent(new Event("visibilitychange"));
    expect(nets()).toBe(2);
    await answer(false);
    win.dispatchEvent(new Event("online"));
    expect(nets()).toBe(3);
    await answer(true);
    expect(isOnline()).toBe(true);
    /* Ya con red, volver a primer plano no pregunta nada. */
    win.dispatchEvent(new Event("visibilitychange"));
    win.dispatchEvent(new Event("online"));
    expect(nets()).toBe(3);
  });

  it("un solo chequeo en vuelo a la vez", async () => {
    const { netFail } = await load();
    netFail();
    netFail();
    netFail();
    expect(nets()).toBe(1);
    await answer(true);
    netFail();
    expect(nets()).toBe(2);
  });

  it("si el propio backend no contesta, no se da la red por perdida", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
    const { isOnline, netFail } = await load();
    await netFail();
    expect(isOnline()).toBe(true);
  });
});
