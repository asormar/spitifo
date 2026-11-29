import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ShortcutsSheet from "./ShortcutsSheet.jsx";
import { escapeSelection, selection } from "./selection.js";

/* La hoja de verdad necesita DOM; aqui solo importan sus teclas. */
vi.mock("../shared/Sheet.jsx", () => ({ default: () => null, SheetBar: () => null }));

/* Sin jsdom: un `document` que reparte keydown como el navegador, primero los de
   captura y, si nadie corta la propagacion, los de burbuja. */
let listeners = [];

const press = (key, more = {}) => {
  let stopped = false;
  const e = {
    key,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      stopped = true;
    },
    ...more,
  };
  for (const capture of [true, false]) {
    if (stopped) break;
    listeners.filter((l) => l.capture === capture).forEach((l) => l.fn(e));
  }
};

/* Lo que hace Hotkeys (App.jsx) con Escape, en burbuja. */
const hotkeys = (e) => {
  if (e.key === "Escape") escapeSelection(e, []);
};

let root = null;
const open = (onClose) => act(() => render(<ShortcutsSheet onClose={onClose} />, root));

beforeEach(() => {
  listeners = [{ fn: hotkeys, capture: false }];
  vi.stubGlobal("document", {
    addEventListener: (_, fn, capture = false) => listeners.push({ fn, capture }),
    removeEventListener: (_, fn) => {
      listeners = listeners.filter((l) => l.fn !== fn);
    },
  });
  root = { nodeType: 1, childNodes: [], insertBefore() {}, appendChild() {}, removeChild() {} };
  selection.clear();
  selection.toggle({ key: "a" });
});

afterEach(() => {
  act(() => render(null, root));
  selection.clear();
  vi.unstubAllGlobals();
});

describe("Escape con la chuleta de atajos abierta", () => {
  it("cierra la chuleta y deja la seleccion; el siguiente la limpia", () => {
    const onClose = vi.fn(() => render(null, root));
    open(onClose);
    act(() => press("Escape"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(selection.get()).toHaveLength(1);
    act(() => press("Escape"));
    expect(selection.get()).toHaveLength(0);
  });

  it("las demas teclas y un Escape ya usado no la cierran", () => {
    const onClose = vi.fn();
    open(onClose);
    act(() => press("Enter"));
    act(() => press("Escape", { defaultPrevented: true }));
    expect(onClose).not.toHaveBeenCalled();
  });
});
