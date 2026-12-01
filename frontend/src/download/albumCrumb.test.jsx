import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AlbumSheet } from "./AlbumSheets.jsx";
import useNavController, { NavContext } from "../app/useNav.js";

const fake = vi.hoisted(() => ({ menu: null, model: null }));
const VIEW = vi.hoisted(() => ({ type: "itunesartist", id: 77, name: "ROSALÍA" }));
vi.mock("../shared/Sheet.jsx", () => ({ default: () => null }));
vi.mock("./ResultMenu.jsx", () => ({ MenuSurface: (props) => { fake.menu = props; return null; } }));
vi.mock("../listen/ListenProvider.jsx", () => ({ useListen: () => ({ model: fake.model, ctx: {} }) }));
vi.mock("./artistLink.js", () => ({ resolveArtistLink: async () => VIEW }));
vi.mock("./artistChunk.js", () => ({ loadArtistChunk: () => {} }));
vi.mock("./albumApi.js", async (original) => ({
  ...(await original()),
  fetchAlbumDetail: () => new Promise(() => {}),
  streamAlbumMatch: () => new Promise(() => {}),
}));

/* Historial del navegador: go() llega con su popstate en una tarea aparte. */
function fakeWindow(search) {
  const entries = [{ state: null, url: search }];
  const on = new Set();
  let at = 0;
  const window = {
    location: { get search() { const u = entries[at].url; const i = u.indexOf("?"); return i < 0 ? "" : u.slice(i); }, pathname: "/", get href() { return entries[at].url; } },
    history: {
      get state() { return entries[at].state; },
      pushState(state, _t, url) { entries.splice(at + 1, Infinity, { state, url }); at += 1; },
      replaceState(state, _t, url) { entries[at] = { state, url }; },
      go(n) { setTimeout(() => { at += n; on.forEach((fn) => fn()); }, 0); },
    },
    addEventListener: (type, fn) => type === "popstate" && on.add(fn),
    removeEventListener: (_type, fn) => on.delete(fn),
    scrollTo() {},
    scrollY: 0,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    setTimeout, clearTimeout,
  };
  return window;
}

const tick = () => act(() => new Promise((r) => setTimeout(r, 5)));
const root = () => ({ nodeType: 1, childNodes: [], firstChild: null, insertBefore() {}, removeChild() {} });
let container = null;
let nav = null;

const album = { id: 168, title: "MOTOMAMI", artist: "ROSALÍA" };
const sheet = { type: "albumsheet", id: "168", from: "listen", album };

function App() {
  nav = useNavController();
  const open = nav.stack.some((e) => e.type === "albumsheet");
  return (
    <NavContext.Provider value={nav}>
      {open && <AlbumSheet album={album} onClose={nav.back} />}
    </NavContext.Provider>
  );
}

async function jumpFrom(search, pages, kind, model = { entries: [], index: { artists: [], albums: [] }, lists: [] }) {
  fake.model = model;
  vi.stubGlobal("window", fakeWindow(search));
  vi.stubGlobal("document", { activeElement: null, querySelector: () => null, addEventListener() {}, removeEventListener() {} });
  container = root();
  await act(() => render(<App />, container));
  for (const view of [...pages, sheet, { type: "downmenu", kind, t: { title: "SAOKO", artist: "ROSALÍA" } }]) {
    await act(() => nav.open(view));
  }
  await act(() => fake.menu.onPick("artist"));
  await tick();
  await tick();
}

afterEach(() => {
  render(null, container);
  fake.menu = null;
  vi.unstubAllGlobals();
});

describe.each(["album", "song"])("la migaja al saltar desde el menu (%s) de la hoja de un album", (kind) => {
  it("desde Inicio dice «Inicio» y al tocarla vuelve a Inicio sin la hoja", async () => {
    await jumpFrom("", [], kind);
    expect(nav.tab).toBe("search");
    expect(nav.stack).toEqual([{ ...VIEW, origin: { tab: "home", label: "Inicio" } }]);
    await act(() => nav.goTo(nav.stack.at(-1).origin.tab));
    await tick();
    expect(nav.tab).toBe("home");
    expect(nav.stack).toEqual([]);
  });

  it("desde la ficha de un artista tuyo dice su nombre y vuelve a ella", async () => {
    const artist = { type: "artist", id: "artist:rosalia" };
    const model = { entries: [], index: { artists: [{ id: artist.id, name: "ROSALÍA" }], albums: [] }, lists: [] };
    await jumpFrom("?view=library", [artist], kind, model);
    expect(nav.stack.at(-1).origin).toEqual({ tab: "library", label: "ROSALÍA" });
    await act(() => nav.goTo("library"));
    await tick();
    expect(nav.stack).toEqual([artist]);
  });

  it("desde Buscar no hay origen: no es un salto", async () => {
    await jumpFrom("?view=search", [], kind);
    expect(nav.stack).toEqual([VIEW]);
  });
});
