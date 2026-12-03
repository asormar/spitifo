import { render } from "preact";
import { renderToStringAsync } from "preact-render-to-string";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Node, fakeDocument, fireOn } from "../shared/pointerHarness.testkit.js";
import { takeSearch } from "../download/searchRequest.js";
import FirstRunCard from "./FirstRunCard.jsx";

const nav = vi.hoisted(() => ({ goTab: vi.fn(), openSettings: vi.fn() }));
vi.mock("../app/useNav.js", () => ({ useNav: () => nav }));

const text = (node) => (node.nodeType === 3 ? node.data : node.childNodes.map(text).join(""));

afterEach(() => {
  vi.unstubAllGlobals();
  nav.goTab.mockClear();
  takeSearch();
});

describe("tarjeta de primera ejecucion", () => {
  it("el paso 2 tiene su accion: «Ver un ejemplo»", async () => {
    const html = await renderToStringAsync(<FirstRunCard />);
    const steps = html.match(/<li class="fr__li">.*?<\/li>/g);
    expect(steps).toHaveLength(3);
    expect(steps[1]).toContain("<b>Toca y suena</b>");
    expect(steps[1]).toMatch(/<button type="button" class="fr__act">Ver un ejemplo<\/button>/);
  });

  it("dice que es cada una de las cuatro pestañas, entre la lista y el pie", async () => {
    const html = await renderToStringAsync(<FirstRunCard />);
    const map =
      '<p class="fr__map"><b>Inicio:</b> lo tuyo. <b>Buscar:</b> música nueva. ' +
      "<b>Biblioteca:</b> todo lo guardado. <b>Descubrir:</b> el mapa de géneros.</p>";
    expect(html).toContain(`</ol>${map}<div class="fr__f">`);
  });

  it("«Ver un ejemplo» abre Buscar con una canción ya escrita", async () => {
    vi.stubGlobal("document", fakeDocument());
    const root = new Node(1, "div");
    await act(() => render(<FirstRunCard />, root));
    const button = root.find((n) => n.localName === "button" && text(n) === "Ver un ejemplo")[0];
    await act(() => fireOn(button, "click"));
    expect(takeSearch()).toEqual({ text: "malamente", remember: false });
    expect(nav.goTab).toHaveBeenCalledWith("search", { root: true });
    await act(() => render(null, root));
  });
});
