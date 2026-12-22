import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { decodeMap } from "./map.js";
import { createMapCanvas } from "./mapCanvas.js";

const cap = (s) => s[0].toUpperCase() + s.slice(1);

/* Un lienzo de mentira: eventos de verdad, sin dibujo (no hay tamano, asi que
   draw() no corre) y sin datos. */
function fakeCanvas() {
  const canvas = new EventTarget();
  canvas.style = {};
  canvas.getContext = () => ({});
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0 });
  canvas.setPointerCapture = vi.fn();
  return canvas;
}

const touch = (canvas, type, x, y, t, id = 1) => {
  const e = new Event(type);
  Object.assign(e, { pointerId: id, pointerType: "touch", clientX: x, clientY: y });
  Object.defineProperty(e, "timeStamp", { value: t });
  canvas.dispatchEvent(e);
};

describe("createMapCanvas · perder la captura del puntero", () => {
  const empty = { count: 0, w: [], names: [] };
  afterEach(() => vi.unstubAllGlobals());

  function setup() {
    vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "", colorScheme: "light" }));
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const canvas = fakeCanvas();
    const map = createMapCanvas({ canvas, host: {}, data: empty, onPick: vi.fn() });
    return { canvas, map };
  }

  it("a mitad de un arrastre lo cancela: se suelta el cursor de agarre", () => {
    const { canvas } = setup();
    touch(canvas, "pointerdown", 50, 50, 0);
    touch(canvas, "pointermove", 90, 50, 50);
    expect(canvas.style.cursor).toBe("grabbing");
    touch(canvas, "lostpointercapture", 90, 50, 80);
    expect(canvas.style.cursor).toBe("");
  });

  it("tras soltar bien, la captura que llega despues no rompe nada", () => {
    const { canvas } = setup();
    touch(canvas, "pointerdown", 50, 50, 0);
    touch(canvas, "pointermove", 90, 50, 50);
    touch(canvas, "pointerup", 90, 50, 80);
    expect(canvas.style.cursor).toBe("");
    expect(() => touch(canvas, "lostpointercapture", 90, 50, 81)).not.toThrow();
  });
});

/* El mapa de verdad, dibujado sobre un contexto que apunta cada nombre y donde
   sale: se toca el centro de cada uno y tiene que abrir ese genero. */
describe("tocar el nombre de un genero", () => {
  const real = decodeMap(JSON.parse(readFileSync(new URL("../../public/genre-map.json", import.meta.url), "utf8")));
  const SIZE = { w: 412, h: 779 };
  let frames, names;

  beforeEach(() => {
    vi.useFakeTimers();
    frames = [];
    names = [];
    vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "", colorScheme: "light" }));
    vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
    vi.stubGlobal("requestAnimationFrame", (fn) => frames.push(fn));
    vi.stubGlobal("cancelAnimationFrame", () => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const run = () => {
    while (frames.length) frames.splice(0).forEach((fn) => fn(0));
  };

  function setup() {
    const canvas = fakeCanvas();
    const width = (text) => text.length * 7;
    const ctx = new Proxy({}, {
      get: (o, k) => {
        if (k === "measureText") return (text) => ({ width: width(text) });
        if (k === "fillRect") return () => { names = []; };
        if (k === "fillText") return (text, x, y) =>
          names.push({ text, x: o.textAlign === "right" ? x - width(text) / 2 : x + width(text) / 2, y });
        return k in o ? o[k] : () => {};
      },
    });
    canvas.getContext = () => ctx;
    const onPick = vi.fn();
    const map = createMapCanvas({ canvas, host: {}, data: real, onPick });
    map.resize(SIZE.w, SIZE.h, 1);
    run();
    vi.advanceTimersByTime(1);
    run();
    return { canvas, map, onPick };
  }

  it.each([0, 2, 4, 6])("con %i acercamientos abre el que se lee, no el punto de debajo", (steps) => {
    const { canvas, map, onPick } = setup();
    for (let n = 0; n < steps; n++) map.zoomBy(1.6);
    run();
    expect(names.length).toBeGreaterThan(10);
    const wrong = names.filter(({ text, x, y }, n) => {
      const t = n * 1000;
      touch(canvas, "pointerdown", x, y, t);
      touch(canvas, "pointerup", x, y, t + 50);
      return cap(real.names[onPick.mock.lastCall[0]]) !== text;
    });
    expect(wrong).toEqual([]);
  });

  it("con el raton, resaltarlo no lo quita de debajo antes de pulsar", () => {
    const { canvas, onPick } = setup();
    for (const { text, x, y } of [...names]) {
      for (const type of ["pointermove", "pointerdown", "pointerup"]) {
        const e = new Event(type);
        Object.assign(e, { pointerId: 1, pointerType: "mouse", button: 0, clientX: x, clientY: y });
        Object.defineProperty(e, "timeStamp", { value: onPick.mock.calls.length * 1000 });
        canvas.dispatchEvent(e);
        run();
      }
      expect(cap(real.names[onPick.mock.lastCall[0]])).toBe(text);
      canvas.dispatchEvent(new Event("pointerleave"));
      run();
    }
  });
});
