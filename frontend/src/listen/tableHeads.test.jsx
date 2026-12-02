import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DetailPage from "./Detail.jsx";
import { SortableHead } from "./PlaylistTools.jsx";
import { SongRow } from "./rows.jsx";
import MissingRow from "./MissingRow.jsx";
import * as libraryView from "./libraryView.js";
import { buildIndex } from "./home.js";
import { normalizeLibrary } from "./library.js";
import { fakeDom, tap } from "../shared/fakeDom.testkit.js";

/* R52: la cabecera de la tabla de PC tiene un título por columna (los mismos
   hijos que la fila) y el orden elegido se recuerda por colección. */
vi.mock("../player/useEngine.js", () => ({
  useEngine: (selector) => selector({ source: null, playing: false, shuffle: false, track: null }),
  useEngineTime: () => 0,
}));
vi.mock("../app/useNav.js", () => ({
  useNav: () => ({ stack: [], tab: "library", pageOf: () => null, open: () => {}, back: () => {}, goTab: () => {} }),
}));
vi.mock("../app/crossMode.js", () => ({ backToLabel: () => "Volver", crossGo: () => {}, jumpFromSheet: () => {} }));
vi.mock("./ListenProvider.jsx", () => ({ useListen: () => ({ model: null, ctx: {}, show: () => {} }) }));
vi.mock("./Notice.jsx", () => ({ useShow: () => () => {} }));
vi.mock("../shared/viewport.js", () => ({ usePc: () => true, isPc: () => true }));
vi.mock("./VirtualList.jsx", () => ({ default: () => null }));
vi.mock("./Pages.jsx", async (original) => ({ ...(await original()), useFocusBack: () => {} }));
vi.mock("./PlaylistSongs.jsx", () => ({ default: () => null }));
vi.mock("../download/ArtistPopulares.jsx", () => ({ default: () => null }));

const file = (track, title, album) => ({
  key: `ROSALÍA/${title}.mp3`, kind: "audio", title, artist: "ROSALÍA", album, track,
  duration_s: 930, modified: 1731412800,
});
const entries = normalizeLibrary([file(1, "Malamente", "El mal querer"), file(2, "Saoko", "Motomami")]);
const index = buildIndex(entries);
const byKey = new Map(entries.map((e) => [e.key, e]));
const list = { id: "p1", name: "Verano", keys: entries.map((e) => e.key) };
const [entry] = entries;

let dom = null;
beforeEach(() => {
  libraryView.libraryOrder?.set({});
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
  vi.unstubAllGlobals();
});

/* Los hijos directos de lo que se pinta: columnas de la cabecera y de la fila. */
const kids = async (node) => {
  await act(() => render(node, dom.root));
  const count = dom.root.childNodes[0].childNodes.length;
  await act(() => render(null, dom.root));
  return count;
};
const noop = () => {};
const row = (props) => (
  <SongRow entry={entry} list={[entry]} onPlay={noop} onMenu={noop} num={1} {...props} />
);
const ROWS = {
  /* El menú ⋯ cuenta; en una lista también el asa y «Quitar». */
  trk: () => row({ table: "trk" }),
  lst: () => row({ table: "lst", onRemove: noop, drag: { handleProps: {}, dragging: false } }),
  lib: () => row({ table: "lib", num: undefined }),
  top: () => row({ table: true, num: undefined, rank: 1, sub: "ROSALÍA · 2 reproducciones" }),
};

describe("la cabecera tiene tantos hijos como columnas pinta la fila", () => {
  it.each(Object.keys(ROWS))("%s", async (kind) => {
    const head = await kids(<SortableHead kind={kind} sort={null} onSort={noop} />);
    expect(head).toBe(await kids(ROWS[kind]()));
  });

  it("la fila que falta de un álbum (trk) también", async () => {
    const head = await kids(<SortableHead kind="trk" sort={null} onSort={noop} />);
    expect(await kids(<MissingRow num={3} title="Candy" table="trk" />)).toBe(head);
  });

  it("con la columna de selección de una lista, cabecera y fila suman uno", async () => {
    const head = await kids(<SortableHead kind="lst" sort={null} onSort={noop} bulk onSelectAll={noop} />);
    const body = await kids(row({
      table: "lst", onRemove: noop, drag: { handleProps: {}, dragging: false },
      select: { checked: false, onChange: noop },
    }));
    expect(head).toBe(body);
  });
});

