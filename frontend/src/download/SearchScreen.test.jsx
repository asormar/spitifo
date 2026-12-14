import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SearchScreen from "./SearchScreen.jsx";
import TopBar from "../app/TopBar.jsx";
import { NavContext } from "../app/useNav.js";
import { searchBusy, searchDraft, searchSuggestions } from "./searchDraft.js";
import { requestSearch, takeSearch } from "./searchRequest.js";
import { pastedLink } from "./pasteLink.js";
import { DOWN, OFFLINE, SEARCH_FAIL, SHELF_FAIL } from "./searchNotices.js";
import { readRecent } from "./recentSearches.js";
import { TOO_LONG } from "./searchNotices.js";
import { netFail } from "../shared/online.js";

const view = vi.hoisted(() => ({ pc: false, downloads: null }));

vi.mock("../shared/viewport.js", () => ({ usePc: () => view.pc, isPc: () => view.pc }));
vi.mock("../listen/ListenProvider.jsx", () => ({ useListen: () => ({ ctx: {} }) }));
vi.mock("../listen/Notice.jsx", () => ({ useShow: () => () => {} }));
vi.mock("../app/ChromeButtons.jsx", () => ({ default: () => null }));
vi.mock("./useDownloads.js", () => ({ default: () => view.downloads }));
vi.mock("./useLibraryHits.js", () => ({ default: () => null }));
vi.mock("./useSuggestions.js", () => ({ default: () => ({ suggestions: [] }) }));
vi.mock("./AlbumShelf.jsx", () => ({
  default: ({ albums }) => albums.map((a) => <i key={a.id} data-album={a.title}>{a.title}</i>),
  AlbumShelfSkeleton: () => null }));
vi.mock("./BestResult.jsx", () => ({ default: () => null, BestResultSkeleton: () => null }));
vi.mock("./Ficha.jsx", () => ({ default: () => null }));
vi.mock("./Idle.jsx", () => ({ default: () => null }));
vi.mock("./LibraryHits.jsx", () => ({ default: () => null }));
vi.mock("./RecentSearches.jsx", () => ({ default: () => null }));
vi.mock("./SourceLegend.jsx", () => ({ default: () => null }));
vi.mock("./ResultRow.jsx", () => ({ ResultRow: ({ t }) => <li data-row="">{t.title}</li>, Skeleton: () => null }));
vi.mock("./ResultMenu.jsx", () => ({ MenuSurface: () => null }));
vi.mock("../shared/Sheet.jsx", () => ({
  default: ({ children, title }) => <div role="dialog" aria-label={title}>{children}</div>,
  SheetBar: ({ title, onClose }) => (
    <div>
      <h2>{title}</h2>
      <button type="button" aria-label="Cerrar" onClick={onClose}>Cerrar</button>
    </div>
  ),
}));
vi.mock("./ResolutionMenu.jsx", () => ({ default: () => null }));
vi.mock("./ShowGroup.jsx", () => ({ default: () => null }));

const NOTE = "Enlace de YouTube detectado · listo para buscar";
const LINK = "https://youtu.be/dQw4w9WgXcQ";

/* Sin jsdom: lo minimo que Preact toca para montar la pantalla y disparar sus
   eventos (el mismo que TopBar.test). */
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
  select() { this.selected = true; }
  getBoundingClientRect() { return { top: 100, bottom: 120 }; }
  get text() { return this.nodeType === 3 ? this.data : this.childNodes.map((n) => n.text).join(""); }
  find(test) {
    const own = test(this) ? [this] : [];
    return own.concat(...this.childNodes.map((n) => n.find(test)));
  }
}

let root;
let calls;
let api;

const fire = (node, name, props = {}) => {
  const type = Object.keys(node.on).find((t) => t.toLowerCase() === name);
  if (!type) throw new Error(`sin oyente de ${name}`);
  const e = {
    type, target: node, currentTarget: node, defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() {},
    ...props,
  };
  return act(() => node.on[type].call(node, e)).then?.(() => e) ?? e;
};

