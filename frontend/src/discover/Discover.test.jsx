import { readFileSync } from "node:fs";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDom, tap } from "../shared/fakeDom.testkit.js";
import { decodeMap, genreIndex, normalize } from "./map.js";

const w = vi.hoisted(() => ({ page: undefined, nav: null, reco: null, map: null, online: true }));
vi.mock("../app/useNav.js", () => ({ useNav: () => w.nav }));
vi.mock("../shared/viewport.js", () => ({ usePc: () => true, isPc: () => true }));
vi.mock("../shared/online.js", () => ({ useOnline: () => w.online, isOnline: () => w.online }));
vi.mock("../listen/ListenProvider.jsx", () => ({ useListen: () => ({ model: { entries: [], index: { artists: [{}, {}] } }, ctx: {}, show() {} }) }));
vi.mock("../listen/Notice.jsx", () => ({ useShow: () => () => {} }));
vi.mock("../listen/Pages.jsx", () => ({ Back: ({ onClick }) => <i role="back" onClick={onClick} />, useFocusBack: () => {} }));
vi.mock("../listen/pageLoader.jsx", () => ({ default: ({ view }) => <i role="host">{view.type}</i>, loadPageHost: async () => {} }));
vi.mock("../made/load.jsx", () => ({ default: ({ view }) => <i role="made">{view.type}</i>, loadMadePage: async () => {} }));
vi.mock("./MapPage.jsx", () => ({ default: () => <i role="map" /> }));
vi.mock("./band.js", () => ({ drawBand: () => {} }));
vi.mock("./mapStore.js", () => ({ useMap: () => w.map, warmMap() {} }));
vi.mock("./reco.js", async (real) => ({
  ...await real(), reco: { watch: () => () => {}, onError: () => () => {}, load() {} }, useReco: (pick) => (pick ? pick(w.reco) : w.reco),
}));

import DiscoverView from "./DiscoverView.jsx";
import { constellation, nearGenres } from "./constellation.js";
import { allSpot, mapSpot, resetAll } from "./spots.js";

const data = decodeMap(JSON.parse(readFileSync(new URL("../../public/genre-map.json", import.meta.url), "utf8")));
const idx = genreIndex(data);
const find = (name) => idx.get(normalize(name)) ?? -1;
let root;
beforeEach(() => {
  Object.assign(w, {
    online: true,
    nav: { pageOf: () => w.page, open: vi.fn((v) => (w.page = v)), back: vi.fn(() => (w.page = undefined)) },
    page: undefined,
    map: { data, find, error: false, retry: vi.fn() },
    reco: { genres: [{ name: "cumbia", share: 0.2 }, { name: "dream pop", share: 0.6 }], artists: [], hidden: [], ready: true, error: false, status: {} },
  });
  const dom = fakeDom();
  dom.document.documentElement = {};
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("MutationObserver", class { observe() {} disconnect() {} });
  resetAll();
  root = dom.root;
});
afterEach(async () => {
  await act(() => render(null, root));
  vi.unstubAllGlobals();
});
const mount = async () => {
  await act(() => render(<DiscoverView />, root));
  await act(() => new Promise((r) => setTimeout(r, 0)));
};
const all = (cls) => root.find((n) => n.has(cls));
const role = (name) => root.find((n) => n.attrs.role === name);
const type = (input, value) => act(() => {
  input.blur = () => {};
  input.value = value;
  const l = input.listeners.input || input.listeners.change;
  l.fn.call(input, { type: l.type, target: input, currentTarget: input });
});
const key = (input, k) => act(() => input.listeners.keydown.fn.call(input, { type: input.listeners.keydown.type, key: k, preventDefault() {}, stopPropagation() {} }));

