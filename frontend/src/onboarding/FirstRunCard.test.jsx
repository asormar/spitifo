import { render } from "preact";
import { renderToStringAsync } from "preact-render-to-string";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Node, fakeDocument, fireOn } from "../shared/pointerHarness.testkit.js";
import { takeSearch } from "../download/searchRequest.js";
import FirstRunCard, { GuideSheet } from "./FirstRunCard.jsx";

const nav = vi.hoisted(() => ({ goTab: vi.fn(), openSettings: vi.fn() }));
vi.mock("../app/useNav.js", () => ({ useNav: () => nav }));
vi.mock("../shared/Sheet.jsx", () => ({ default: ({ children }) => children, SheetBar: () => null }));

const text = (node) => (node.nodeType === 3 ? node.data : node.childNodes.map(text).join(""));

afterEach(() => {
  vi.unstubAllGlobals();
  nav.goTab.mockClear();
  nav.openSettings.mockClear();
  takeSearch();
});

describe("tarjeta de primera ejecucion", () => {
  it("el paso 2 dice la busqueda que hace", async () => {
    const html = await renderToStringAsync(<FirstRunCard />);
    const steps = html.match(/<li class="fr__li">.*?<\/li>/g);
    expect(steps).toHaveLength(3);
    expect(steps[1]).toContain("<b>Toca y suena</b>");
    expect(steps[1]).toMatch(/<button type="button" class="fr__act">Buscar «Malamente» de ROSALÍA<\/button>/);
  });

  it("dice que es cada una de las cuatro pestañas, entre la lista y el pie", async () => {
    const html = await renderToStringAsync(<FirstRunCard />);
    const map =
      '<p class="fr__map"><b>Inicio:</b> lo tuyo. <b>Buscar:</b> música nueva. ' +
      "<b>Tu biblioteca:</b> todo lo guardado. <b>Descubrir:</b> el mapa de géneros.</p>";
    expect(html).toContain(`</ol>${map}<div class="fr__f">`);
  });

  it("el ejemplo abre Buscar con esa canción ya escrita", async () => {
    vi.stubGlobal("document", fakeDocument());
    const root = new Node(1, "div");
    await act(() => render(<FirstRunCard />, root));
    const button = root.find((n) => n.localName === "button" && text(n) === "Buscar «Malamente» de ROSALÍA")[0];
    await act(() => fireOn(button, "click"));
    expect(takeSearch()).toEqual({ text: "rosalía malamente", remember: false });
    expect(nav.goTab).toHaveBeenCalledWith("search", { root: true });
    await act(() => render(null, root));
  });

  it("llama a la pestaña por su nombre: «Buscar», no «Música»", async () => {
    const html = await renderToStringAsync(<FirstRunCard />);
    expect(html).toContain("«Buscar» mira en el catálogo");
    expect(html).not.toContain("«Música»");
  });
});

describe("la guia del «?»", () => {
  it("cierra la hoja antes de llevar a otro sitio y no toca la tarjeta de Inicio", async () => {
    vi.stubGlobal("document", fakeDocument());
    const root = new Node(1, "div");
    const onClose = vi.fn();
    await act(() => render(<GuideSheet path="C:/Users/x/Music/Spitifo" onClose={onClose} />, root));
    const press = (name) =>
      act(() => fireOn(root.find((n) => n.localName === "button" && text(n) === name)[0], "click"));
    expect(text(root)).toContain("la carpeta Música › Spitifo");
    await press("Cambiar carpeta");
    expect(nav.openSettings).toHaveBeenCalledWith("storage");
    expect(onClose.mock.invocationCallOrder[0]).toBeLessThan(nav.openSettings.mock.invocationCallOrder[0]);
    await press("Entendido");
    expect(onClose).toHaveBeenCalledTimes(2);
    await act(() => render(null, root));
  });
});
