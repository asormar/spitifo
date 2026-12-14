import { readFileSync } from "node:fs";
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
  alb: () => row({ table: "alb", sub: "" }),
  lst: () => row({ table: "lst", onRemove: noop, drag: { handleProps: {}, dragging: false } }),
  lib: () => row({ table: "lib", num: undefined }),
  top: () => row({ table: true, num: undefined, rank: 1, sub: "ROSALÍA · 2 reproducciones" }),
};

describe("la cabecera tiene tantos hijos como columnas pinta la fila", () => {
  it.each(Object.keys(ROWS))("%s", async (kind) => {
    const head = await kids(<SortableHead kind={kind} sort={null} onSort={noop} />);
    expect(head).toBe(await kids(ROWS[kind]()));
  });

  it("la fila que falta de un álbum (alb) también", async () => {
    const head = await kids(<SortableHead kind="alb" sort={null} onSort={noop} />);
    expect(await kids(<MissingRow num={3} title="Candy" table="alb" />)).toBe(head);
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

  it.each([
    ["trk", ["#", "Título", "Álbum", "Añadido", "Verificación", "Duración"]],
    ["lst", ["#", "Título", "Álbum", "Añadido", "Verificación", "Duración"]],
    /* T92.5: en un álbum la columna Álbum se va (se repetiría en cada fila). */
    ["alb", ["#", "Título", "Añadido", "Verificación", "Duración"]],
  ])("%s: %j", async (kind, expected) => {
    expect(await titles(kind)).toEqual(expected);
  });

  it("Verificación no ordena y las demás sí", async () => {
    await act(() => render(<SortableHead kind="trk" sort={null} onSort={noop} />, dom.root));
    const sorts = dom.root.tags("button").map((b) => b.textContent.trim());
    expect(sorts).toEqual(["Título", "Álbum", "Añadido", "Duración"]);
  });

  it("en un álbum tampoco se ordena por Álbum: esa columna no está", async () => {
    await act(() => render(<SortableHead kind="alb" sort={null} onSort={noop} />, dom.root));
    const sorts = dom.root.tags("button").map((b) => b.textContent.trim());
    expect(sorts).toEqual(["Título", "Añadido", "Duración"]);
  });

  it("la fila pinta el álbum y la fecha de cuando se añadió", async () => {
    await act(() => render(row({ table: "trk" }), dom.root));
    const text = dom.root.textContent;
    expect(text).toContain("El mal querer");
    expect(text).toMatch(/12\s+nov/);
  });

  it("la fila de un álbum (alb) no repite el álbum y sí pinta la fecha", async () => {
    await act(() => render(row({ table: "alb", sub: "" }), dom.root));
    const text = dom.root.textContent;
    expect(text).not.toContain("El mal querer");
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

/* T58: en una ventana de PC estrecha la portada de 280 px al lado dejaba el
   título de cada canción en 0 px. La ficha (.dpage) y su tabla (.dmain) son
   contenedores: por debajo de 980 px la portada pasa encima, y la tabla quita
   «Verificación» por debajo de 760 px y también «Añadido» por debajo de 620. */
describe("la tabla de la ficha se estrecha sin aplastar el título", () => {
  const css = readFileSync(new URL("./pages.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

  /* El cuerpo de `@container <name> (max-width: <px>px) { ... }`. */
  const container = (name, px) => {
    const at = css.indexOf(`@container ${name} (max-width: ${px}px) {`);
    if (at < 0) return null;
    let depth = 0;
    for (let i = css.indexOf("{", at); i < css.length; i++) {
      if (css[i] === "{") depth++;
      else if (css[i] === "}" && --depth === 0) return css.slice(css.indexOf("{", at) + 1, i);
    }
    return null;
  };
  const colsOf = (body, kind) =>
    body?.match(new RegExp(`\\.thd--${kind},\\s*(?:\\.\\w[\\w-]*\\s+)?\\.srow--${kind}\\s*\\{[^}]*--cols:\\s*([^;]+);`))?.[1];
  /* Pistas de la rejilla: palabras de primer nivel (minmax(0, 2fr) es una). */
  const tracks = (cols) => cols.replace(/\([^)]*\)/g, "()").trim().split(/\s+/).length;
  const hides = (body) => [...(body || "").matchAll(/\.dmain \.(c-[a-z]+)\s*\{\s*display:\s*none;?\s*\}/g)].map((m) => m[1]);

  /* Cada tramo: el corte, las columnas que se van y las --cols que mandan. */
  const TRAMOS = [[null, []], ["759.98", ["c-ver"]], ["619.98", ["c-ver", "c-add"]]];
  const cuts = TRAMOS.filter(([px]) => px).map(([px]) => px);
  const hiddenAt = (px) => cuts.filter((c) => px && Number(c) >= Number(px)).flatMap((c) => hides(container("dtable", c)));
  const colsAt = (kind, px) =>
    [...cuts].filter((c) => px && Number(c) >= Number(px)).sort((a, b) => a - b)
      .map((c) => colsOf(container("dtable", c), kind)).find(Boolean) || colsOf(css, kind);

  const visible = async (node, px) => {
    await act(() => render(node, dom.root));
    const hidden = hiddenAt(px);
    const n = dom.root.childNodes[0].childNodes.filter((c) => !hidden.some((h) => c.has?.(h))).length;
    await act(() => render(null, dom.root));
    return n;
  };

  it("la ficha y la tabla son contenedores y la portada se encoge por debajo de 980 px", () => {
    expect(css).toMatch(/\.dpage\s*\{[^}]*container:\s*dpage \/ inline-size;/);
    expect(css).toMatch(/\.dmain\s*\{[^}]*container:\s*dtable \/ inline-size;/);
    expect(container("dpage", "979.98")).toMatch(/\.dhero\s*\{[^}]*--hero-h:\s*180px;/);
  });

  /* G9: en una columna de 240 px un titulo largo se partia a mitad de palabra y
     empujaba «Reproducir» fuera de la pantalla. */
  it("en escritorio la portada va encima, con el título al lado y como mucho cuatro líneas", () => {
    const pc = css.slice(css.indexOf("@media (--pc)"));
    expect(css).not.toMatch(/grid-template-columns:\s*var\(--hero-h\)/);
    expect(pc).toMatch(/\.dhero\s*\{[^}]*flex-direction:\s*row;/);
    expect(pc.match(/\.dhero\s*\{[^}]*\}/)[0]).not.toMatch(/sticky/);
    const title = css.match(/\.dhero h1\s*\{([^}]*)\}/)[1];
    expect(title).toMatch(/overflow-wrap:\s*break-word;/);
    expect(title).toMatch(/-webkit-line-clamp:\s*4;/);
  });

  it.each(TRAMOS)("por debajo de %s px se van %j, y el título y el álbum se quedan", (px, gone) => {
    expect(hiddenAt(px).sort()).toEqual([...gone].sort());
  });

  it("las celdas que se esconden llevan su clase en la cabecera y en cada fila", async () => {
    const classes = async (node) => {
      await act(() => render(node, dom.root));
      const out = dom.root.childNodes[0].childNodes.map((c) => ["c-add", "c-ver"].filter((k) => c.has?.(k)).join(""));
      await act(() => render(null, dom.root));
      return out;
    };
    for (const kind of ["trk", "lst", "alb"]) {
      const head = await classes(<SortableHead kind={kind} sort={null} onSort={noop} />);
      expect(head.filter(Boolean)).toEqual(["c-add", "c-ver"]);
      expect(await classes(ROWS[kind]())).toEqual(head);
    }
    expect(await classes(<MissingRow num={3} title="Candy" table="alb" />))
      .toEqual(await classes(<SortableHead kind="alb" sort={null} onSort={noop} />));
  });

  it.each(TRAMOS.flatMap(([px]) => ["trk", "lst", "alb"].map((kind) => [kind, px])))(
    "%s por debajo de %s px: cabecera y filas pintan tantas celdas como columnas",
    async (kind, px) => {
      const cols = tracks(colsAt(kind, px));
      expect(await visible(<SortableHead kind={kind} sort={null} onSort={noop} />, px)).toBe(cols);
      expect(await visible(ROWS[kind](), px)).toBe(cols);
      if (kind === "alb") expect(await visible(<MissingRow num={3} title="Candy" table="alb" />, px)).toBe(cols);
    }
  );

  it("en Todas tus canciones se va Verificación y después el álbum, sin dejar columnas vacías", async () => {
    await act(() => render(<SortableHead kind="lib" sort={null} onSort={noop} />, dom.root));
    const cells = dom.root.childNodes[0].childNodes;
    const left = (gone) => cells.filter((c) => !gone.some((k) => c.has?.(k))).length;
    const full = css.match(/\.srow--t\.srow--lib\s*\{[^}]*--cols:\s*([^;]+);/)[1];
    const cols = (px) => container("ltable", px).match(/\.srow--t\.srow--lib\s*\{[^}]*--cols:\s*([^;]+);/)[1];
    expect(left([])).toBe(tracks(full));
    expect(left(["c-ver"])).toBe(tracks(cols("759.98")));
    expect(left(["c-ver", "c-alb"])).toBe(tracks(cols("619.98")));
    await act(() => render(null, dom.root));
  });
});
