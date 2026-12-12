import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDom, tap } from "../shared/fakeDom.testkit.js";

vi.mock("../shared/Sheet.jsx", () => ({
  default: ({ children, title }) => <div role="dialog" aria-label={title}>{children}</div>,
  SheetBar: ({ title, onClose }) => (
    <div>
      <h2>{title}</h2>
      <button type="button" aria-label="Cerrar" onClick={onClose}>Cerrar</button>
    </div>
  ),
}));
vi.mock("./SourceLegend.jsx", () => ({ default: () => null }));

import FiltersSheet from "./FiltersSheet.jsx";

let root;

const mount = async (props = {}) => {
  const seen = { mode: [], filter: [], source: [], closed: 0 };
  await act(() =>
    render(
      <FiltersSheet
        onClose={() => seen.closed++}
        mode="matched"
        setMode={(v) => seen.mode.push(v)}
        filter="all"
        setFilter={(v) => seen.filter.push(v)}
        sourceChip="all"
        setSourceChip={(v) => seen.source.push(v)}
        sources={[
          { id: "all", label: "Todas", n: 3 },
          { id: "itunes", label: "iTunes", n: 2 },
        ]}
        count={3}
        {...props}
      />,
      root
    )
  );
  return seen;
};

const byText = (text) => root.find((n) => n.localName === "button" && (n.textContent || "").includes(text));
const flush = async () => {
  for (let i = 0; i < 3; i++) await act(() => new Promise((r) => setTimeout(r, 0)));
};

beforeEach(() => {
  const dom = fakeDom();
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  root = dom.root;
});

afterEach(async () => {
  await act(() => render(null, root));
  vi.unstubAllGlobals();
});

describe("hoja de filtros", () => {
  it("pinta los tres grupos con sus subtítulos y el pie", async () => {
    await mount();
    for (const text of [
      "Filtros",
      "Dónde buscar",
      "Música",
      "Canciones enteras con los datos del disco",
      "Todas las fuentes",
      "Suma Internet Archive, Jamendo, Wikimedia y YouTube",
      "Solo YouTube",
      "Canciones enteras, sin los datos del disco",
      "Mostrar",
      "Solo canciones enteras",
      "Oculta los avances de 30 segundos",
      "Fuente",
      "Las fuentes sin resultados no salen.",
      "Quitar filtros",
      "Ver 3 resultados",
    ]) {
      expect(root.textContent, text).toContain(text);
    }
    const radios = root.find((n) => n.attrs.role === "radio");
    expect(radios.map((n) => n.attrs["aria-checked"])).toEqual(["true", "false", "false"]);
    const sw = root.find((n) => n.attrs.role === "switch")[0];
    expect(sw.attrs["aria-checked"]).toBe("false");
  });

  it("elegir modo llama a setMode, el interruptor cambia el filtro y «Ver» cierra", async () => {
    const seen = await mount();
    await act(() => tap(byText("Solo YouTube")[0]));
    expect(seen.mode).toEqual(["ytdlp"]);

    const sw = root.find((n) => n.attrs.role === "switch")[0];
    await act(() => tap(sw));
    expect(seen.filter).toEqual(["full"]);

    await act(() => tap(byText("Ver 3 resultados")[0]));
    expect(seen.closed).toBe(1);
    await flush();
  });

  it("«Quitar filtros» restablece modo, filtro y fuente", async () => {
    const seen = await mount({ mode: "ytdlp", filter: "full", sourceChip: "itunes" });
    await act(() => tap(byText("Quitar filtros")[0]));
    expect(seen.mode).toEqual(["matched"]);
    expect(seen.filter).toEqual(["all"]);
    expect(seen.source).toEqual(["all"]);
  });

  it("con YouTube apagado, «Solo YouTube» dice lo mismo que el resto de la app", async () => {
    await mount({ ytDead: true });
    expect(root.find((n) => n.attrs.title === "YouTube no está disponible aquí.")).toHaveLength(1);
  });
});
