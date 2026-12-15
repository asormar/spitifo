import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDom, tap } from "../shared/fakeDom.testkit.js";

const nav = { goTab: vi.fn(), openSettings: vi.fn() };
const model = { entries: [], savedById: new Map(), lists: [] };
vi.mock("../app/useNav.js", () => ({ useNav: () => nav }));
vi.mock("./ListenProvider.jsx", () => ({ useListen: () => ({ model }) }));
vi.mock("./StarterStep.jsx", () => ({ default: () => <section className="smp" /> }));

import LibraryGate from "./LibraryGate.jsx";

let dom;
beforeEach(() => {
  dom = fakeDom();
  vi.stubGlobal("document", dom.document);
  nav.goTab.mockClear();
});
afterEach(async () => {
  await act(() => render(null, dom.root));
  vi.unstubAllGlobals();
});

/* F9: Tu biblioteca vacia dice que lo esta y lleva a Buscar. */
describe("Tu biblioteca vacía", () => {
  it("dice qué aparecerá aquí y «Buscar música» abre Buscar", async () => {
    await act(() => render(<LibraryGate ready><p>contenido</p></LibraryGate>, dom.root));
    expect(dom.root.textContent).toContain("Aquí verás la música que guardes o descargues.");
    expect(dom.root.textContent).not.toContain("contenido");
    const btn = dom.root.tags("button").find((b) => b.textContent.includes("Buscar música"));
    act(() => tap(btn));
    expect(nav.goTab).toHaveBeenCalledWith("search", { root: true });
  });

  it("Inicio sigue usando su propia vista", async () => {
    await act(() => render(<LibraryGate ready emptyView={<p>invitación</p>} />, dom.root));
    expect(dom.root.textContent).toContain("invitación");
    expect(dom.root.textContent).not.toContain("Buscar música");
  });
});
