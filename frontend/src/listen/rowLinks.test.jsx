import { render } from "preact";
import renderToString from "preact-render-to-string";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SongRow } from "./rows.jsx";
import { normalizeLibrary } from "./library.js";
import { ResultRow } from "../download/ResultRow.jsx";
import { NavContext } from "../app/useNav.js";
import { takeSearch } from "../download/searchRequest.js";

const fake = vi.hoisted(() => ({ ctx: {}, artists: [] }));
vi.mock("./ListenProvider.jsx", () => ({ useListen: () => ({ ctx: fake.ctx, model: {} }) }));
vi.mock("../download/artistApi.js", async (original) => ({
  ...(await original()),
  searchArtists: async () => fake.artists,
}));

const [entry] = normalizeLibrary([
  { key: "ROSALÍA/Malamente.mp3", kind: "audio", title: "Malamente", artist: "ROSALÍA", album: "EL MAL QUERER" },
]);

const result = {
  source: "itunes",
  source_id: "1",
  title: "Malamente",
  artist: "ROSALÍA",
  album: "EL MAL QUERER",
  year: 2018,
  extra: { artist_id: 7, collection_id: 9, track_count: 11 },
};

const songRow = (props) => (
  <SongRow entry={entry} list={[entry]} onPlay={() => {}} onMenu={() => {}} onEntity={() => {}} {...props} />
);
const resultRow = (props) => <ResultRow t={result} i={0} query="rosalia" onMenu={() => {}} {...props} />;

const VOID = new Set(["img", "input", "br", "hr", "path", "source"]);
const ACTIVE = /^(a|button|input|select|textarea)$/;

