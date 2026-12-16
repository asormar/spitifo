import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DetailPage from "./Detail.jsx";
import BulkBar from "../app/BulkBar.jsx";
import { selection, useSelected, useSelecting } from "../app/selection.js";
import { RailMenu, listMenuItems } from "./Overlays.jsx";
import { playlists } from "./playlists.js";
import { buildIndex } from "./home.js";
import { normalizeLibrary } from "./library.js";
import { fakeDom, tap } from "../shared/fakeDom.testkit.js";

/* R55: «Seleccionar» enciende las casillas aunque no haya nada elegido, «Listo»
   y la X de la barra las apagan, y «Mover a carpeta…» vive en el menú de la
   lista, no en la barra de canciones (mueve la lista entera, no las elegidas).
   M3: la página no tiene selección ni barra propias: son las de la app. */
const nav = vi.hoisted(() => ({
  stack: [], page: null, back: vi.fn(), pop: vi.fn(), forget: vi.fn(), goTab: vi.fn(), goTo: vi.fn(),
}));
const show = vi.hoisted(() => vi.fn());
vi.mock("../player/useEngine.js", () => ({
  useEngine: (selector) => selector({ source: null, playing: false, shuffle: false, track: null }),
  useEngineTime: () => 0,
}));
vi.mock("../app/useNav.js", () => ({
  useNav: () => ({
    stack: nav.stack, getStack: () => nav.stack, tab: "library", pageOf: () => nav.page, open: () => {},
    goTab: nav.goTab, goTo: nav.goTo, back: nav.back, pop: nav.pop, forget: nav.forget,
  }),
}));
vi.mock("../app/crossMode.js", () => ({ backToLabel: () => "Volver", crossGo: () => {}, jumpFromSheet: () => {} }));
vi.mock("./ListenProvider.jsx", () => ({
  useListen: () => ({ model: { byKey: new Map(), savedById: new Map() }, ctx: { show }, show: () => {} }),
}));
vi.mock("./Notice.jsx", () => ({ useShow: () => () => {} }));
vi.mock("../shared/viewport.js", () => ({ usePc: () => false, isPc: () => false }));
vi.mock("./VirtualList.jsx", () => ({ default: () => null }));
vi.mock("./Pages.jsx", async (original) => ({ ...(await original()), useFocusBack: () => {} }));
vi.mock("../download/ArtistPopulares.jsx", () => ({ default: () => null }));
vi.mock("../shared/Sheet.jsx", () => ({
  default: ({ children }) => <div>{children}</div>,
  Popover: ({ children }) => <div>{children}</div>,
  SheetBar: ({ title }) => <div>{title}</div>,
}));
/* Una casilla por fila, solo con el modo encendido, como rows.jsx. */
const Box = ({ e }) => {
  const on = useSelected(e.key);
  return useSelecting() && (
    <button type="button" aria-label={`Elegir ${e.title}`} aria-checked={String(on)} onClick={() => selection.toggle(e)} />
  );
};
vi.mock("./PlaylistSongs.jsx", () => ({
  default: ({ rows }) => <div>{rows.map((e) => <Box key={e.key} e={e} />)}</div>,
}));

const file = (track, title) => ({
  key: `ROSALÍA/${title}.mp3`, kind: "audio", title, artist: "ROSALÍA", album: "Motomami", track,
  duration_s: 930,
});
const entries = normalizeLibrary([file(1, "Saoko"), file(2, "Candy"), file(3, "Bizcochito")]);
const index = buildIndex(entries);
const byKey = new Map(entries.map((e) => [e.key, e]));
const list = { id: "p1", name: "Verano", keys: entries.map((e) => e.key) };
const folder = { id: "f1", name: "Viajes", is_folder: true, keys: [] };

let dom = null;
const VIEW = { type: "list", id: "p1" };
const ctx = { song: () => null, show, back: vi.fn() };
const mount = (view = VIEW, lists = [list, folder]) => act(() => render(
  <div>
    <DetailPage view={view} index={index} byKey={byKey} savedById={new Map()}
      lists={lists} listsReady storage="este dispositivo" active ctx={ctx} />
    <BulkBar view="library" />
  </div>,
  dom.root
));
const button = (test) => dom.root.tags("button").find(test);
const named = (label) => button((b) => b.attrs["aria-label"] === label);
const texted = (label) => button((b) => b.textContent.trim() === label);
const pick = (title) => act(() => tap(named(`Elegir ${title}`)));
/* F6: en el telefono «Seleccionar» esta dentro de «Buscar y ordenar». */
const openTools = () => act(() => tap(texted("Buscar y ordenar")));
const startSelect = async () => {
  await openTools();
  await act(() => tap(texted("Seleccionar")));
};
const boxes = () => dom.root.tags("button").filter((b) => b.attrs["aria-label"]?.startsWith("Elegir "));
const bars = () => dom.root.find((n) => n.attrs.role === "toolbar");
const barShown = () => bars()[0].attrs["data-state"] === "open";

