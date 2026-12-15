import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DetailPage from "./Detail.jsx";
import { buildIndex } from "./home.js";
import { normalizeLibrary } from "./library.js";
import { fakeDom, tap } from "../shared/fakeDom.testkit.js";

/* T81: una lista vacia es solo el buscador para llenarla; con canciones, las
   herramientas de siempre y «Añadir canciones» abre el mismo buscador. */
vi.mock("../player/useEngine.js", () => ({
  useEngine: (selector) => selector({ source: null, playing: false, shuffle: false, track: null }),
  useEngineTime: () => 0,
}));
vi.mock("../app/useNav.js", () => ({
  useNav: () => ({ stack: [], getStack: () => [], tab: "library", pageOf: () => null, open: () => {}, back: () => {}, goTab: () => {} }),
}));
vi.mock("../app/crossMode.js", () => ({ backToLabel: () => "Volver", crossGo: () => {}, jumpFromSheet: () => {} }));
vi.mock("./ListenProvider.jsx", () => ({ useListen: () => ({ model: null, ctx: {}, show: () => {} }) }));
vi.mock("./Notice.jsx", () => ({ useShow: () => () => {} }));
vi.mock("../shared/viewport.js", () => ({ usePc: () => false, isPc: () => false }));
vi.mock("./VirtualList.jsx", () => ({ default: () => null }));
vi.mock("./Pages.jsx", async (original) => ({ ...(await original()), useFocusBack: () => {} }));
vi.mock("./PlaylistSongs.jsx", () => ({ default: () => null }));
vi.mock("../download/ArtistPopulares.jsx", () => ({ default: () => null }));

const entries = normalizeLibrary([
  { key: "A/uno.mp3", kind: "audio", title: "Uno", artist: "A", album: "D", duration_s: 100 },
]);
const index = buildIndex(entries);
const byKey = new Map(entries.map((e) => [e.key, e]));
const EMPTY = { id: "p0", name: "Mi lista n.º 1", keys: [] };
const FULL = { id: "p1", name: "Verano", keys: ["A/uno.mp3"] };

let dom = null;
const draw = (pl, view) =>
  act(() =>
    render(
      <DetailPage view={view} index={index} byKey={byKey} savedById={new Map()}
        lists={[pl]} listsReady storage="este dispositivo" active ctx={{ show: () => {} }} />,
      dom.root
    )
  );
const mount = async (pl, extra = {}) => {
  dom = fakeDom();
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { scrollY: 0 }));
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  await draw(pl, { type: "list", id: pl.id, ...extra });
};
const hasClass = (name) => dom.root.find((n) => n.has(name)).length > 0;
const labelled = (text) => dom.root.find((n) => n.attrs?.["aria-label"] === text).length > 0;
const button = (label) => dom.root.tags("button").find((b) => b.textContent.trim() === label);
const searchField = () => dom.root.tags("input").find((i) => i.attrs.placeholder === "Buscar canciones para añadir");

beforeEach(() => vi.stubGlobal("fetch", () => new Promise(() => {})));
afterEach(async () => {
  if (dom) await act(() => render(null, dom.root));
  dom = null;
  vi.unstubAllGlobals();
});

describe("lista vacía", () => {
  it("enseña solo el buscador: ni filtros, ni orden, ni «Seleccionar»", async () => {
    await mount(EMPTY);
    expect(searchField()).toBeTruthy();
    expect(hasClass("ltools")).toBe(false);
    expect(hasClass("lchips")).toBe(false);
    expect(dom.root.tags("select")).toHaveLength(0);
    expect(labelled("Filtrar")).toBe(false);
    expect(button("Seleccionar")).toBeUndefined();
    expect(dom.root.tags("input").some((i) => i.attrs.placeholder === "Buscar en esta lista")).toBe(false);
  });

  it("no queda el texto falso ni el botón sin salida", async () => {
    await mount(EMPTY);
    expect(dom.root.textContent).not.toContain("Esta lista está vacía");
    expect(dom.root.textContent).not.toContain("menú ⋯ de cualquier canción");
    expect(button("Buscar canciones")).toBeUndefined();
  });

  it("al crearla (adding) el buscador está ahí desde el primer pintado", async () => {
    await mount(EMPTY, { adding: true });
    expect(searchField()).toBeTruthy();
  });
});

describe("lista con canciones", () => {
  it("lleva sus herramientas y el buscador cerrado tras «Añadir canciones»", async () => {
    await mount(FULL);
    /* F6: en el telefono las herramientas van tras «Buscar y ordenar». */
    expect(hasClass("ltools")).toBe(false);
    await act(() => tap(button("Buscar y ordenar")));
    expect(hasClass("ltools")).toBe(true);
    expect(searchField()).toBeUndefined();
    expect(button("Añadir canciones")).toBeTruthy();
  });

  it("«Añadir canciones» abre el mismo buscador y «Listo» lo cierra", async () => {
    await mount(FULL);
    await act(() => tap(button("Buscar y ordenar")));
    await act(() => tap(button("Añadir canciones")));
    expect(searchField()).toBeTruthy();
    expect(hasClass("ltools")).toBe(true);
    await act(() => tap(button("Listo")));
    expect(searchField()).toBeUndefined();
    expect(button("Añadir canciones")).toBeTruthy();
  });
});

describe("llenar una lista vacía sin salir de ella", () => {
  it("al entrar la primera canción el buscador sigue montado, con su texto", async () => {
    const view = { type: "list", id: EMPTY.id, adding: true };
    await mount(EMPTY, { adding: true });
    const field = searchField();
    await act(() => field.listeners.input.fn.call(field, { type: "input", target: { value: "uno" } }));
    await draw({ ...EMPTY, keys: ["A/uno.mp3"] }, view);
    expect(searchField()).toBe(field);
    expect(searchField().attrs.value ?? searchField().value).toBe("uno");
    /* F6: en el telefono las herramientas siguen cerradas tras «Buscar y ordenar». */
    expect(hasClass("ltools")).toBe(false);
    expect(button("Listo")).toBeTruthy();
  });
});