const flush = async () => {
  for (let i = 0; i < 4; i++) await act(() => new Promise((r) => setTimeout(r, 0)));
};
const input = () => root.find((n) => n.localName === "input")[0];
const form = () => root.find((n) => n.localName === "form")[0];
const buttons = (label) => root.find((n) => n.localName === "button" && n.text.trim() === label);
const lives = () => root.find((n) => (n.attrs.role === "status" || n.attrs["aria-live"]) && n.text.includes(NOTE));
const shows = (text) => root.text.split(text).length - 1;
const type = async (text) => {
  input().value = text;
  await fire(input(), "input");
};
/* Como el navegador: si nadie cancela el pegado, el texto reemplaza lo
   seleccionado (o entra al final, donde esta el cursor) y llega el input. */
const paste = async (text) => {
  const field = input();
  field.selected = false;
  const e = await fire(field, "paste", { clipboardData: { getData: () => text } });
  if (!e.defaultPrevented) await type((field.selected ? "" : field.value || "") + text.replaceAll("\n", ""));
  return e;
};
const screen = () => root.find((n) => String(n.attrs.class || "").split(" ").includes("sscr"))[0];
const search = async (text) => {
  await type(text);
  await fire(form(), "submit");
  await flush();
};
const asked = (path) => calls.filter((u) => u.pathname === path);

const json = (body, ok = true) =>
  Promise.resolve({ ok, headers: { get: () => "application/json" }, json: () => Promise.resolve(body) });
const down = () => Promise.reject(new TypeError("Failed to fetch"));
const SONG = { source: "itunes", source_id: "1", title: "Creep", artist: "Radiohead", extra: {} };

const mount = async ({ pc = false, topbar = false, health = null, files = [], active = true } = {}) => {
  view.pc = pc;
  let page = null;
  let shown = active;
  /* Solo la hoja «Filtros» entra de verdad en la pila: el resto de llamadas
     se espian, como antes. */
  let stack = [];
  const nav = {
    tab: "search", settings: false, pageOf: () => page, stackOf: () => stack, getStack: () => stack,
    goTab: vi.fn(),
    back: vi.fn(() => {
      stack = stack.slice(0, -1);
      return nav.show({ active: shown, over: page });
    }),
    open: vi.fn((v) => {
      if (v.type !== "filters") return;
      stack = [...stack, v];
      return nav.show({ active: shown, over: page });
    }),
  };
  /* Cambiar de pestana (o abrir una pagina encima) sin desmontar Buscar. */
  nav.show = async ({ active = true, over = null } = {}) => {
    page = over;
    shown = active;
    await act(() =>
      render(
        <NavContext.Provider value={{ ...nav }}>
          {topbar && <TopBar onHelp={() => {}} />}
          <SearchScreen active={active} health={health} files={files} />
        </NavContext.Provider>,
        root
      )
    );
  };
  await nav.show({ active });
  return nav;
};

beforeEach(() => {
  vi.stubGlobal("document", {
    body: {},
    createElementNS: (_, name) => new Node(1, name),
    createElement: (name) => new Node(1, name),
    createTextNode: (data) => new Node(3, "", data),
    querySelector: () => null,
    querySelectorAll: () => [],
  });
  vi.stubGlobal("window", {
    location: { search: "", pathname: "/" },
    history: { state: null, replaceState() {} },
    innerHeight: 800,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
  });
  vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "" }));
  vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal("navigator", { onLine: true });
  calls = [];
  api = {};
  vi.stubGlobal("fetch", (url) => {
    const u = new URL(url, "http://x");
    calls.push(u);
    const path = u.pathname.replace(/^\/api/, "");
    u.pathname = path;
    return (api[path] || (() => json({ results: [], albums: [], artists: [] })))(u);
  });
  view.downloads = { notice: null, busyIds: new Set(), downloadedIds: new Set(), clearNotice() {}, onDownload() {} };
  searchDraft.set("");
  searchSuggestions.set([]);
  searchBusy.set(false);
  takeSearch();
  root = new Node(1, "div");
});