beforeEach(() => {
  nav.stack = [];
  nav.page = null;
  for (const fn of [nav.back, nav.pop, nav.goTab, nav.goTo, show, ctx.back]) fn.mockClear();
  selection.clear();
  dom = fakeDom();
  dom.document.body.classList = { toggle() {}, remove() {} };
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { scrollY: 0 }));
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("fetch", () => new Promise(() => {}));
});
afterEach(async () => {
  await act(() => render(null, dom.root));
  dom = null;
  selection.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Seleccionar", () => {
  it("sin nada elegido no hay casillas; el botón las enseña", async () => {
    await mount();
    expect(boxes()).toHaveLength(0);
    expect(texted("Seleccionar")).toBeUndefined();
    await openTools();
    expect(texted("Seleccionar")).toBeTruthy();
    await act(() => tap(texted("Seleccionar")));
    expect(boxes()).toHaveLength(3);
    expect(barShown()).toBe(true);
  });

  it("elegir dos canciones y quitarlas es una sola escritura con las dos claves", async () => {
    const removeKeys = vi.spyOn(playlists, "removeKeys").mockReturnValue(2);
    await mount();
    await startSelect();
    await pick("Saoko");
    await pick("Bizcochito");
    await act(() => tap(named("Quitar de la lista")));
    expect(removeKeys).toHaveBeenCalledTimes(1);
    expect(removeKeys).toHaveBeenCalledWith("p1", [entries[0].key, entries[2].key]);
  });

  it("una sola barra, y quitar varias se deshace de una vez", async () => {
    vi.spyOn(playlists, "removeKeys").mockReturnValue(2);
    const restore = vi.spyOn(playlists, "restoreKeys").mockReturnValue(true);
    await mount();
    expect(bars()).toHaveLength(1);
    await act(() => selection.all(entries.slice(0, 2)));
    /* Lo elegido con Ctrl+clic es lo mismo que marcan las casillas. */
    await act(() => selection.start());
    expect(boxes().map((b) => b.attrs["aria-checked"])).toEqual(["true", "true", "false"]);
    /* Supr llama a lo mismo que el botón de la barra. */
    await act(() => selection.scope.remove());
    const [msg, undo] = show.mock.calls[0];
    expect(msg).toBe("2 canciones quitadas de «Verano»");
    undo.run();
    expect(restore).toHaveBeenCalledWith("p1", [
      { key: entries[0].key, at: 0 },
      { key: entries[1].key, at: 1 },
    ]);
  });

  it("la papelera de la barra usa el scope de ahora, no el capturado al pintar", async () => {
    const fresh = vi.fn();
    await mount();
    await startSelect();
    await pick("Saoko");
    /* La página renueva su scope (p. ej. tras añadir una canción) y la barra
       no se repinta: el botón tiene que leer el scope al pulsar. */
    selection.scope = { rows: entries, remove: fresh };
    await act(() => tap(named("Quitar de la lista")));
    expect(fresh).toHaveBeenCalledTimes(1);
  });

  it("quitar las elegidas apaga el modo", async () => {
    vi.spyOn(playlists, "removeKeys").mockReturnValue(1);
    await mount();
    await startSelect();
    await pick("Candy");
    await act(() => tap(named("Quitar de la lista")));
    expect(boxes()).toHaveLength(0);
    expect(texted("Seleccionar")).toBeTruthy();
  });

  it("«Listo» apaga el modo y suelta lo elegido", async () => {
    await mount();
    await startSelect();
    await pick("Saoko");
    expect(texted("Seleccionar")).toBeUndefined();
    await act(() => tap(texted("Listo")));
    expect(boxes()).toHaveLength(0);
    expect(barShown()).toBe(false);
    await act(() => tap(texted("Seleccionar")));
    expect(boxes().every((b) => b.attrs["aria-checked"] === "false")).toBe(true);
  });

  it("la X de la barra apaga el modo", async () => {
    await mount();
    await startSelect();
    await act(() => tap(named("Limpiar selección")));
    expect(boxes()).toHaveLength(0);
    expect(barShown()).toBe(false);
    expect(texted("Seleccionar")).toBeTruthy();
  });
});