describe("los títulos de la cabecera son los de la fila", () => {
  const titles = async (kind) => {
    await act(() => render(<SortableHead kind={kind} sort={null} onSort={noop} />, dom.root));
    return dom.root.childNodes[0].childNodes.map((n) => n.textContent.trim()).filter(Boolean);
  };

  it.each(["trk", "lst"])("%s: # · Título · Álbum · Añadido · Verificación · Duración", async (kind) => {
    expect(await titles(kind)).toEqual(["#", "Título", "Álbum", "Añadido", "Verificación", "Duración"]);
  });

  it("Verificación no ordena y las demás sí", async () => {
    await act(() => render(<SortableHead kind="trk" sort={null} onSort={noop} />, dom.root));
    const sorts = dom.root.tags("button").map((b) => b.textContent.trim());
    expect(sorts).toEqual(["Título", "Álbum", "Añadido", "Duración"]);
  });

  it("la fila pinta el álbum y la fecha de cuando se añadió", async () => {
    await act(() => render(row({ table: "trk" }), dom.root));
    const text = dom.root.textContent;
    expect(text).toContain("El mal querer");
    expect(text).toMatch(/12\s+nov/);
  });
});

describe("el orden se recuerda por colección", () => {
  const detail = (view) =>
    render(
      <DetailPage view={view} index={index} byKey={byKey} savedById={new Map()}
        lists={[list]} listsReady storage="este dispositivo" active ctx={{ song: () => null, show() {} }} />,
      dom.root
    );
  const head = (label) => dom.root.tags("button").find((b) => b.textContent.trim() === label);
  const sortOf = (label) => head(label)?.attrs["aria-sort"];
  const leaveAndBack = async (view) => {
    await act(() => render(null, dom.root));
    await act(() => detail(view));
  };

  it.each([
    ["lista", { type: "list", id: "p1" }],
    ["artista", () => ({ type: "artist", id: index.artists[0].id })],
  ])("sobrevive a salir y volver (%s)", async (_, make) => {
    const view = typeof make === "function" ? make() : make;
    await act(() => detail(view));
    expect(sortOf("Álbum")).toBe("none");
    await act(() => tap(head("Álbum")));
    expect(sortOf("Álbum")).toBe("ascending");
    await leaveAndBack(view);
    expect(sortOf("Álbum")).toBe("ascending");
  });

  it("cada colección guarda el suyo", async () => {
    await act(() => detail({ type: "list", id: "p1" }));
    await act(() => tap(head("Título")));
    await act(() => tap(head("Título")));
    expect(sortOf("Título")).toBe("descending");
    await act(() => render(null, dom.root));
    await act(() => detail({ type: "artist", id: index.artists[0].id }));
    expect(sortOf("Título")).toBe("none");
    await leaveAndBack({ type: "list", id: "p1" });
    expect(sortOf("Título")).toBe("descending");
  });

  it("el tercer clic quita el orden y también se recuerda quitado", async () => {
    const view = { type: "list", id: "p1" };
    await act(() => detail(view));
    for (let i = 0; i < 3; i++) await act(() => tap(head("Duración")));
    expect(sortOf("Duración")).toBe("none");
    await leaveAndBack(view);
    expect(sortOf("Duración")).toBe("none");
  });
});

describe("lo guardado en localStorage", () => {
  const stored = new Map();
  beforeEach(() => {
    stored.clear();
    vi.stubGlobal("localStorage", {
      getItem: (k) => stored.get(k) ?? null,
      setItem: (k, v) => stored.set(k, v),
    });
  });

  it("el orden elegido se escribe, y se lee al arrancar de nuevo", async () => {
    const view = { type: "list", id: "p1" };
    await act(() => render(
      <DetailPage view={view} index={index} byKey={byKey} savedById={new Map()}
        lists={[list]} listsReady storage="este dispositivo" active ctx={{ song: () => null, show() {} }} />,
      dom.root
    ));
    await act(() => tap(dom.root.tags("button").find((b) => b.textContent.trim() === "Añadido")));
    expect(JSON.parse(stored.get("spitifo.library.order"))).toEqual({ p1: { key: "added", dir: 1 } });
  });
});