afterEach(async () => {
  await act(() => render(null, root));
  vi.unstubAllGlobals();
  pastedLink.set("");
});

describe("un solo «Reintentar» en cada estado de error", () => {
  const found = () => json({ results: [SONG], catalog: "match" });

  it.each([
    ["spitifo no responde", true, down, "spitifo no responde."],
    ["YouTube caido", true, () => json({ detail: "YouTube no responde" }, false), "No se pudo buscar."],
    ["iTunes caido (canciones)", true, () => json({ detail: "iTunes no responde" }, false), "No se pudo buscar."],
  ])("%s: un boton, y repite la busqueda", async (_, onLine, fail, message) => {
    navigator.onLine = onLine;
    api["/search"] = fail;
    await mount();
    await search("creep");
    expect(shows(message)).toBe(1);
    expect(buttons("Reintentar")).toHaveLength(1);

    api["/search"] = found;
    await fire(buttons("Reintentar")[0], "click");
    await flush();
    expect(asked("/search")).toHaveLength(2);
    expect(asked("/search")[1].searchParams.get("q")).toBe("creep");
    expect(buttons("Reintentar")).toHaveLength(0);
  });

  it("sin red: la franja, que no se tiene la cancion y un «Reintentar» que repite la busqueda", async () => {
    navigator.onLine = false;
    api["/search"] = down;
    await mount();
    await search("creep");
    expect(shows(OFFLINE)).toBe(1);
    expect(shows("Sin conexión")).toBe(1);
    expect(shows(DOWN)).toBe(0);
    expect(shows("No la tienes descargada: «creep»")).toBe(1);
    navigator.onLine = true;
    api["/search"] = found;
    await fire(buttons("Reintentar")[0], "click");
    await flush();
    expect(root.find((n) => n.attrs["data-row"] !== undefined)).toHaveLength(1);
    expect(shows("No la tienes descargada")).toBe(0);
  });

  it("sin red no deja en pantalla los resultados de la busqueda anterior", async () => {
    api["/search"] = found;
    await mount();
    await search("creep");
    navigator.onLine = false;
    api["/search"] = down;
    await search("otra cosa");
    expect(root.find((n) => n.attrs["data-row"] !== undefined)).toHaveLength(0);
    expect(shows("No la tienes descargada: «otra cosa»")).toBe(1);
  });

  it.each([
    ["422: el texto es demasiado largo, y repetirlo no sirve", 422, TOO_LONG, 0],
    ["500: el fallo no es de tu conexion", 500, SEARCH_FAIL, 1],
  ])("%s", async (_, status, message, retries) => {
    api["/search"] = () => Promise.resolve({
      ok: false, status, headers: { get: () => "application/json" }, json: () => Promise.resolve({ detail: "x" }),
    });
    await mount();
    await search("creep");
    expect(shows(message)).toBe(1);
    expect(message).not.toMatch(/comprueba la conexión/i);
    expect(buttons("Reintentar")).toHaveLength(retries);
  });

  it("solo va a recientes la busqueda que encuentra algo", async () => {
    const kept = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, v), removeItem: (k) => kept.delete(k),
    });
    await mount();
    await search("zzzz");
    api["/search"] = down;
    await search("sin servidor");
    api["/search"] = found;
    await search("creep");
    expect(readRecent().map((r) => r.text)).toEqual(["creep"]);
  });

  /* X60: en Windows con adaptadores virtuales navigator.onLine sigue en true
     sin internet. El backend local contesta 502 (iTunes no llega); el chequeo
     /api/net dice si es falta de red. */
  const unreachable = () => Promise.resolve({
    ok: false, status: 502, headers: { get: () => "application/json" },
    json: () => Promise.resolve({ detail: "cloud storage unreachable", code: "storage_unreachable" }),
  });

  it("sin internet con navigator.onLine en true: sale la franja de sin conexión", async () => {
    navigator.onLine = true;
    api["/search"] = unreachable;
    api["/net"] = () => json({ online: false });
    await mount();
    await search("creep");
    expect(asked("/net")).toHaveLength(1);
    expect(shows(OFFLINE)).toBe(1);
    expect(shows(SEARCH_FAIL)).toBe(0);
    expect(shows(DOWN)).toBe(0);
    expect(buttons("Reintentar")).toHaveLength(1);

    /* Vuelve la red: el store se limpia (y no se arrastra a otras pruebas). */
    api["/net"] = () => json({ online: true });
    await act(() => netFail());
    await flush();
    expect(shows(OFFLINE)).toBe(0);
  });

  it("con internet, el mismo 502 sigue siendo el error de buscar", async () => {
    api["/search"] = unreachable;
    api["/net"] = () => json({ online: true });
    await mount();
    await search("creep");
    expect(asked("/net")).toHaveLength(1);
    expect(shows(SEARCH_FAIL)).toBe(1);
    expect(shows(OFFLINE)).toBe(0);
  });

  it("una busqueda que va bien no pregunta por la red", async () => {
    api["/search"] = found;
    await mount();
    await search("creep");
    expect(asked("/net")).toHaveLength(0);
  });

  it("YouTube apagado: la opcion de Fuentes dice lo mismo que el resto de la app", async () => {
    api["/search"] = found;
    await mount({ health: { sources: [] } });
    await search("creep");
    await fire(buttons("Filtros")[0], "click");
    expect(root.find((n) => n.attrs.title === "YouTube no está disponible aquí.")).toHaveLength(1);
  });

  it.each([
    ["otro texto a medias", "mu"],
    ["un enlace pegado despues", LINK],
  ])("con %s en el campo, repite la busqueda que fallo", async (_, later) => {
    api["/search"] = down;
    await mount();
    await search("muse");
    await type(later);

    api["/search"] = found;
    await fire(buttons("Reintentar")[0], "click");
    await flush();
    expect(asked("/search")[1].searchParams.get("q")).toBe("muse");
    expect(asked("/search")[1].searchParams.get("mode")).toBe(asked("/search")[0].searchParams.get("mode"));
    expect(input().value).toBe(later);
  });

  it("iTunes caido con 200 y failed: sale el aviso de estantes que ya existe", async () => {
    api["/search"] = found;
    api["/albums/search"] = () => json({ albums: [], failed: true });
    api["/artists/search"] = () => json({ results: [] });
    await mount();
    await search("creep");

    expect(shows(SHELF_FAIL)).toBe(1);
    expect(buttons("Reintentar")).toHaveLength(1);
  });

  it("iTunes caido (artistas y albumes): un boton, y repite solo los estantes", async () => {
    api["/search"] = found;
    api["/albums/search"] = () => json({}, false);
    api["/artists/search"] = () => json({}, false);
    await mount();
    await search("creep");
    expect(buttons("Reintentar")).toHaveLength(1);

    delete api["/albums/search"];
    delete api["/artists/search"];
    await fire(buttons("Reintentar")[0], "click");
    await flush();
    expect(asked("/albums/search")).toHaveLength(2);
    expect(asked("/search")).toHaveLength(1);
    expect(buttons("Reintentar")).toHaveLength(0);
  });
});

