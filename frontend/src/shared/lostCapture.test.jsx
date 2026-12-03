import { readdirSync, readFileSync } from "node:fs";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Node, byClass, fakeDocument, fireOn } from "./pointerHarness.testkit.js";

/* El MediaQueryList se lee al importar viewport.js: la ventana va antes. */
vi.hoisted(() => {
  const mq = { matches: false, addEventListener() {}, removeEventListener() {} };
  globalThis.window = Object.assign(new EventTarget(), { matchMedia: () => mq, innerHeight: 800, scrollY: 0 });
});
vi.mock("./haptics.js", () => ({ HAPTIC: {}, haptic() {} }));

import * as gestures from "./gestures.js";
import Sheet from "./Sheet.jsx";
import PanelDivider from "../app/PanelDivider.jsx";
import { panelSetting } from "../app/desktop.js";
import { useDragSort } from "../listen/useDragSort.js";
import { ROW_H_PHONE as ROW_H } from "../listen/VirtualList.jsx";

let doc;
let root;

beforeEach(() => {
  doc = fakeDocument();
  vi.stubGlobal("document", doc);
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  root = new Node(1, "div");
  doc.body.appendChild(root);
});

afterEach(async () => {
  await act(() => render(null, root));
  vi.unstubAllGlobals();
});

const fire = (node, name, props) => act(() => fireOn(node, name, props));

/* Un hijo del elemento que captura (un boton, un icono): `closest` no halla
   nada, como en el navegador cuando el dedo cae sobre un hijo cualquiera. */
const child = () => Object.assign(new Node(1, "span"), { closest: () => null });

describe("lostCapture", () => {
  it("cierra solo si la perdida es del propio elemento", () => {
    const end = vi.fn();
    const el = new Node(1, "div");
    const lost = gestures.lostCapture(end);
    lost({ target: child(), currentTarget: el });
    expect(end).not.toHaveBeenCalled();
    const own = { target: el, currentTarget: el };
    lost(own);
    expect(end).toHaveBeenCalledWith(own);
  });
});

describe("PanelDivider · perder la captura a mitad del arrastre", () => {
  const start = async () => {
    await act(() => render(<PanelDivider active />, root));
    const bar = byClass(root, "np-divider");
    await fire(bar, "pointerdown", { clientX: 500 });
    await fire(bar, "pointermove", { clientX: 450 });
    return bar;
  };

  it("termina el arrastre: la clase se quita y ya no sigue al raton", async () => {
    const bar = await start();
    expect(doc.body.classList.contains("np-resizing")).toBe(true);
    await fire(bar, "lostpointercapture");
    expect(doc.body.classList.contains("np-resizing")).toBe(false);
    const width = panelSetting.get();
    await fire(bar, "pointermove", { clientX: 300 });
    expect(panelSetting.get()).toBe(width);
  });

  it("la perdida de un hijo no corta el arrastre", async () => {
    const bar = await start();
    await fire(bar, "lostpointercapture", { target: child() });
    expect(doc.body.classList.contains("np-resizing")).toBe(true);
  });
});

describe("Sheet · perder la captura a mitad del arrastre", () => {
  const onClose = vi.fn();
  let box;
  let scrim;
  const grab = () => Object.assign(new Node(1, "div"), { closest: (sel) => (sel.startsWith("button") ? null : {}) });

  beforeEach(async () => {
    onClose.mockClear();
    await act(() => render(<Sheet title="Hoja" onClose={onClose}>contenido</Sheet>, root));
    box = byClass(doc.body, "sh__box");
    scrim = byClass(doc.body, "sh__scrim");
  });

  const pull = async (to) => {
    const touch = { isPrimary: true, pointerType: "touch", target: grab() };
    await fire(box, "pointerdown", { ...touch, clientY: 100, timeStamp: 0 });
    await fire(box, "pointermove", { ...touch, clientY: to, timeStamp: 50 });
  };

  it("la hoja medio arrastrada vuelve a abierta, sin cerrarse", async () => {
    await pull(220);
    expect(box.style.transform).toMatch(/^translateY\(/);
    await fire(box, "lostpointercapture");
    expect(box.style.transform).toBe("");
    expect(scrim.style.opacity).toBe("1");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("la perdida de un hijo (la captura de ese dedo) no la suelta", async () => {
    await pull(220);
    await fire(box, "lostpointercapture", { target: child() });
    expect(box.style.transform).toMatch(/^translateY\(/);
  });

  it("soltar para cerrar y perder la captura despues no la reabre", async () => {
    await pull(700);
    await fire(box, "pointerup", { clientY: 700, timeStamp: 100 });
    expect(box.style.transform).toBe("translateY(100%)");
    await fire(box, "lostpointercapture");
    expect(box.style.transform).toBe("translateY(100%)");
  });
});

describe("useDragSort · perder la captura a mitad del arrastre", () => {
  const onMove = vi.fn(() => true);
  let handle;

  function Rows() {
    const sort = useDragSort({ first: 0, last: 4, onMove, watch: 0 });
    return <div className="handle" data-drag={sort.dragging ? "1" : "0"} {...sort.handlePropsFor("a", 1)} />;
  }

  beforeEach(async () => {
    onMove.mockClear();
    await act(() => render(<Rows />, root));
    handle = byClass(root, "handle");
  });

  const drag = async () => {
    await fire(handle, "pointerdown", { button: 0, clientY: 100 });
    await fire(handle, "pointermove", { clientY: 100 + ROW_H * 2 });
  };

  it("la fila vuelve a su sitio y no se reordena", async () => {
    await drag();
    expect(handle.attrs["data-drag"]).toBe("1");
    await fire(handle, "lostpointercapture");
    expect(handle.attrs["data-drag"]).toBe("0");
    expect(onMove).not.toHaveBeenCalled();
  });

  it("la perdida de un hijo no suelta la fila", async () => {
    await drag();
    await fire(handle, "lostpointercapture", { target: child() });
    expect(handle.attrs["data-drag"]).toBe("1");
  });

  it("soltar reordena y la perdida que llega despues no deshace nada", async () => {
    await drag();
    await fire(handle, "pointerup", { clientY: 100 + ROW_H * 2 });
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove).toHaveBeenCalledWith(1, 3);
    await fire(handle, "lostpointercapture");
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(handle.attrs["data-drag"]).toBe("0");
  });
});

/* Los sitios que no se pueden montar en Node (la pastilla de Ahora suena y el
   cambio de pestana de App) quedan cubiertos por esta regla: quien captura el
   puntero tiene que atender su perdida, o el gesto se queda enganchado. */
describe("todo sitio que captura el puntero atiende su perdida", () => {
  const dir = new URL("..", import.meta.url);
  const sources = readdirSync(dir, { recursive: true })
    .map(String)
    .filter((f) => /\.(jsx?|mjs)$/.test(f) && !/\.test\.|\.testkit\./.test(f))
    .map((f) => [f.replaceAll("\\", "/"), readFileSync(new URL(f, dir), "utf8")])
    .filter(([, code]) => code.includes("setPointerCapture"));

  it("encuentra los sitios conocidos", () => {
    expect(sources.length).toBeGreaterThanOrEqual(10);
  });

  it.each(sources)("%s", (_file, code) => {
    expect(code).toMatch(/lostpointercapture|LostPointerCapture/);
  });
});