describe("Mover a carpeta…", () => {
  const openMenu = () => { nav.stack = [{ type: "lmenu", key: "p1", anchor: null }]; };

  it("la barra de canciones no tiene el botón de carpeta", async () => {
    await mount();
    await startSelect();
    const labels = bars()[0].tags("button").map((b) => b.attrs["aria-label"] ?? b.textContent.trim());
    expect(labels).toEqual(["Añadir a cola", "Añadir a lista", "Quitar de la lista", "Limpiar selección"]);
  });

  it("el menú de la lista la ofrece justo antes de «Borrar lista»", () => {
    const kinds = listMenuItems().map(([kind]) => kind);
    expect(listMenuItems().find(([kind]) => kind === "folder")?.[2]).toBe("Mover a carpeta…");
    expect(kinds.indexOf("folder")).toBe(kinds.indexOf("delete") - 1);
  });

  it("mover la lista desde el menú abre la hoja y la mete en la carpeta", async () => {
    const move = vi.spyOn(playlists, "moveToFolder").mockReturnValue(undefined);
    openMenu();
    await mount();
    await act(() => tap(button((b) => b.textContent.trim() === "Mover a carpeta…")));
    expect(nav.back).toHaveBeenCalled();
    nav.stack = [];
    await mount();
    expect(dom.root.textContent).toContain("Mover a una carpeta");
    await act(() => tap(button((b) => b.textContent.includes("Viajes"))));
    expect(move).toHaveBeenCalledWith("p1", "f1");
  });

  it("la hoja marca la carpeta de ahora y «Sin carpeta» la saca", async () => {
    const move = vi.spyOn(playlists, "moveToFolder").mockReturnValue(undefined);
    await mount({ ...VIEW, act: "folder" }, [{ ...list, folder_id: "f1" }, folder]);
    const current = dom.root.tags("button").filter((b) => b.attrs["aria-current"] === "true");
    expect(current.map((b) => b.textContent.trim())).toEqual(["Viajes"]);
    await act(() => tap(button((b) => b.textContent.includes("Sin carpeta"))));
    expect(move).toHaveBeenCalledWith("p1", "");
    expect(show).toHaveBeenCalledWith("«Verano» ya no está en una carpeta");
  });
});

/* M5: una carpeta habla de carpetas y no ofrece lo que solo tiene sentido con canciones. */
describe("la página de una carpeta", () => {
  it("su menú: renombrar, descripción y borrar, con lo que pasa con sus listas", () => {
    expect(listMenuItems(true).map(([, , text]) => text)).toEqual(["Renombrar", "Editar descripción", "Borrar carpeta"]);
    expect(listMenuItems(true).at(-1).at(-1)).toBe("Sus listas se quedan en tu biblioteca");
  });

  it("cuenta sus listas y no pinta Reproducir ni Compartir", async () => {
    await mount({ type: "list", id: "f1" }, [{ ...list, folder_id: "f1" }, folder]);
    expect(dom.root.textContent).toContain("1 lista");
    expect(dom.root.textContent).not.toContain("Reproducir");
    expect(named("Compartir Viajes")).toBeUndefined();
  });

  it("renombrar dice «Nombre de la carpeta»", async () => {
    await mount({ type: "list", id: "f1", act: "rename" });
    const field = dom.root.tags("input")[0];
    expect(field.attrs.placeholder ?? field.placeholder).toBe("Nombre de la carpeta");
  });
});

/* M1: crear con el servidor caído no deja en una página muerta. */
describe("una lista que el servidor no crea", () => {
  const created = async (ok, view) => {
    let done;
    vi.spyOn(playlists, "settled").mockReturnValue(new Promise((r) => { done = r; }));
    nav.stack = [{ type: "album", id: "x" }, view];
    await mount(view);
    await act(async () => done(ok));
  };

  it("se cierra y vuelve adonde estabas", async () => {
    await created(false, { ...VIEW, adding: true, back: "search" });
    expect(nav.pop).toHaveBeenCalledWith(1);
    expect(nav.goTab).toHaveBeenCalledWith("search");
  });

  it("si se crea, no se mueve", async () => {
    await created(true, { ...VIEW, adding: true });
    expect(nav.pop).not.toHaveBeenCalled();
  });

  it("una lista que ya no existe ofrece Volver", async () => {
    await mount({ type: "list", id: "nada" });
    await act(() => tap(texted("Volver")));
    expect(ctx.back).toHaveBeenCalled();
  });
});