describe("filtros de resultados", () => {
  const rows = () => root.find((n) => n.attrs["data-row"] !== undefined).map((n) => n.text);
  const chips = (label) =>
    root.find((n) => n.attrs["aria-label"] === label)[0].find((n) => n.localName === "button");
  /* El chip se lee «YouTube1»: rotulo y recuento. */
  const chip = (text) => chips("Filtrar por fuente").find((n) => n.text === text);
  const pressed = () =>
    chips("Filtrar por fuente").filter((n) => n.attrs["aria-pressed"] === "true").map((n) => n.text);
  const live = { source: "ytdlp", source_id: "2", title: "Directo", extra: { is_live: true } };

  beforeEach(async () => {
    api["/search"] = () => json({ results: [SONG, live], catalog: "match" });
    navF = await mount();
    await search("creep");
  });
  let navF;

  /* La fuente vive en la hoja de filtros: primero se abre con «Filtros». */
  const openFilters = async () => {
    await fire(buttons("Filtros")[0], "click");
    await flush();
  };

  it("la hoja «Filtros» entra en la pila y se cierra con atras (Escape, Android)", async () => {
    await openFilters();
    expect(navF.open).toHaveBeenCalledWith({ type: "filters" });
    expect(buttons("Quitar filtros")).toHaveLength(1);
    await act(() => navF.back());
    expect(buttons("Quitar filtros")).toHaveLength(0);
  });

  it.each([
    ["tocando «Todas»", "Todas2"],
    ["tocando otra vez la fuente elegida", "YouTube1"],
  ])("%s vuelven todas las fuentes", async (_, back) => {
    await openFilters();
    expect(pressed()).toEqual(["Todas2"]);
    await fire(chip("YouTube1"), "click");
    expect(pressed()).toEqual(["YouTube1"]);
    expect(rows()).toEqual(["Directo"]);

    await fire(chip(back), "click");
    expect(pressed()).toEqual(["Todas2"]);
    expect(rows()).toEqual(["Creep", "Directo"]);
  });

  it("otra fuente sustituye a la elegida, y «Todas» repetida se queda", async () => {
    await openFilters();
    await fire(chip("YouTube1"), "click");
    await fire(chip("iTunes1"), "click");
    expect(pressed()).toEqual(["iTunes1"]);
    expect(rows()).toEqual(["Creep"]);
    await fire(chip("Todas2"), "click");
    await fire(chip("Todas2"), "click");
    expect(pressed()).toEqual(["Todas2"]);
  });

  it("un directo cuenta como canción y no hay chip «En vivo»", () => {
    expect(buttons("Filtros")).toHaveLength(1);
    expect(chips("Filtrar por tipo").map((n) => n.text))
      .toEqual(["Todo2", "Canciones2", "Álbumes0", "Artistas0"]);
  });

  it("el titulo y el recuento siguen al filtro, y cada album sale una vez", async () => {
    api["/artists/search"] = () => json({ results: [{ id: 1, name: "Radiohead" }, { id: 2, name: "Creep" }] });
    api["/albums/search"] = () => json({ albums: [{ id: 9, title: "Pablo Honey", artist: "Radiohead" }] });
    await search("creep");
    const heads = () => root.find((n) => n.localName === "h2").map((n) => n.text);
    const byType = (text) => chips("Filtrar por tipo").find((n) => n.text.startsWith(text));
    expect(heads()).toEqual(expect.arrayContaining(["Canciones", "Artistas"]));
    await fire(byType("Artistas"), "click");
    expect(heads()).not.toContain("Canciones");
    expect(root.find((n) => n.attrs["aria-labelledby"] === "ar-h")[0].text).toContain("Artistas2");
    expect(shows("resultados")).toBe(0);
    await fire(byType("Álbumes"), "click");
    expect(heads()).not.toContain("Canciones");
    expect(heads()).not.toContain("Artistas");
    expect(root.find((n) => n.attrs["data-album"] === "Pablo Honey")).toHaveLength(1);
    expect(shows("Pablo Honey")).toBe(1);
    expect(heads()).not.toContain("Mejor resultado");
  });

  it("«Quitar filtros» restablece la fuente y «Ver resultados» cierra la hoja", async () => {
    await openFilters();
    expect(root.text).toContain("Dónde buscar");
    expect(root.text).toContain("Solo canciones enteras");
    expect(buttons("Ver 2 resultados")).toHaveLength(1);
    await fire(chip("YouTube1"), "click");
    expect(rows()).toEqual(["Directo"]);
    await fire(buttons("Quitar filtros")[0], "click");
    expect(pressed()).toEqual(["Todas2"]);
    expect(rows()).toEqual(["Creep", "Directo"]);
    await fire(buttons("Ver 2 resultados")[0], "click");
    expect(buttons("Ver 2 resultados")).toHaveLength(0);
  });

  it("al salir de Buscar la URL deja de llevar q= y el campo conserva el texto", async () => {
    const replace = vi.spyOn(window.history, "replaceState");
    window.location.search = "?view=search&mode=matched&q=creep";
    const nav = await mount();
    await flush();
    await nav.show({ active: false });
    const last = replace.mock.calls.at(-1)?.[2] || "";
    expect(last).not.toContain("q=");
    expect(last).toContain("mode=matched");
    await nav.show({ active: true });
    expect(input().value).toBe("creep");
  });
});

