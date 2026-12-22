import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDom, tap } from "../shared/fakeDom.testkit.js";

const w = vi.hoisted(() => ({
  pc: true, online: true, state: {}, stack: [], nav: null, played: null, saved: null, picker: null, show: null,
}));
vi.mock("../shared/viewport.js", () => ({ usePc: () => w.pc, isPc: () => w.pc }));
vi.mock("../shared/online.js", () => ({ useOnline: () => w.online, isOnline: () => w.online }));
vi.mock("../app/useNav.js", () => ({ useNav: () => w.nav }));
vi.mock("../listen/ListenProvider.jsx", () => ({
  useListen: () => ({ model: { entries: [], byKey: new Map(), savedById: new Map(), ready: true }, ctx: { openMenu: (...a) => (w.picker = a) }, show: w.show }),
}));
vi.mock("../listen/VirtualList.jsx", () => ({ default: ({ count, renderRow }) => Array.from({ length: count }, (_, i) => renderRow(i)) }));
vi.mock("../listen/SaveHeart.jsx", () => ({ default: () => null }));
vi.mock("../listen/Pages.jsx", () => ({ Back: () => null, useFocusBack: () => {} }));
vi.mock("../download/ResultMenu.jsx", () => ({ MenuSurface: ({ groups, onPick }) => groups[0].items.map((i) => <i key={i.kind} role="item" onClick={() => onPick(i.kind)}>{i.text}</i>) }));
vi.mock("../discover/mapStore.js", () => ({ useMap: () => ({ data: null, find: () => -1 }) }));
vi.mock("./Flip.jsx", () => ({ default: () => <i role="flip" /> }));
vi.mock("./play.js", async (real) => ({ ...await real(), playSongs: (...a) => (w.played = a) }));
vi.mock("./save.js", async (real) => ({ ...await real(), saveMany: async (songs) => ((w.saved = songs), { keys: songs.map((t) => t.source_id), fresh: songs.map((t) => t.source_id), failed: 0 }) }));
vi.mock("./lists.js", async (real) => {
  const m = await real();
  return { ...m, useList: () => ({ ...m.EMPTY_LIST, ...w.state }) };
});

import MadePage from "./MadePage.jsx";

const song = (id) => ({ source: "listenbrainz", source_id: id, title: `Tema ${id}`, artist: "Faro", album: "Disco", duration_s: 90, extra: { mbid: id } });
const songs = ["a", "b", "c", "d"].map(song);
let root;
beforeEach(() => {
  Object.assign(w, { pc: true, online: true, state: {}, stack: [], played: null, saved: null, picker: null, show: vi.fn() });
  w.nav = { stackOf: () => w.stack, open: vi.fn(), back: vi.fn(), replace: vi.fn(), goTab: vi.fn(), pageOf: () => null };
  const dom = fakeDom();
  dom.document.body.classList = { toggle() {}, remove() {} };
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {}, localStorage: null });
  root = dom.root;
});
afterEach(async () => {
  await act(() => render(null, root));
  vi.unstubAllGlobals();
});
const mount = (view, state) => {
  w.state = state;
  return act(() => render(<MadePage view={view} tab="discover" active />, root));
};
const GENRE = { type: "genre", id: "dream pop" };
const button = (text) => root.tags("button").find((b) => b.textContent === text || b.attrs["aria-label"] === text);
const press = (text) => act(() => tap(button(text)));

describe("los estados de una lista", () => {
  it.each([
    ["cargando", { status: "loading" }, "Buscando canciones…"],
    ["preparando", { status: "building" }, "Buscando canciones…"],
    ["sin red", { status: "offline" }, "Esta lista aún no se ha abierto con red. Vuelve a intentarlo cuando la tengas."],
    ["vacía", { status: "empty" }, "No encontramos canciones de dream pop"],
    ["error", { status: "error" }, "El catálogo de música no responde. No es tu conexión."],
    ["ocupado", { status: "busy" }, "No se pudieron cargar las canciones"],
  ])("%s", async (_n, state, text) => {
    await mount(GENRE, state);
    expect(root.textContent).toContain(text);
    expect(Boolean(button("Reintentar"))).toBe(["offline", "error", "busy"].includes(state.status));
  });
  it("con pocos artistas dice cuántos llevas y lleva a Descubrir", async () => {
    await mount({ type: "made", id: "weekly" }, { status: "few", have: 2, need: 5 });
    expect(root.textContent).toContain("Necesita que guardes o escuches a cinco artistas. Llevas 2.");
    await press("Elegir un género");
    expect(w.nav.goTab).toHaveBeenCalledWith("discover", { root: true });
  });
  it("sin red enseña la lista y dice que ninguna está descargada", async () => {
    w.online = false;
    await mount(GENRE, { status: "ready", songs, total: 4 });
    expect(root.textContent).toContain("Puedes ver la lista, pero ninguna está descargada.");
    expect(root.textContent).toContain("Tema a");
  });
  it("la semanal agrupa por artista y ofrece guardar copia", async () => {
    await mount({ type: "made", id: "weekly" }, { status: "ready", week: "2026-12-21", next: "2026-12-28", songs, groups: [{ because: "Marea", songs: songs.slice(0, 2) }, { because: "Faro", songs: songs.slice(2) }] });
    expect(root.tags("h2").map((h) => h.textContent)).toEqual(["Porque escuchas a Marea", "Porque escuchas a Faro"]);
    expect(button("Guardar copia")).toBeTruthy();
  });
});