/* G4: el menú del riel hace lo suyo sin mover la página de debajo. */
describe("menú de una lista del riel", () => {
  const draw = async (p, text) => {
    vi.spyOn(playlists, "getState").mockReturnValue({ list: [p], ready: true });
    await act(() => render(<RailMenu top={{ key: p.id, anchor: null }} />, dom.root));
    await act(() => tap(button((b) => b.textContent.includes(text))));
  };

  it("Renombrar abre su página con el campo ya puesto", async () => {
    await draw(list, "Renombrar");
    expect(nav.back).toHaveBeenCalledTimes(1);
    expect(nav.goTo).toHaveBeenCalledWith("library", { type: "list", id: "p1", act: "rename" });
  });

  it("Borrar no navega, salvo que esté abierta la página de esa lista", async () => {
    const drop = vi.spyOn(playlists, "drop").mockReturnValue(undefined);
    await draw(folder, "Borrar carpeta");
    expect(nav.pop).toHaveBeenLastCalledWith(1);
    expect(drop).toHaveBeenCalledWith("f1", show);
    await act(() => render(null, dom.root));
    nav.stack = [{ type: "list", id: "p1" }, { type: "rlmenu", key: "p1" }];
    await draw(list, "Borrar lista");
    expect(nav.pop).toHaveBeenLastCalledWith(2);
    expect(nav.goTo).not.toHaveBeenCalled();
  });

  it("con Ajustes sobre su página, borrar la cierra también a ella", async () => {
    vi.spyOn(playlists, "drop").mockReturnValue(undefined);
    nav.stack = [
      { type: "list", id: "p1" },
      { type: "settings", focus: null },
      { type: "rlmenu", key: "p1" },
    ];
    await draw(list, "Borrar lista");
    expect(nav.pop).toHaveBeenLastCalledWith(3);
  });

  it("con otra lista de debajo, borrar solo cierra el menú", async () => {
    vi.spyOn(playlists, "drop").mockReturnValue(undefined);
    nav.stack = [
      { type: "list", id: "p2" },
      { type: "settings", focus: null },
      { type: "rlmenu", key: "p1" },
    ];
    await draw(list, "Borrar lista");
    expect(nav.pop).toHaveBeenLastCalledWith(1);
  });

  /* La lista puede estar abierta en la pila de otra pestaña. */
  it("borrar, desde el riel o desde la página, la saca de las otras pestañas", async () => {
    vi.spyOn(playlists, "drop").mockReturnValue(undefined);
    nav.stack = [{ type: "rlmenu", key: "p1" }];
    await draw(list, "Borrar lista");
    expect(nav.forget).toHaveBeenLastCalledWith({ type: "list", id: "p1" });
    await act(() => render(null, dom.root));
    nav.forget.mockClear();
    nav.stack = [{ type: "list", id: "p1" }, { type: "lmenu", key: "p1", anchor: null }];
    await mount();
    await act(() => tap(button((b) => b.textContent.trim() === "Borrar lista")));
    expect(nav.forget).toHaveBeenLastCalledWith({ type: "list", id: "p1" });
  });

  /* En móvil no hay riel: se borra desde el menú de la propia página. */
  it("desde la página, borrar cierra el menú y la página (con Ajustes entre medias también)", async () => {
    const drop = vi.spyOn(playlists, "drop").mockReturnValue(undefined);
    nav.stack = [{ type: "list", id: "p1" }, { type: "lmenu", key: "p1", anchor: null }];
    await mount();
    await act(() => tap(button((b) => b.textContent.trim() === "Borrar lista")));
    expect(drop).toHaveBeenCalledWith("p1", show);
    expect(nav.pop).toHaveBeenLastCalledWith(2);
    await act(() => render(null, dom.root));
    nav.pop.mockClear();
    nav.stack = [
      { type: "list", id: "p1" },
      { type: "settings", focus: null },
      { type: "lmenu", key: "p1", anchor: null },
    ];
    await mount();
    await act(() => tap(button((b) => b.textContent.trim() === "Borrar lista")));
    expect(nav.pop).toHaveBeenLastCalledWith(3);
  });
});