describe("«¿Quizás querías…?» cuando no hay resultados", () => {
  const files = [{ title: "Mesmerizer", artist: "Satsuki" }];
  const empty = (catalog) => () => json({ results: [], catalog });

  it.each([
    ["Musica, errata fuera del catalogo", "none", null],
    ["Musica sin dato de catalogo", undefined, null],
    ["Musica con YouTube apagado", "none", { sources: [] }],
  ])("%s: sale una vez y busca la correccion", async (_, catalog, health) => {
    api["/search"] = empty(catalog);
    await mount({ files, health });
    await search("Mesmeriser");
    expect(shows("¿Quizás querías…?")).toBe(1);

    await fire(buttons("Mesmerizer")[0], "click");
    await flush();
    expect(asked("/search")[1].searchParams.get("q")).toBe("Mesmerizer");
  });

  it("fuera de Musica sigue saliendo una vez", async () => {
    window.location.search = "?q=Mesmeriser&mode=ytdlp";
    api["/search"] = empty(undefined);
    await mount({ files });
    await flush();
    expect(shows("¿Quizás querías…?")).toBe(1);
  });

  it("sin nada parecido en la biblioteca no se ofrece", async () => {
    api["/search"] = empty("none");
    await mount({ files });
    await search("zzzzzzzz");
    expect(shows("No está en el catálogo")).toBe(1);
    expect(shows("¿Quizás querías…?")).toBe(0);
  });

  it("con resultados debiles no se ofrece", async () => {
    api["/search"] = () => json({ results: [SONG], catalog: "weak" });
    await mount({ files });
    await search("Mesmeriser");
    expect(shows("¿Quizás querías…?")).toBe(0);
  });
});

