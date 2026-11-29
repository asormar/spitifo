import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ArtistPopulares from "./ArtistPopulares.jsx";

/* Sin jsdom: el DOM minimo que Preact necesita para montar la lista y poder
   leer la clase .nudge que deja el reintento fallido. */
const pintadas = vi.hoisted(() => []);

vi.mock("../app/useNav.js", () => ({ useNav: () => ({ stack: [], open: () => {} }) }));
vi.mock("../settings/downloadPrefs.js", () => ({ useDownloadFormat: () => ["m4a"] }));
vi.mock("../listen/Notice.jsx", () => ({ useShow: () => () => {} }));
vi.mock("../listen/ListenProvider.jsx", () => ({
  useListen: () => ({ model: { entries: [] }, ctx: { locationToken: "t" } }),
}));
vi.mock("./resultMenu.js", () => ({ resultMenuGroups: () => [] }));
vi.mock("./ResultMenu.jsx", () => ({ MenuSurface: () => null }));
vi.mock("./resultMenuActions.js", () => ({ pickResultAction: () => {} }));
vi.mock("./icons.jsx", () => ({ Icon: () => null }));
vi.mock("./Strip.jsx", () => ({ default: () => null }));
vi.mock("./queueStore.js", () => ({ queueStore: { enqueue: () => {} } }));
vi.mock("./ResultRow.jsx", () => ({
  ResultRow: ({ t }) => {
    pintadas.push(t.title);
    return null;
  },
  Skeleton: () => null,
}));

class Node {
  constructor(nodeType = 1, localName = "", data = "") {
    Object.assign(this, {
      nodeType, localName, data, childNodes: [], parentNode: null,
      attrs: {}, on: {}, style: { setProperty() {} }, className: "", offsetWidth: 0,
    });
    const self = this;
    this.classList = {
      add(c) {
        if (!self.names().includes(c)) self.className = [...self.names(), c].join(" ");
      },
      remove(c) { self.className = self.names().filter((x) => x !== c).join(" "); },
      contains(c) { return self.names().includes(c); },
    };
  }
  names() { return String(this.className || "").split(/\s+/).filter(Boolean); }
  get firstChild() { return this.childNodes[0] || null; }
  insertBefore(node, ref) {
    node.parentNode?.removeChild(node);
    const at = ref ? this.childNodes.indexOf(ref) : this.childNodes.length;
    this.childNodes.splice(at, 0, node);
    node.parentNode = this;
    return node;
  }
  appendChild(node) { return this.insertBefore(node, null); }
  removeChild(node) {
    const at = this.childNodes.indexOf(node);
    if (at >= 0) this.childNodes.splice(at, 1);
    node.parentNode = null;
    return node;
  }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  removeAttribute(name) { delete this.attrs[name]; }
  addEventListener(type, fn) { this.on[type] = fn; }
  removeEventListener(type) { delete this.on[type]; }
  focus() {}
  get text() { return this.nodeType === 3 ? this.data : this.childNodes.map((n) => n.text).join(""); }
  find(test) {
    return (test(this) ? [this] : []).concat(...this.childNodes.map((n) => n.find(test)));
  }
}

const SONG = { source: "itunes", source_id: "1", title: "Creep", artist: "Radiohead", extra: {} };
const RESPUESTA = { source: "itunes", source_id: "2", title: "De búsqueda", artist: "Radiohead", extra: {} };
const responde = (body) => Promise.resolve({ ok: true, json: () => Promise.resolve(body) });

let root;
let fetchMock;

const flush = async () => {
  for (let i = 0; i < 6; i++) await act(() => new Promise((r) => setTimeout(r, 0)));
};
const swipe = async () => {
  await act(() => new Promise((r) => setTimeout(r, 220)));
  await flush();
};
const card = () => root.find((n) => n.names().includes("inl"))[0];
const rows = () => root.find((n) => n.names().includes("rlist"));
const buttons = (label) => root.find((n) => n.localName === "button" && n.text.trim() === label);
const click = async (node) => {
  const type = Object.keys(node.on).find((t) => t.toLowerCase() === "click");
  const e = { type, target: node, currentTarget: node, preventDefault() {}, stopPropagation() {} };
  await act(() => node.on[type]?.call(node, e));
  await flush();
};
const mount = async () => {
  root = new Node(1, "div");
  await act(() => render(
    <ArtistPopulares name="Radiohead" artistId={777} results={[RESPUESTA]} />,
    root
  ));
  await flush();
};

beforeEach(() => {
  pintadas.length = 0;
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("document", {
    createElementNS: (_, name) => new Node(1, name),
    createElement: (name) => new Node(1, name),
    createTextNode: (data) => new Node(3, "", data),
  });
});

afterEach(async () => {
  await act(() => render(null, root));
  vi.unstubAllGlobals();
});

describe("Populares cuando falla iTunes", () => {
  it("pinta la tarjeta con el aviso y el botón, sin filas de reserva", async () => {
    fetchMock.mockResolvedValueOnce(responde({ id: 777, songs: [], failed: true }));
    await mount();

    expect(card()).toBeDefined();
    expect(card().text).toContain("No pudimos cargar las canciones populares.");
    expect(buttons("Reintentar")).toHaveLength(1);
    expect(rows()).toHaveLength(0);
    expect(pintadas).toHaveLength(0);
  });

  it("un reintento bueno quita la tarjeta y pinta las filas", async () => {
    let good;
    fetchMock
      .mockResolvedValueOnce(responde({ id: 777, songs: [], failed: true }))
      .mockImplementationOnce(() => new Promise((r) => {
        good = () => r(responde({ id: 777, songs: [SONG], failed: false }));
      }));
    await mount();

    await click(buttons("Reintentar")[0]);
    expect(buttons("Reintentando")).toHaveLength(1);
    await act(async () => { good(); });
    await swipe();

    expect(card()).toBeUndefined();
    expect(rows()).toHaveLength(1);
    expect(pintadas).toEqual(["Creep"]);
  });

  it("un reintento malo devuelve el botón a «Reintentar» y menea la tarjeta", async () => {
    fetchMock
      .mockResolvedValueOnce(responde({ id: 777, songs: [], failed: true }))
      .mockResolvedValueOnce(responde({ id: 777, songs: [], failed: true }));
    await mount();

    await click(buttons("Reintentar")[0]);
    await swipe();

    expect(card()).toBeDefined();
    expect(card().classList.contains("nudge")).toBe(true);
    expect(buttons("Reintentar")).toHaveLength(1);
    expect(rows()).toHaveLength(0);
  });
});
