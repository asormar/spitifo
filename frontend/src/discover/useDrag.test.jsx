import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Node, fakeDocument } from "../shared/pointerHarness.testkit.js";
import { useDrag } from "./useDrag.js";

let root;
let el;
let drag;
let win;
const cb = { onStart: vi.fn(), onMove: vi.fn(), onEnd: vi.fn() };

function Probe() {
  drag = useDrag({ axis: "x", ...cb });
  return null;
}

/* Un evento de puntero en `window`, con el elemento que lo origina. */
const send = (type, x, target = el, t = 0) => {
  const e = new Event(type);
  Object.assign(e, { pointerId: 1, pointerType: "touch", clientX: x, clientY: 0, buttons: 1 });
  Object.defineProperty(e, "target", { value: target });
  Object.defineProperty(e, "timeStamp", { value: t });
  win.dispatchEvent(e);
};

beforeEach(async () => {
  Object.values(cb).forEach((fn) => fn.mockClear());
  win = new EventTarget();
  vi.stubGlobal("window", win);
  vi.stubGlobal("document", fakeDocument());
  root = new Node(1, "div");
  el = new Node(1, "div");
  el.releasePointerCapture = vi.fn();
  await act(() => render(<Probe />, root));
  drag.onPointerDown({ pointerId: 1, pointerType: "touch", clientX: 0, clientY: 0, timeStamp: 0, currentTarget: el });
  send("pointermove", 30, el, 10);
});

afterEach(async () => {
  await act(() => render(null, root));
  vi.unstubAllGlobals();
});

describe("useDrag · perder la captura del puntero", () => {
  it("a mitad de un arrastre lo termina como cancelado", () => {
    expect(el.captured).toEqual([1]);
    expect(cb.onStart).toHaveBeenCalledTimes(1);
    send("lostpointercapture", 30, el, 20);
    expect(cb.onEnd).toHaveBeenCalledTimes(1);
    expect(cb.onEnd.mock.calls[0][0]).toMatchObject({ cancelled: true });
    /* Ya no escucha: otro movimiento no lo reabre. */
    send("pointermove", 60, el, 30);
    expect(cb.onMove).toHaveBeenCalledTimes(1);
  });

  it("la perdida que viene de un hijo (la captura implicita del dedo) no lo corta", () => {
    send("lostpointercapture", 30, Object.assign(new Node(1, "span")), 20);
    expect(cb.onEnd).not.toHaveBeenCalled();
    send("pointermove", 60, el, 30);
    expect(cb.onMove).toHaveBeenCalledTimes(2);
  });

  it("soltar bien termina una sola vez: la captura que se libera despues no lo cancela", () => {
    send("pointerup", 60, el, 30);
    expect(cb.onEnd).toHaveBeenCalledTimes(1);
    expect(cb.onEnd.mock.calls[0][0]).toMatchObject({ cancelled: false });
    expect(el.releasePointerCapture).toHaveBeenCalledWith(1);
    send("lostpointercapture", 60, el, 31);
    expect(cb.onEnd).toHaveBeenCalledTimes(1);
  });
});
