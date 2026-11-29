import { describe, expect, it, vi } from "vitest";
import SearchPage from "./SearchPage.jsx";

/* SearchPage llamada como funcion: se mira que elemento decide pintar, sin DOM. */
const nav = vi.hoisted(() => ({ stack: [] }));

vi.mock("../app/useNav.js", () => ({
  useNav: () => ({ stackOf: () => nav.stack, goTo() {} }),
}));
vi.mock("./useLibraryHits.js", () => ({ default: () => ({}) }));
vi.mock("../listen/PageHost.jsx", () => ({ default: function PageHost() {} }));

/* El primer elemento del arbol que recibe `view`. */
function painted(node) {
  if (Array.isArray(node)) return node.map(painted).find(Boolean);
  if (!node?.props) return undefined;
  if (node.props.view) return node;
  return painted(node.props.children);
}

const render = (...stack) => {
  nav.stack = stack;
  return painted(SearchPage({ view: stack.at(-1), active: true }));
};

const first = { type: "itunesartist", id: "1" };
const second = { type: "itunesartist", id: "2" };
const list = { type: "all", what: "r-songs" };

describe("la pagina de Buscar", () => {
  it("con dos artistas apilados pinta el ultimo", () => {
    expect(render(first, second).props.view).toBe(second);
  });

  it("cada artista monta su propia pagina: no hereda los datos del anterior", () => {
    expect(render(first).key).not.toBe(render(first, second).key);
  });

  it("una hoja encima no cambia el artista", () => {
    expect(render(first, second, { type: "discsheet" }).props.view).toBe(second);
  });

  it("un menu de la barra lateral encima tampoco", () => {
    expect(render(first, { type: "rlmenu" }).props.view).toBe(first);
  });

  it("una pagina abierta sobre el artista es la que se ve", () => {
    const node = render(first, list);
    expect(node.props.view).toBe(list);
    expect(node.type.name).toBe("PageHost");
  });
});