/* Interactivos del HTML: cuales hay y cuales van dentro de otro. */
function interactive(html) {
  const open = [];
  const all = [];
  const nested = [];
  for (const [, closing, tag, attrs] of html.matchAll(/<(\/?)([a-z][\w-]*)((?:\s+[^\s=/>]+(?:="[^"]*")?)*)\s*\/?>/g)) {
    if (closing) {
      while (open.length && open.pop().tag !== tag);
      continue;
    }
    const attr = (name) => attrs.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];
    const active = ACTIVE.test(tag) || /^(link|button)$/.test(attr("role") ?? "") || /\stabindex=/i.test(attrs);
    if (active) {
      const node = { tag, label: attr("aria-label"), cls: attr("class") ?? "", tab: attr("tabindex") };
      all.push(node);
      const parent = open.findLast((o) => o.active);
      if (parent) nested.push(`${node.label} dentro de ${parent.label}`);
    }
    if (!VOID.has(tag) && !attrs.endsWith("/")) open.push({ tag, active, label: attr("aria-label") });
  }
  return { all, nested };
}

const links = (html) => interactive(html).all.filter((n) => n.cls.split(" ").includes("srow__link"));

describe("sin interactivos anidados en las filas", () => {
  const cases = {
    "cancion (telefono)": songRow(),
    "cancion numerada": songRow({ num: 1 }),
    "tabla de biblioteca (PC)": songRow({ table: "lib" }),
    "tabla de ranking (PC)": songRow({ table: true }),
    "resultado de Buscar": resultRow(),
    "resultado de Populares": resultRow({ variant: "popular" }),
    "pista de album con otro artista": resultRow({ variant: "track", albumArtist: "Otro" }),
  };
  for (const [name, row] of Object.entries(cases)) {
    it(name, () => {
      const html = renderToString(<NavContext.Provider value={{}}>{row}</NavContext.Provider>);
      expect(interactive(html).nested).toEqual([]);
      expect(links(html).length).toBeGreaterThan(0);
      for (const link of links(html)) {
        expect(link.label).toMatch(/^Ir al (artista|álbum) \S/);
        expect(link.tab).toBe("0");
      }
    });
  }

  it("el boton que reproduce conserva su nombre y es el primero de la fila", () => {
    for (const row of [songRow(), resultRow()]) {
      const [first] = interactive(renderToString(row)).all;
      expect(first.tag).toBe("button");
      expect(first.label).toMatch(/^Reproducir Malamente, ROSALÍA/);
    }
  });

  it("un resultado sin ficha de album ni artista conocido no pinta enlaces", () => {
    const plain = { ...result, artist: "Varios", extra: {} };
    expect(links(renderToString(resultRow({ t: plain })))).toEqual([]);
  });
});

/* Sin jsdom: lo minimo que Preact toca para montar y pulsar. */
class Node {
  constructor(nodeType, localName = "", data = "") {
    Object.assign(this, { nodeType, localName, data, childNodes: [], parentNode: null, attributes: [], attrs: {}, listeners: {} });
    this.style = { setProperty() {} };
  }
  get firstChild() { return this.childNodes[0] || null; }
  get nextSibling() {
    const list = this.parentNode?.childNodes;
    return list?.[list.indexOf(this) + 1] || null;
  }
  insertBefore(node, ref) {
    node.parentNode?.removeChild(node);
    this.childNodes.splice(ref ? this.childNodes.indexOf(ref) : this.childNodes.length, 0, node);
    node.parentNode = this;
    return node;
  }
  appendChild(node) { return this.insertBefore(node, null); }
  removeChild(node) {
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
    return node;
  }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  removeAttribute(name) { delete this.attrs[name]; }
  addEventListener(type, fn) { this.listeners[type.toLowerCase()] = { type, fn }; }
  removeEventListener() {}
  labelled(label) {
    if (this.attrs["aria-label"] === label) return this;
    for (const n of this.childNodes) {
      const hit = n.labelled(label);
      if (hit) return hit;
    }
    return null;
  }
}

let root = null;
const mount = (node) => act(() => render(node, root));
const fire = async (label, type, init = {}) => {
  const el = root.labelled(label);
  const { type: name, fn } = el.listeners[type];
  const event = { type: name, currentTarget: el, stopPropagation: vi.fn(), preventDefault: vi.fn(), ...init };
  await act(async () => { await fn.call(el, event); });
  return event;
};

beforeEach(() => {
  vi.stubGlobal("document", {
    createElementNS: (_, name) => new Node(1, name),
    createTextNode: (data) => new Node(3, "", data),
    addEventListener() {},
    removeEventListener() {},
  });
  fake.ctx = { locationToken: () => "aqui", show: vi.fn() };
  fake.artists = [];
  root = new Node(1, "div");
});

afterEach(() => {
  act(() => render(null, root));
  vi.unstubAllGlobals();
});

describe("celdas de la tabla de PC", () => {
  it("Artista y Album llevan a su ficha, con raton y teclado", async () => {
    const onEntity = vi.fn();
    mount(songRow({ table: "lib", onEntity }));
    const click = await fire("Ir al artista ROSALÍA", "click");
    await fire("Ir al álbum EL MAL QUERER", "keydown", { key: "Enter" });
    expect(onEntity.mock.calls).toEqual([["artista", "ROSALÍA"], ["álbum", "EL MAL QUERER"]]);
    expect(click.stopPropagation).toHaveBeenCalled();
  });

  it("un doble clic en un enlace no reproduce la fila", async () => {
    mount(songRow({ table: "lib" }));
    const dbl = await fire("Ir al artista ROSALÍA", "dblclick");
    expect(dbl.stopPropagation).toHaveBeenCalled();
  });
});

/* La portada va por encima del boton para que mantenerla pulsada siga abriendo
   el menu (longPress.js exige que el toque caiga en la imagen); su clic se le
   pasa al boton, con las teclas que llevara. */
describe("portada de una fila con enlaces", () => {
  const body = () => {
    const walk = (n) =>
      [n.className, n.attrs.class].includes("srow__body") ? n : n.childNodes.map(walk).find(Boolean);
    return walk(root);
  };
  const click = (cover) => {
    const el = body();
    const button = el.firstChild;
    button.dispatchEvent = vi.fn();
    const { type, fn } = el.listeners.click;
    const target = { closest: (sel) => (cover && sel === ".art" ? {} : null) };
    fn.call(el, { type, target, currentTarget: el, ctrlKey: true });
    return button.dispatchEvent;
  };

  beforeEach(() => {
    vi.stubGlobal("MouseEvent", class { constructor(type, init) { Object.assign(this, { type, ctrlKey: init.ctrlKey }); } });
  });

  it("un clic en la portada pulsa el boton que reproduce", () => {
    mount(songRow());
    expect(click(true)).toHaveBeenCalledWith(expect.objectContaining({ type: "click", ctrlKey: true }));
  });

  it("un clic fuera de la portada no se repite", () => {
    mount(songRow());
    expect(click(false)).not.toHaveBeenCalled();
  });
});

describe("enlaces de los resultados", () => {
  const nav = () => ({ tab: "search", open: vi.fn(), goTo: vi.fn(), goTab: vi.fn() });
  const mountRow = (n, t = result) =>
    mount(<NavContext.Provider value={n}>{resultRow({ t })}</NavContext.Provider>);

  it("el album abre su ficha", async () => {
    const n = nav();
    mountRow(n);
    await fire("Ir al álbum EL MAL QUERER", "click");
    expect(n.open).toHaveBeenCalledWith(
      expect.objectContaining({ type: "albumsheet", id: "9", from: "listen" })
    );
  });

  it("el artista con id abre su pagina en Buscar", async () => {
    const n = nav();
    mountRow(n);
    await fire("Ir al artista ROSALÍA", "click");
    await vi.waitFor(() =>
      expect(n.goTo).toHaveBeenCalledWith("search", { type: "itunesartist", id: 7, name: "ROSALÍA" })
    );
  });

  it("sin pagina de artista cae a una busqueda de su nombre", async () => {
    const n = nav();
    mountRow(n, { ...result, extra: {} });
    await fire("Ir al artista ROSALÍA", "click");
    await vi.waitFor(() => expect(n.goTab).toHaveBeenCalledWith("search", { root: true }));
    expect(takeSearch()).toEqual({ text: "ROSALÍA", remember: false });
    expect(n.goTo).not.toHaveBeenCalled();
  });
});
