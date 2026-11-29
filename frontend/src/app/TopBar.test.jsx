import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import TopBar from "./TopBar.jsx";
import { NavContext } from "./useNav.js";
import { searchDraft, searchSuggestions } from "../download/searchDraft.js";
import { takeSearch } from "../download/searchRequest.js";
import { readRecent } from "../download/recentSearches.js";
import useSearchRun from "../download/useSearchRun.js";

/* Sin jsdom: lo minimo que Preact toca para montar de verdad la barra y que
   sus eventos (teclas, foco, clic) corran. */
class Node {
  constructor(nodeType, localName = "", data = "") {
    Object.assign(this, { nodeType, localName, data, childNodes: [], parentNode: null, attributes: [], attrs: {}, style: {}, on: {} });
  }
  get firstChild() { return this.childNodes[0] || null; }
  get nextSibling() {
    const list = this.parentNode?.childNodes;
    return list?.[list.indexOf(this) + 1] || null;
  }
  insertBefore(node, ref) {
    node.parentNode?.removeChild(node);
    const at = ref ? this.childNodes.indexOf(ref) : this.childNodes.length;
    this.childNodes.splice(at, 0, node);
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
  addEventListener(type, fn) { this.on[type] = fn; }
  removeEventListener(type) { delete this.on[type]; }
  focus() {}
  blur() {}
  find(test) {
    const own = test(this) ? [this] : [];
    return own.concat(...this.childNodes.map((n) => n.find(test)));
  }
}

let root = null;
let nav = null;
let rows = [];

/* Preact registra el nombre tal cual le llega: se busca sin mirar mayusculas. */
const fire = (node, name, props = {}) => {
  const type = Object.keys(node.on).find((t) => t.toLowerCase() === name);
  if (!type) return null;
  const e = {
    type, target: node, currentTarget: node, defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() {},
    ...props,
  };
  return act(() => node.on[type].call(node, e)).then?.(() => e) ?? e;
};

const input = () => root.find((n) => n.localName === "input")[0];
const options = () => root.find((n) => n.attrs.role === "option");
const form = () => root.find((n) => n.localName === "form")[0];
const flush = () => act(() => new Promise((r) => setTimeout(r, 0)));
const type = async (text) => {
  input().value = text;
  await fire(input(), "input");
};
const key = (k) => fire(input(), "keydown", { key: k });
const enter = () => fire(form(), "submit");

const SONGS = [
  { kind: "song", id: "1", title: "Despechá", sub: "ROSALÍA" },
  { kind: "song", id: "2", title: "Bizcochito", sub: "ROSALÍA" },
];
const suggest = (list = SONGS) => act(() => searchSuggestions.set([...list]));

const fakeRow = (visible) => ({ getClientRects: () => (visible ? [{}] : []), focus: vi.fn() });

function Run() {
  useSearchRun();
  return null;
}

const mount = async ({ withRun = false } = {}) => {
  await act(() =>
    render(
      <NavContext.Provider value={nav}>
        <TopBar onHelp={() => {}} />
        {withRun && <Run />}
      </NavContext.Provider>,
      root
    )
  );
};

beforeEach(() => {
  const saved = new Map();
  rows = [];
  vi.stubGlobal("document", {
    createElementNS: (_, name) => new Node(1, name),
    createElement: (name) => new Node(1, name),
    createTextNode: (data) => new Node(3, "", data),
    querySelector: (sel) => (sel.includes(".res__main") ? rows[0] ?? null : null),
    querySelectorAll: (sel) => (sel.includes(".res__main") ? rows : []),
  });
  vi.stubGlobal("window", {
    location: { search: "", pathname: "/" },
    history: { state: null, replaceState() {} },
  });
  vi.stubGlobal("localStorage", {
    getItem: (k) => saved.get(k) ?? null,
    setItem: (k, v) => saved.set(k, v),
    removeItem: (k) => saved.delete(k),
  });
  vi.stubGlobal("fetch", () => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
  nav = { tab: "home", settings: false, pageOf: () => null, goTab: vi.fn(), back: vi.fn() };
  searchDraft.set("");
  searchSuggestions.set([]);
  takeSearch();
  root = new Node(1, "div");
});

afterEach(async () => {
  await act(() => render(null, root));
  vi.unstubAllGlobals();
});

describe("sugerencias de la barra de PC", () => {
  it("no pinta ninguna opcion sin escribir, aunque ya haya sugerencias", async () => {
    await mount();
    expect(options()).toHaveLength(0);
    await suggest();
    expect(options()).toHaveLength(0);
  });

  it("al escribir pinta las sugerencias reales", async () => {
    await mount();
    await type("ros");
    await suggest();
    expect(options()).toHaveLength(2);
    expect(root.find((n) => n.data === "Bizcochito")).toHaveLength(1);
  });

  it("Enter cierra la lista y las que llegan despues no la reabren", async () => {
    await mount();
    await type("ros");
    await suggest();
    await enter();
    expect(options()).toHaveLength(0);
    await suggest([...SONGS, { kind: "artist", id: "3", title: "ROSALÍA" }]);
    expect(options()).toHaveLength(0);
  });

  it("perder el foco la cierra", async () => {
    await mount();
    await type("ros");
    await suggest();
    await fire(input(), "focusout");
    expect(options()).toHaveLength(0);
  });

  it("pulsar la lista (tambien su barra de scroll) no quita el foco", async () => {
    await mount();
    await type("ros");
    await suggest();
    const list = root.find((n) => n.attrs.role === "listbox")[0];
    const e = await fire(list, "mousedown");
    expect(e.defaultPrevented).toBe(true);
  });

  it.each([
    ["con un clic", () => fire(options()[1], "click")],
    ["con flecha y Enter", async () => {
      await key("ArrowDown");
      await key("Enter");
    }],
  ])("elegir %s la cierra, aunque cambie el texto", async (_, choose) => {
    await mount();
    await type("ros");
    await suggest();
    await choose();
    expect(searchDraft.get()).not.toBe("ros");
    expect(options()).toHaveLength(0);
    await suggest([SONGS[0]]);
    expect(options()).toHaveLength(0);
  });

  it("Escape la cierra y volver a escribir la abre", async () => {
    await mount();
    await type("ros");
    await suggest();
    await key("Escape");
    await suggest([SONGS[0]]);
    expect(options()).toHaveLength(0);
    await type("rosa");
    expect(options()).toHaveLength(1);
  });
});

describe("flecha abajo", () => {
  it("tras buscar enfoca la primera fila a la vista, sin pasar por Escape", async () => {
    rows = [fakeRow(false), fakeRow(true), fakeRow(true)];
    await mount();
    await type("ros");
    await suggest();
    await enter();
    await suggest([SONGS[0]]);
    const e = await key("ArrowDown");
    expect(rows[1].focus).toHaveBeenCalled();
    expect(rows[0].focus).not.toHaveBeenCalled();
    expect(rows[2].focus).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(true);
  });

  it("con la lista abierta se mueve por las sugerencias", async () => {
    rows = [fakeRow(true)];
    await mount();
    await type("ros");
    await suggest();
    await key("ArrowDown");
    expect(input().attrs["aria-activedescendant"]).toBe("topbar-combo-opt-0");
    expect(rows[0].focus).not.toHaveBeenCalled();
  });
});

describe("cuando cambia de vista", () => {
  it("enfocar no navega", async () => {
    await mount();
    await fire(input(), "focus");
    await fire(input(), "focusin");
    expect(nav.goTab).not.toHaveBeenCalled();
  });

  it("escribir lleva a Buscar", async () => {
    await mount();
    await type("r");
    expect(nav.goTab).toHaveBeenCalledWith("search");
  });

  it("borrar el texto no navega", async () => {
    searchDraft.set("ros");
    await mount();
    await type("");
    expect(nav.goTab).not.toHaveBeenCalled();
  });

  it("Enter lleva a Buscar", async () => {
    searchDraft.set("ros");
    await mount();
    await enter();
    expect(nav.goTab).toHaveBeenCalledWith("search");
  });
});

describe("busquedas recientes desde la barra de PC", () => {
  it("Enter guarda la busqueda", async () => {
    await mount({ withRun: true });
    await type("despechá");
    await enter();
    await flush();
    expect(readRecent()).toEqual([{ text: "despechá", mode: "matched" }]);
  });

  it("elegir una sugerencia guarda la busqueda", async () => {
    await mount({ withRun: true });
    await type("ros");
    await suggest();
    await fire(options()[1], "click");
    await flush();
    expect(readRecent()).toEqual([{ text: "Bizcochito", mode: "matched" }]);
  });

  it("un pedido hecho antes de montar Buscar tambien se guarda, con el modo que se usa", async () => {
    await mount();
    await type("https://youtu.be/abc123");
    await enter();
    await mount({ withRun: true });
    await flush();
    expect(readRecent()).toEqual([{ text: "https://youtu.be/abc123", mode: "ytdlp" }]);
  });
});
