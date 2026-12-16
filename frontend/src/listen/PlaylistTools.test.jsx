import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DuplicateSheet, ToolsToggle, coverCandidates } from "./PlaylistTools.jsx";
import { fakeDom, tap } from "../shared/fakeDom.testkit.js";

/* La hoja solo envuelve: sin portal ni gestos. */
vi.mock("../shared/Sheet.jsx", () => ({ default: ({ children }) => <div>{children}</div> }));
vi.mock("./ListenProvider.jsx", () => ({ useListen: () => ({ model: { byKey: new Map() } }) }));

const dups = [{ key: "a", title: "Uno" }, { key: "b", title: "Dos" }];
let dom, onSkip, onClose;

beforeEach(async () => {
  dom = fakeDom();
  onSkip = vi.fn();
  onClose = vi.fn();
  vi.stubGlobal("document", dom.document);
  await act(() => render(<DuplicateSheet name="Viaje" duplicates={dups} onSkip={onSkip} onClose={onClose} />, dom.root));
});

afterEach(async () => {
  await act(() => render(null, dom.root));
  vi.unstubAllGlobals();
});

const buttons = () => dom.root.tags("button").filter((b) => b.has("btn"));
const labels = () => buttons().map((b) => b.textContent.trim());

describe("hoja de duplicados", () => {
  it("solo ofrece omitir las duplicadas y cancelar", () => {
    expect(labels()).toEqual(["Omitir las 2 duplicadas", "Cancelar"]);
  });

  it("Cancelar cierra la hoja sin añadir nada", () => {
    act(() => tap(buttons()[1]));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSkip).not.toHaveBeenCalled();
  });

  it("Omitir llama a onSkip", () => {
    act(() => tap(buttons()[0]));
    expect(onSkip).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("portadas que se pueden elegir", () => {
  it("nunca ofrece una portada sin archivo (clave vacía)", () => {
    const found = coverCandidates([
      { thumbKey: "A/a.jpg" },
      { artworkUrl: "https://x/y.jpg" },
      { thumbKey: "B/b.jpg" },
    ]);
    expect(found.map((c) => c.key)).toEqual(["A/a.jpg", "B/b.jpg"]);
    expect(found.every((c) => c.key)).toBe(true);
  });
});

/* F6: el boton del telefono que abre buscador, filtros y orden. */
describe("Buscar y ordenar", () => {
  let toggle;
  const paint = (props) => act(() => render(<ToolsToggle controls="lt" onToggle={toggle} {...props} />, dom.root));
  const btn = () => dom.root.tags("button")[0];
  beforeEach(() => { toggle = vi.fn(); });

  it("dice si está abierto y solo entonces apunta al panel", async () => {
    await paint({ open: false, count: 0 });
    expect(btn().textContent).toContain("Buscar y ordenar");
    expect(btn().attrs["aria-expanded"]).toBe("false");
    expect(btn().attrs["aria-controls"]).toBeUndefined();
    await paint({ open: true, count: 0 });
    expect(btn().attrs["aria-expanded"]).toBe("true");
    expect(btn().attrs["aria-controls"]).toBe("lt");
  });

  it("enseña cuántos filtros hay puestos, y nada si no hay", async () => {
    await paint({ open: false, count: 0 });
    expect(dom.root.find((n) => n.has?.("ltoggle__n"))).toHaveLength(0);
    await paint({ open: false, count: 2 });
    expect(btn().textContent).toContain("2 activos");
  });

  it("mientras se selecciona no se puede cerrar", async () => {
    await paint({ open: true, count: 0, locked: true });
    expect(btn().attrs.disabled).toBeDefined();
    await paint({ open: true, count: 0 });
    expect(btn().attrs.disabled).toBeUndefined();
  });

  it("al tocarlo avisa", async () => {
    await paint({ open: false, count: 0 });
    act(() => tap(btn()));
    expect(toggle).toHaveBeenCalledTimes(1);
  });
});