describe.each([
  ["telefono", {}],
  ["PC", { pc: true, topbar: true }],
])("aviso de enlace pegado en %s", (_, layout) => {
  it("hay un solo campo y su region viva esta vacia antes de pegar", async () => {
    await mount(layout);
    expect(root.find((n) => n.localName === "input")).toHaveLength(1);
    expect(shows(NOTE)).toBe(0);
  });

  it("el aviso se pinta dentro de la pantalla de Buscar", async () => {
    await mount(layout);
    await paste(LINK);
    expect(screen().text).toContain(NOTE);
    expect(shows(NOTE)).toBe(1);
  });

  it("salir de Buscar lo quita, y volver no lo devuelve", async () => {
    const nav = await mount(layout);
    await paste(LINK);
    expect(shows(NOTE)).toBe(1);
    await nav.show({ active: false });
    expect(shows(NOTE)).toBe(0);
    await nav.show();
    expect(shows(NOTE)).toBe(0);
  });

  it("abrir una pagina encima de Buscar tambien", async () => {
    const nav = await mount(layout);
    await paste(LINK);
    await nav.show({ over: { type: "itunesartist" } });
    expect(shows(NOTE)).toBe(0);
    await nav.show();
    expect(shows(NOTE)).toBe(0);
  });

  it("borrar el campo lo quita", async () => {
    await mount(layout);
    await paste(LINK);
    await fire(root.find((n) => n.localName === "button" && n.attrs["aria-label"] === "Borrar")[0], "click");
    expect(shows(NOTE)).toBe(0);
  });

  it("pegar un enlace lo pone en el campo y avisa una sola vez, sin buscar", async () => {
    await mount(layout);
    const before = root.find((n) => n.attrs.role === "status");
    const e = await paste(`  ${LINK}\n`);
    expect(e.defaultPrevented).toBe(false);
    expect(searchDraft.get().trim()).toBe(LINK);
    expect(shows(NOTE)).toBe(1);
    expect(lives()).toHaveLength(1);
    /* La region ya estaba montada: por eso el lector la anuncia. */
    expect(before).toContain(lives()[0]);
    expect(asked("/search")).toHaveLength(0);
  });

  it.each([
    ["un texto cualquiera", "bohemian rhapsody"],
    ["un enlace dentro de una frase", `mira ${LINK} que bueno`],
    ["una direccion sin video", "youtube.com"],
  ])("pegar %s se queda como estaba", async (_name, text) => {
    await mount(layout);
    const e = await paste(text);
    expect(e.defaultPrevented).toBe(false);
    expect(shows(NOTE)).toBe(0);
  });

  it("cambiar el texto lo quita, y volver a escribirlo no lo devuelve", async () => {
    await mount(layout);
    await paste(LINK);
    expect(shows(NOTE)).toBe(1);
    await type(`${LINK}x`);
    expect(shows(NOTE)).toBe(0);
    await type(LINK);
    expect(shows(NOTE)).toBe(0);
  });

  it("un texto puesto por la app tambien lo quita para siempre", async () => {
    await mount(layout);
    await paste(LINK);
    expect(shows(NOTE)).toBe(1);
    await act(() => searchDraft.set("Pop"));
    await act(() => searchDraft.set(LINK));
    expect(shows(NOTE)).toBe(0);
  });

  it("buscar lo quita", async () => {
    await mount(layout);
    await paste(LINK);
    expect(shows(NOTE)).toBe(1);
    await fire(form(), "submit");
    await flush();
    expect(shows(NOTE)).toBe(0);
    expect(asked("/search")[0].searchParams.get("q")).toBe(LINK);
  });

  it("una busqueda del mismo enlace pedida desde otra parte tambien", async () => {
    await mount(layout);
    await paste(LINK);
    expect(shows(NOTE)).toBe(1);
    await act(() => requestSearch(LINK));
    await flush();
    expect(shows(NOTE)).toBe(0);
  });
});