describe("la portada", () => {
  it("pone tus géneros por escuchas y al tocar uno abre su lista", async () => {
    await mount();
    const tiles = all("dtile");
    expect(tiles.map((t) => t.tags("b")[0].textContent)).toEqual(["Dream pop", "Cumbia"]);
    expect(root.textContent).toContain("60 % de tus escuchas");
    await act(() => tap(tiles[0]));
    expect(w.nav.open).toHaveBeenCalledWith({ type: "genre", id: "dream pop" });
  });
  it("sin escuchas ofrece seis géneros; mientras se calculan, no", async () => {
    w.reco = { ...w.reco, genres: [] };
    await mount();
    expect(root.textContent).toContain("Empieza por un género");
    expect(all("dtile")).toHaveLength(6);
    w.reco = { ...w.reco, status: { running: true } };
    await mount();
    await act(() => render(null, root));
    await mount();
    expect(root.textContent).not.toContain("Empieza por un género");
    expect(root.tags("button").some((b) => b.has("dtile"))).toBe(false);
  });
  it("si tus géneros tardan ofrece los conocidos, y no los cambia mientras miras", async () => {
    vi.useFakeTimers();
    try {
      const { genres } = w.reco;
      w.reco = { ...w.reco, genres: [], status: { running: true } };
      const paint = async (active, ms) => {
        await act(() => render(<DiscoverView active={active} />, root));
        await act(() => vi.advanceTimersByTimeAsync(ms));
      };
      await paint(true, 2000);
      expect(root.textContent).not.toContain("Empieza por un género");
      await paint(true, 1000);
      expect(root.textContent).toContain("Empieza por un género");
      w.reco = { ...w.reco, genres };
      await paint(true, 0);
      expect(root.textContent).toContain("Empieza por un género");
      await paint(false, 0);
      await paint(true, 0);
      expect(root.textContent).toContain("Tus géneros");
    } finally {
      vi.useRealTimers();
    }
  });
  it("abrir el mapa empieza sin género elegido", async () => {
    mapSpot.sel = 3;
    await mount();
    await act(() => tap(all("dmap")[0]));
    expect(w.nav.open).toHaveBeenCalledWith({ type: "map" });
    expect(mapSpot.sel).toBe(-1);
  });
  it("ya no están el panel «Para ti» ni «Buscar para descargar»", async () => {
    await mount();
    expect(root.textContent).not.toMatch(/Buscar para descargar|Deezer/);
  });
});

describe("el buscador de géneros", () => {
  it("sugiere como mucho seis, se mueve con flechas y Enter abre", async () => {
    await mount();
    const input = all("gf__in")[0];
    await type(input, "pop");
    expect(all("gf__o")).toHaveLength(6);
    const second = all("gf__o")[1].textContent.toLowerCase();
    await key(input, "ArrowDown");
    expect(all("gf__o")[1].attrs["aria-selected"]).toBe("true");
    await key(input, "Enter");
    expect(w.nav.open).toHaveBeenCalledWith({ type: "genre", id: second });
  });
  it("dice que no hay ninguno y Escape borra lo escrito", async () => {
    await mount();
    const input = all("gf__in")[0];
    await type(input, "zzzz");
    expect(root.textContent).toContain("Ningún género se llama así.");
    await key(input, "Escape");
    expect(root.textContent).not.toContain("Ningún género se llama así.");
  });
});

describe("las páginas de Descubrir", () => {
  it.each([["genre", "made"], ["made", "made"], ["release", "made"], ["map", "map"], ["album", "host"]])("%s abre la suya", async (t, name) => {
    w.page = { type: t, id: "x" };
    await mount();
    expect(role(name)).toHaveLength(1);
  });
  it("Todos los géneros conserva el filtro al volver", async () => {
    w.page = { type: "genres" };
    await mount();
    expect(root.textContent).toContain("2.216 géneros");
    expect(all("drow")).toHaveLength(60);
    await type(all("gf__in")[0], "shoegaze");
    expect(allSpot.q).toBe("shoegaze");
    await act(() => render(null, root));
    await mount();
    expect(all("drow")[0].textContent).toBe("Shoegaze");
    await act(() => tap(role("back")[0]));
    expect(w.nav.back).toHaveBeenCalled();
  });
});

describe("el trozo de mapa de un género", () => {
  it("deja el género en su sitio y une los seis más cercanos", () => {
    const c = constellation(data, find("cumbia"));
    expect(c).toMatchObject({ w: 200, x: 138, y: 27 });
    expect(c.lines.match(/M/g).length).toBeLessThanOrEqual(6);
  });
  it("siempre da seis cercanos distintos y nunca el mismo", () => {
    for (const i of [0, find("cumbia"), data.count - 1]) {
      const near = nearGenres(data, i);
      expect(new Set(near).size).toBe(6);
      expect(near).not.toContain(i);
    }
  });
});