describe("tocar y elegir", () => {
  it("una fila suena con el resto detrás; con «Avance de 30 s», su avance", async () => {
    await mount(GENRE, { status: "ready", songs, total: 4 });
    await press("Reproducir Tema b, Faro");
    expect(w.played[1]).toMatchObject({ at: 1, mode: "full", source: "made:Dream pop" });
    await press("Avance de 30 s");
    await press("Reproducir Tema c, Faro");
    expect(w.played[1]).toMatchObject({ at: 2, mode: "preview" });
    await press("Entera");
  });
  it("se eligen varias y se guardan juntas", async () => {
    await mount(GENRE, { status: "ready", songs, total: 4 });
    await press("Elegir varias");
    await press("Elegir Tema a");
    await press("Elegir Tema c");
    expect(root.textContent).toContain("2 elegidas");
    await press("Guardar");
    expect(w.saved.map((t) => t.source_id)).toEqual(["a", "c"]);
    expect(w.show).toHaveBeenCalledWith("2 canciones guardadas en Tu biblioteca.", expect.objectContaining({ label: "Deshacer" }));
    expect(root.textContent).not.toContain("elegidas");
  });
  it("«A una lista» guarda lo elegido y añade las claves en orden", async () => {
    await mount(GENRE, { status: "ready", songs, total: 4 });
    await press("Elegir varias");
    await press("Elegir Tema b");
    await press("Elegir Tema a");
    await press("A una lista");
    const extra = w.picker[3];
    expect(extra.heading).toBe("Añadir 2 canciones a…");
    const apply = vi.fn();
    await act(() => extra.onChoose({ name: "Verano", apply }));
    expect(apply).toHaveBeenCalledWith(["a", "b"]);
    expect(w.show).toHaveBeenCalledWith("Añadidas a «Verano».");
  });
  it("«Pasar avances» es una página de la pila: Atrás la cierra", async () => {
    await mount(GENRE, { status: "ready", songs, total: 4 });
    await press("Pasar avances");
    expect(w.nav.open).toHaveBeenCalledWith({ type: "flip" });
    w.stack = [GENRE, { type: "flip" }];
    await mount(GENRE, { status: "ready", songs, total: 5 });
    expect(root.find((n) => n.attrs.role === "flip")).toHaveLength(1);
  });
  it("el menú ofrece lo suyo y se cierra al elegir", async () => {
    w.stack = [GENRE, { type: "mademenu", key: "b" }];
    await mount(GENRE, { status: "ready", songs, total: 4 });
    const items = root.find((n) => n.attrs.role === "item");
    expect(items.map((i) => i.textContent)).toEqual(["Escuchar el avance de 30 s", "Poner a continuación", "Añadir a una lista", "Más de Faro", "No me interesa"]);
    await act(() => tap(items[0]));
    expect(w.nav.back).toHaveBeenCalled();
    expect(w.played[0].map((t) => t.source_id)).toEqual(["b"]);
  });
  it("las novedades abren el lanzamiento", async () => {
    await mount({ type: "made", id: "news" }, { status: "ready", releases: [{ id: "r1", title: "Luz", artist: "Faro", type: "ep", date: "2026-12-18", tracks: 5 }] });
    expect(root.textContent).toContain("Faro · EP · 18 dic");
    await act(() => tap(root.find((n) => n.has("mrow__main"))[0]));
    expect(w.nav.open).toHaveBeenCalledWith(expect.objectContaining({ type: "release", id: "r1", title: "Luz" }));
  });
});
