import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DetailPage from "./Detail.jsx";
import { BulkBar } from "./PlaylistTools.jsx";
import { listMenuItems } from "./Overlays.jsx";
import { playlists } from "./playlists.js";
import { buildIndex } from "./home.js";
import { normalizeLibrary } from "./library.js";
import { fakeDom, tap } from "../shared/fakeDom.testkit.js";

/* R55: «Seleccionar» enciende las casillas aunque no haya nada elegido, «Listo»
   y Cancelar las apagan, y «Mover a carpeta…» vive en el menú de la lista, no
   en la barra de canciones (mueve la lista entera, no las elegidas). */
const nav = vi.hoisted(() => ({ stack: [], back: vi.fn() }));
vi.mock("../player/useEngine.js", () => ({
  useEngine: (selector) => selector({ source: null, playing: false, shuffle: false, track: null }),
  useEngineTime: () => 0,
}));
vi.mock("../app/useNav.js", () => ({
  useNav: () => ({
    stack: nav.stack, tab: "library", pageOf: () => null, open: () => {}, goTab: () => {},
    back: nav.back, pop: () => {},
  }),
}));
vi.mock("../app/crossMode.js", () => ({ backToLabel: () => "Volver", crossGo: () => {}, jumpFromSheet: () => {} }));
vi.mock("./ListenProvider.jsx", () => ({
  useListen: () => ({ model: { byKey: new Map() }, ctx: {}, show: () => {} }),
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
/* Una casilla por fila: solo existe si `selectFor` la da. */
vi.mock("./PlaylistSongs.jsx", () => ({
  default: ({ rows, selectFor }) => (
    <div>
      {rows.map((e) => {
        const select = selectFor?.(e);
        return select ? (
          <button key={e.key} type="button" aria-label={`Elegir ${e.title}`}
            aria-checked={String(select.checked)} onClick={() => select.onChange(!select.checked)} />
        ) : null;
      })}
    </div>
  ),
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
const mount = () => act(() => render(
  <DetailPage view={{ type: "list", id: "p1" }} index={index} byKey={byKey} savedById={new Map()}
    lists={[list, folder]} listsReady storage="este dispositivo" active ctx={{ song: () => null, show() {} }} />,
  dom.root
));
const button = (test) => dom.root.tags("button").find(test);
const named = (label) => button((b) => b.attrs["aria-label"] === label);
const texted = (label) => button((b) => b.textContent.trim() === label);
const pick = (title) => act(() => tap(named(`Elegir ${title}`)));
const boxes = () => dom.root.tags("button").filter((b) => b.attrs["aria-label"]?.startsWith("Elegir "));
const barShown = () => dom.root.find((n) => n.attrs["aria-label"] === "Selección múltiple")[0].has("is-shown");

beforeEach(() => {
  nav.stack = [];
  nav.back.mockClear();
  dom = fakeDom();
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { scrollY: 0 }));
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("fetch", () => new Promise(() => {}));
});
afterEach(async () => {
  await act(() => render(null, dom.root));
  dom = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Seleccionar", () => {
  it("sin nada elegido no hay casillas; el botón las enseña", async () => {
    await mount();
    expect(boxes()).toHaveLength(0);
    expect(texted("Seleccionar")).toBeTruthy();
    await act(() => tap(texted("Seleccionar")));
    expect(boxes()).toHaveLength(3);
    expect(barShown()).toBe(true);
  });

  it("elegir dos canciones y quitarlas es una sola escritura con las dos claves", async () => {
    const removeKeys = vi.spyOn(playlists, "removeKeys").mockReturnValue(2);
    await mount();
    await act(() => tap(texted("Seleccionar")));
    await pick("Saoko");
    await pick("Bizcochito");
    await act(() => tap(named("Quitar de la lista")));
    expect(removeKeys).toHaveBeenCalledTimes(1);
    expect(removeKeys).toHaveBeenCalledWith("p1", [entries[0].key, entries[2].key]);
  });

  it("quitar las elegidas apaga el modo", async () => {
    vi.spyOn(playlists, "removeKeys").mockReturnValue(1);
    await mount();
    await act(() => tap(texted("Seleccionar")));
    await pick("Candy");
    await act(() => tap(named("Quitar de la lista")));
    expect(boxes()).toHaveLength(0);
    expect(texted("Seleccionar")).toBeTruthy();
  });

  it("«Listo» apaga el modo y suelta lo elegido", async () => {
    await mount();
    await act(() => tap(texted("Seleccionar")));
    await pick("Saoko");
    expect(texted("Seleccionar")).toBeUndefined();
    await act(() => tap(texted("Listo")));
    expect(boxes()).toHaveLength(0);
    expect(barShown()).toBe(false);
    await act(() => tap(texted("Seleccionar")));
    expect(boxes().every((b) => b.attrs["aria-checked"] === "false")).toBe(true);
  });

  it("Cancelar en la barra apaga el modo", async () => {
    await mount();
    await act(() => tap(texted("Seleccionar")));
    await act(() => tap(named("Cancelar selección")));
    expect(boxes()).toHaveLength(0);
    expect(barShown()).toBe(false);
    expect(texted("Seleccionar")).toBeTruthy();
  });
});

describe("Mover a carpeta…", () => {
  const openMenu = () => { nav.stack = [{ type: "lmenu", key: "p1", anchor: null }]; };

  it("la barra de canciones ya no tiene el botón de carpeta", () => {
    const labels = [];
    const bar = BulkBar({ count: 2, onAdd() {}, onFolder() {}, onRemove() {}, onCancel() {} });
    const walk = (node) => {
      if (!node || typeof node !== "object") return;
      if (node.props?.["aria-label"]) labels.push(node.props["aria-label"]);
      [node.props?.children].flat().forEach(walk);
    };
    walk(bar);
    expect(labels).toContain("Quitar de la lista");
    expect(labels).not.toContain("Mover a una carpeta");
  });

  it("el menú de la lista la ofrece justo antes de «Borrar lista»", () => {
    const kinds = listMenuItems().map(([kind]) => kind);
    expect(listMenuItems().find(([kind]) => kind === "folder")?.[2]).toBe("Mover a carpeta…");
    expect(kinds.indexOf("folder")).toBe(kinds.indexOf("delete") - 1);
  });

  it("mover la lista desde el menú abre la hoja y la mete en la carpeta", async () => {
    const addToFolder = vi.spyOn(playlists, "addToFolder").mockReturnValue(1);
    const edit = vi.spyOn(playlists, "edit").mockReturnValue(true);
    openMenu();
    await mount();
    await act(() => tap(button((b) => b.textContent.trim() === "Mover a carpeta…")));
    expect(nav.back).toHaveBeenCalled();
    nav.stack = [];
    await mount();
    expect(dom.root.textContent).toContain("Mover a una carpeta");
    await act(() => tap(button((b) => b.textContent.includes("Viajes"))));
    expect(addToFolder).toHaveBeenCalledWith("f1", ["p1"]);
    expect(edit).toHaveBeenCalledWith("p1", { folder_id: "f1" });
  });
});