it("pegar en la barra de PC lleva a Buscar en su raiz", async () => {
  const nav = await mount({ pc: true, topbar: true });
  await paste(LINK);
  expect(nav.goTab).toHaveBeenCalledWith("search", { root: true });
});

it("pegado desde otra pestana, el aviso sale al llegar a Buscar", async () => {
  const nav = await mount({ pc: true, topbar: true, active: false });
  await paste(LINK);
  expect(shows(NOTE)).toBe(0);
  await nav.show();
  expect(shows(NOTE)).toBe(1);
});

/* El deshacer es del navegador: basta con no cancelar su pegado. */
it("en PC pegar con texto escrito es el pegado de siempre del campo", async () => {
  await mount({ pc: true, topbar: true });
  await type("radiohead ");
  const e = await paste(LINK);
  expect(e.defaultPrevented).toBe(false);
  expect(input().selected).toBe(false);
  expect(searchDraft.get()).toBe(`radiohead ${LINK}`);
  expect(shows(NOTE)).toBe(0);
});

it("en el telefono el enlace reemplaza lo escrito sin cancelar el pegado", async () => {
  await mount();
  await type("radiohead ");
  const e = await paste(LINK);
  expect(e.defaultPrevented).toBe(false);
  expect(searchDraft.get()).toBe(LINK);
  expect(shows(NOTE)).toBe(1);
});
