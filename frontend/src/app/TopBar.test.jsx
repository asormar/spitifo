import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import TopBar from "./TopBar.jsx";
import { NavContext } from "./useNav.js";
import { searchDraft, searchSuggestions, useSearchDraft } from "../download/searchDraft.js";
import { requestSearch, takeSearch } from "../download/searchRequest.js";
import { readRecent } from "../download/recentSearches.js";
import useSearchRun from "../download/useSearchRun.js";
import useSuggestions from "../download/useSuggestions.js";
import { SUGGEST_MS } from "../download/suggestions.js";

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

/* El hook que en la app monta Buscar: pide y publica lo que pinta la barra. */
function Suggest() {
  const [q] = useSearchDraft();
  useSuggestions({ q });
  return null;
}

const mount = async ({ withRun = false, withSuggest = false } = {}) => {
  await act(() =>
    render(
      <NavContext.Provider value={nav}>
        <TopBar onHelp={() => {}} />
        {withRun && <Run />}
        {withSuggest && <Suggest />}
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

/* T92.4: en la raíz de Tu biblioteca el buscador de encima sobra (ya está el
   de la página); en una página abierta desde ahí, o con Ajustes, vuelve. */
describe("sin buscador en la raíz de Tu biblioteca", () => {
  const fields = () => root.find((n) => n.localName === "input");

  it("en la raíz no hay campo, pero sí los botones de atajos y tema", async () => {
    nav = { tab: "library", settings: false, pageOf: () => null, goTab: vi.fn(), back: vi.fn() };
    await mount();
    expect(fields()).toHaveLength(0);
    expect(root.find((n) => n.attrs["aria-label"] === "Ver atajos de teclado")).toHaveLength(1);
    expect(root.find((n) => n.attrs["aria-label"]?.startsWith("Cambiar al tema"))).toHaveLength(1);
  });

  it("en un álbum abierto desde Tu biblioteca el campo vuelve", async () => {
    nav = { tab: "library", settings: false, pageOf: () => ({ type: "album" }), goTab: vi.fn(), back: vi.fn() };
    await mount();
    expect(fields()).toHaveLength(1);
  });

  it("con Ajustes abierto el campo vuelve", async () => {
    nav = { tab: "library", settings: "settings", pageOf: () => null, goTab: vi.fn(), back: vi.fn() };
    await mount();
    expect(fields()).toHaveLength(1);
  });
});

describe("cuando cambia de vista", () => {
  it("enfocar no navega", async () => {
    await mount();
    await fire(input(), "focus");
    await fire(input(), "focusin");
    expect(nav.goTab).not.toHaveBeenCalled();
  });

  it("escribir lleva a Buscar en su raiz", async () => {
    await mount();
    await type("r");
    expect(nav.goTab).toHaveBeenCalledWith("search", { root: true });
  });

  it("elegir una sugerencia tambien", async () => {
    await mount();
    await type("ros");
    await suggest();
    nav.goTab.mockClear();
    await fire(options()[1], "click");
    expect(nav.goTab.mock.calls).toEqual([["search", { root: true }]]);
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
    expect(nav.goTab).toHaveBeenCalledWith("search", { root: true });
  });
});

describe("busquedas recientes desde la barra de PC", () => {
  /* Solo se guarda la busqueda que encuentra algo. */
  beforeEach(() => {
    vi.stubGlobal("fetch", (url) => Promise.resolve({
      ok: true,
      headers: { get: () => "application/json" },
      json: () => Promise.resolve(String(url).includes("/api/search") ? { results: [{ source: "itunes", source_id: "1", title: "x", extra: {} }] } : {}),
    }));
  });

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

  it("lo escrito antes de montar Buscar tambien se guarda, con el modo que se usa", async () => {
    await mount();
    await type("https://youtu.be/abc123");
    await enter();
    await mount({ withRun: true });
    await flush();
    expect(readRecent()).toEqual([{ text: "https://youtu.be/abc123", mode: "ytdlp" }]);
  });

  it("un pedido sin marca (un genero, un artista) busca pero no se guarda", async () => {
    await mount({ withRun: true });
    await act(() => requestSearch("Rock"));
    await flush();
    expect(searchDraft.get()).toBe("Rock");
    expect(readRecent()).toEqual([]);
  });

  it("un pedido sin marca hecho antes de montar Buscar tampoco se guarda", async () => {
    await mount();
    await act(() => requestSearch("Jazz"));
    await mount({ withRun: true });
    await flush();
    expect(searchDraft.get()).toBe("Jazz");
    expect(readRecent()).toEqual([]);
  });
});

describe("peticiones de sugerencias", () => {
  let asked;
  let answer;
  const remote = (q) => ({ suggestions: [{ kind: "song", id: q, title: `sobre ${q}`, source: "itunes" }] });
  const wait = (ms) => act(() => vi.advanceTimersByTimeAsync(ms));
  const pause = () => wait(SUGGEST_MS + 20);
  const titles = () => searchSuggestions.get().map((s) => s.title);
  const blur = () => fire(input(), "focusout");

  beforeEach(() => {
    vi.useFakeTimers();
    asked = [];
    answer = remote;
    vi.stubGlobal("fetch", (url) => {
      const q = new URL(url, "http://x").searchParams.get("q");
      asked.push(q);
      return Promise.resolve({ ok: true, json: () => Promise.resolve(answer(q)) });
    });
  });
  afterEach(() => vi.useRealTimers());

  it("teclear a ritmo normal hace una sola peticion", async () => {
    await mount({ withSuggest: true });
    for (const text of ["bo", "boh", "bohe", "bohem"]) {
      await type(text);
      await wait(300);
    }
    await pause();
    expect(asked).toEqual(["bohem"]);
  });

  it("un texto puesto por la app (URL, pedido de otra pantalla) no pide nada", async () => {
    searchDraft.set("desde la url");
    await mount({ withSuggest: true });
    await pause();
    await act(() => searchDraft.set("Pop"));
    await pause();
    expect(asked).toEqual([]);
  });

  it("volver desde la app a un texto ya escrito tampoco pide", async () => {
    await mount({ withSuggest: true });
    await type("indie");
    await blur();
    await act(() => searchDraft.set("Pop"));
    await act(() => searchDraft.set("indie"));
    await pause();
    expect(asked).toEqual([]);
  });

  it("elegir una sugerencia no pide las del texto elegido", async () => {
    await mount({ withSuggest: true });
    await type("elig");
    await pause();
    await fire(options()[0], "click");
    await pause();
    expect(asked).toEqual(["elig"]);
  });

  it.each([
    ["Enter", () => enter()],
    ["Escape", async () => {
      await suggest();
      await key("Escape");
    }],
    ["perder el foco", () => blur()],
  ])("%s antes de la espera cancela la peticion", async (_, close) => {
    await mount({ withSuggest: true });
    await type("rapido");
    await close();
    await pause();
    expect(asked).toEqual([]);
  });

  it("pasado el cupo se queda la lista anterior, y la respuesta vacia no se recuerda", async () => {
    await mount({ withSuggest: true });
    await type("cupo");
    await pause();
    expect(titles()).toEqual(["sobre cupo"]);
    answer = () => ({ suggestions: [], throttled: true });
    await type("cupos");
    await pause();
    expect(titles()).toEqual(["sobre cupo"]);
    expect(options()).toHaveLength(1);
    answer = remote;
    await type("cupo");
    await type("cupos");
    await pause();
    expect(titles()).toEqual(["sobre cupos"]);
  });

  it("pasado el cupo, un texto distinto no ensena las sugerencias del anterior", async () => {
    await mount({ withSuggest: true });
    await type("queen");
    await pause();
    expect(titles()).toEqual(["sobre queen"]);
    answer = () => ({ suggestions: [], throttled: true });
    await type("metallica");
    await pause();
    expect(titles()).toEqual([]);
  });

  it("borrar y volver a un texto ya pedido no repite la peticion", async () => {
    await mount({ withSuggest: true });
    await type("cache");
    await pause();
    await type("cacher");
    await pause();
    await type("Cache");
    await wait(0);
    expect(titles()).toEqual(["sobre cache"]);
    await pause();
    expect(asked).toEqual(["cache", "cacher"]);
  });
});
