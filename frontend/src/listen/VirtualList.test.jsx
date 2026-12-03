import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Node, fakeDocument } from "../shared/pointerHarness.testkit.js";

/* Un solo MediaQueryList "(min-width: 960px)" que el test cambia a mano. El
   de viewport.js se lee al importar: la ventana va antes. */
const env = vi.hoisted(() => {
  const listeners = new Set();
  const mq = {
    matches: false,
    addEventListener: (_t, fn) => listeners.add(fn),
    removeEventListener: (_t, fn) => listeners.delete(fn),
  };
  const win = Object.assign(new EventTarget(), {
    matchMedia: () => mq,
    innerHeight: 800,
    scrollY: 0,
  });
  win.scrollTo = ({ top }) => {
    win.scrollY = top;
  };
  globalThis.window = win;
  return {
    win,
    setPc(on) {
      mq.matches = on;
      for (const fn of [...listeners]) fn({ matches: on });
    },
  };
});

import VirtualList, { ROW_H_PC, ROW_H_PHONE } from "./VirtualList.jsx";

/* La lista empieza 100 px por debajo del borde de la pagina. */
const LIST_TOP = 100;

let root;
let box;

beforeEach(async () => {
  vi.stubGlobal("document", fakeDocument());
  /* Al momento y con id 0: rafThrottle no se queda esperando un cuadro. */
  vi.stubGlobal("requestAnimationFrame", (fn) => {
    fn();
    return 0;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("performance", { now: () => 0 });
  env.win.scrollY = 0;
  root = new Node(1, "div");
  /* Cada caja nueva mide su sitio contra el scroll de la ventana. */
  const make = document.createElementNS;
  document.createElementNS = (ns, name) => {
    const el = make(ns, name);
    el.getBoundingClientRect = () => ({ left: 0, top: LIST_TOP - env.win.scrollY, bottom: 0, width: 200 });
    return el;
  };
  await act(() =>
    render(
      <VirtualList count={1000} active getKey={(i) => i} renderRow={(i) => <span>{i}</span>} />,
      root
    )
  );
  box = root.childNodes[0];
});

afterEach(async () => {
  await act(() => render(null, root));
  await act(() => env.setPc(false));
  vi.unstubAllGlobals();
});

const rowTop = (i) => box.childNodes.find((n) => n.attrs["data-index"] === String(i))?.style.transform;
const scrollTo = async (y) => {
  await act(() => {
    env.win.scrollY = y;
    env.win.dispatchEvent(new Event("scroll"));
  });
};
/* Fila que queda arriba del todo: cuanto se ha entrado en la lista / alto. */
const topRow = (h) => (env.win.scrollY - LIST_TOP) / h;

describe("VirtualList · alto de fila por ancho", () => {
  it("mide 72 en el movil y 56 desde 960 px, como --row-h", async () => {
    expect(ROW_H_PHONE).toBe(72);
    expect(ROW_H_PC).toBe(56);
    expect(box.style.height).toBe("72000px");
    expect(rowTop(3)).toBe("translateY(216px)");

    await act(() => env.setPc(true));
    expect(box.style.height).toBe("56000px");
    expect(rowTop(3)).toBe("translateY(168px)");
  });

  it("al cruzar 960 px se queda en la misma fila (sin saltar)", async () => {
    await scrollTo(LIST_TOP + 50 * 72 + 10);
    expect(Math.floor(topRow(72))).toBe(50);

    await act(() => env.setPc(true));
    expect(topRow(56)).toBe(50);

    await scrollTo(LIST_TOP + 200 * 56);
    await act(() => env.setPc(false));
    expect(topRow(72)).toBe(200);
  });

  it("arriba del todo no mueve la pagina", async () => {
    await scrollTo(40);
    await act(() => env.setPc(true));
    expect(env.win.scrollY).toBe(40);
  });
});
