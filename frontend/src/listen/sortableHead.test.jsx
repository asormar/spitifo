import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SortableHead } from "./PlaylistTools.jsx";
import { selection } from "../app/selection.js";
import { fakeDom } from "../shared/fakeDom.testkit.js";

/* La hoja solo envuelve: sin portal ni gestos. */
vi.mock("../shared/Sheet.jsx", () => ({
  default: ({ children }) => <div>{children}</div>,
  SheetBar: ({ title }) => <div>{title}</div>,
}));
vi.mock("./ListenProvider.jsx", () => ({ useListen: () => ({ model: { byKey: new Map() }, ctx: {} }) }));

const a = { key: "a", title: "Una" };
const b = { key: "b", title: "Dos" };
const c = { key: "c", title: "Tres" };

let dom;

const head = async (rows) => {
  await act(() => render(<SortableHead kind="lst" rows={rows} sort={null} onSort={() => {}} />, dom.root));
};
const box = () => dom.root.tags("input").find((n) => n.attrs.type === "checkbox");
const checked = () => {
  const node = box();
  return "checked" in node.attrs ? Boolean(node.attrs.checked) : Boolean(node.checked);
};

beforeEach(() => {
  dom = fakeDom();
  vi.stubGlobal("document", dom.document);
  selection.clear();
  selection.scope = null;
  selection.start();
});

afterEach(async () => {
  await act(() => render(null, dom.root));
  selection.clear();
  selection.scope = null;
  vi.unstubAllGlobals();
});

describe("«Seleccionar todas» sigue a las filas visibles, no al scope pintado antes", () => {
  it("al quitar el filtro, con solo una elegida deja de estar marcada", async () => {
    /* El scope aún dice las filas del filtro (una), pero ya se ven tres. */
    selection.toggle(a);
    selection.scope = { rows: [a] };
    await head([a, b, c]);
    expect(checked()).toBe(false);
  });

  it("con ninguna elegida no está marcada y con todas, sí", async () => {
    selection.scope = { rows: [a, b, c] };
    await head([a, b, c]);
    expect(checked()).toBe(false);
    act(() => selection.all([a, b, c]));
    await head([a, b, c]);
    expect(checked()).toBe(true);
  });

  it("marcarla elige las filas visibles de ahora, no las del scope viejo", async () => {
    selection.scope = { rows: [a] };
    await head([a, b, c]);
    const input = box();
    const { type, fn } = input.listeners.change;
    input.checked = true;
    act(() => fn.call(input, { type, target: input }));
    expect(selection.get().map((e) => e.key)).toEqual(["a", "b", "c"]);
  });
});
