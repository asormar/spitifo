import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDom, tap } from "../shared/fakeDom.testkit.js";

/* Sin jsdom: la biblioteca se monta en un DOM minimo para tocar los chips. */
let pc = true;
let view = "list";
const open = vi.fn();

vi.mock("../shared/viewport.js", () => ({ usePc: () => pc }));
vi.mock("../app/useNav.js", () => ({ useNav: () => ({ tab: "library" }) }));
/* «Hechas para ti» tiene sus pruebas en made/. */
vi.mock("../made/MadeSlot.jsx", () => ({ default: () => null }));
vi.mock("./libraryView.js", async (importOriginal) => ({
  ...await importOriginal(),
  libraryView: { use: () => [{ library: view }, () => {}] },
}));
vi.mock("./PlaylistTools.jsx", () => ({
  FolderRow: ({ onNew }) => <i role="new-folder" onClick={onNew} />, ViewSwitch: () => null,
}));
vi.mock("./PlaylistPicker.jsx", async (importOriginal) => ({
  ...await importOriginal(),
  NameField: ({ placeholder, onSubmit }) => <i role="name" title={placeholder} onClick={() => onSubmit("Viajes")} />,
}));
const openNewList = vi.fn();
vi.mock("./newList.js", () => ({ openNewList: (...args) => openNewList(...args) }));
const made = vi.hoisted(() => ({ createFolder: vi.fn(() => "f9"), settled: vi.fn() }));
vi.mock("./playlists.js", async (original) => ({
  ...await original(), playlists: made, usePlaylists: (selector) => selector({ list: lists }),
}));
vi.mock("./art.js", () => ({ useArtRecord: () => null }));
const savedState = { byId: new Map(), book: new Map() };
vi.mock("./saved.js", () => ({ useSaved: (selector) => selector(savedState) }));
let sounding = { source: null, playing: false };
vi.mock("../player/engine.js", () => ({
  engine: { subscribeState: () => () => {}, getState: () => sounding },
}));

import LibraryHome from "./LibraryHome.jsx";
import { buildIndex } from "./home.js";
import { albumSource, artistSource } from "./library.js";

const song = (artist, album, title, added) => ({
  key: `${artist}/${album}/${title}.mp3`, artist, album, title, added,
});
const entries = [
  song("ROSALÍA", "MOTOMAMI", "Saoko", 3),
  song("ROSALÍA", "MOTOMAMI", "Candy", 2),
  song("Imagine Dragons", "Evolve", "Believer", 1),
];
const lists = [
  { id: "f1", name: "Fiesta", is_folder: true, keys: ["p1"] },
  { id: "p1", name: "Verano", folder_id: "f1", keys: entries.map((e) => e.key) },
  { id: "p2", name: "Domingo", keys: [entries[0].key] },
];
const model = {
  index: buildIndex(entries),
  entries,
  lists,
  listsReady: true,
  byKey: new Map(entries.map((e) => [e.key, e])),
  storage: "este equipo",
};
const ctx = { open, show: vi.fn(), playGroup: vi.fn() };

let root;
beforeEach(() => {
  pc = true;
  view = "list";
  open.mockClear();
  openNewList.mockClear();
  sounding = { source: null, playing: false };
  const dom = fakeDom();
  vi.stubGlobal("document", dom.document);
  root = dom.root;
});
afterEach(async () => {
  await act(() => render(null, root));
  vi.unstubAllGlobals();
});

const all = (name, from = root) => from.find((n) => n.has(name));
const press = (button) => act(() => tap(button));
const mount = async (nextView, filter, using = model) => {
  view = nextView;
  await act(() => render(null, root));
  await act(() => render(<LibraryHome model={using} ctx={ctx} />, root));
  if (filter && filter !== "Todo") {
    await press(all("chip").find((c) => c.textContent.startsWith(filter)));
  }
};
const texts = (cls) => all(cls).map((n) => n.textContent);
const rows = () => all("lrow").map((r) => [all("lrow__t", r)[0].textContent, all("lrow__s", r)[0].textContent]);
const FOLDER = ["Fiesta", "Carpeta · 1 lista"];
const LISTS = [["Verano", "Lista · 3 canciones"], ["Domingo", "Lista · 1 canción"]];
const ARTISTS = [["ROSALÍA", "Artista · 2 canciones"], ["Imagine Dragons", "Artista · 1 canción"]];
const ALBUMS = [["MOTOMAMI", "Álbum · ROSALÍA"], ["Evolve", "Álbum · Imagine Dragons"]];

/* Con un filtro, la cuadricula ordena por nombre; en "Todo" y en los estantes,
   primero lo mas escuchado o reciente. */
const AZ_ARTISTS = [...ARTISTS].reverse();
const AZ_ALBUMS = [...ALBUMS].reverse();

describe("vista de lista de Tu biblioteca en escritorio", () => {
  const cases = [
    ["Todo", [FOLDER, ...LISTS, ...ARTISTS, ...ALBUMS], ["Listas", "Artistas", "Álbumes"]],
    ["Listas", [FOLDER, ...LISTS], []],
    ["Artistas", AZ_ARTISTS, []],
    ["Álbumes", AZ_ALBUMS, []],
  ];
  it.each(cases)("con «%s» pinta lo mismo que la cuadrícula", async (filter, expected, heads) => {
    await mount("grid", filter);
    const cards = texts("card__t");
    await mount("list", filter);
    expect(rows()).toEqual(expected);
    /* Las carpetas van como fila en la lista; en la cuadrícula, sobre ella. */
    expect(rows().map((r) => r[0]).filter((name) => name !== "Fiesta")).toEqual(cards);
    expect(texts("sh2").filter((t) => t !== "Carpetas")).toEqual(heads);
  });

  it("la fila de un artista lleva portada redonda y abre su ficha", async () => {
    await mount("list", "Artistas");
    const row = all("lrow")[0];
    expect(all("cv--round", row)).toHaveLength(1);
    await press(row);
    const artist = model.index.artists.find((a) => a.name === "Imagine Dragons");
    expect(open).toHaveBeenCalledWith({ type: "artist", id: artist.id, name: artist.name });
  });

  it("la fila de un álbum lleva portada cuadrada y abre su ficha", async () => {
    await mount("list", "Álbumes");
    const row = all("lrow")[0];
    expect(all("cv", row)).toHaveLength(1);
    expect(all("cv--round", row)).toHaveLength(0);
    await press(row);
    const album = model.index.albums[0];
    expect(open).toHaveBeenCalledWith({ type: "album", id: album.id, name: album.name });
  });
});

/* T92.4: el encabezado sobre las carpetas se llama «Carpetas» y es un h2 (sin
   salto desde el h1 de la página). */
describe("el encabezado «Carpetas»", () => {
  it.each([true, false])("en %s es un h2 y no hay h3", async (onPc) => {
    pc = onPc;
    await mount("list", onPc ? "Todo" : undefined);
    expect(root.tags("h2").map((n) => n.textContent)).toContain("Carpetas");
    expect(root.tags("h3")).toHaveLength(0);
    expect(root.tags("h2").map((n) => n.textContent)).not.toContain("Tu biblioteca");
  });
});

describe("estantes de Tu biblioteca en el teléfono", () => {
  beforeEach(() => { pc = false; });

  it("en lista, las tres secciones van en filas", async () => {
    await mount("list");
    expect(texts("sh2")).toEqual(["Carpetas", "Tus listas", "Artistas", "Álbumes"]);
    expect(rows()).toEqual([FOLDER, ...LISTS, ...ARTISTS, ...AZ_ALBUMS]);
    expect(all("shelf")).toHaveLength(0);
  });

  it("en cuadrícula, las mismas listas, artistas y álbumes van en tarjetas", async () => {
    await mount("grid");
    expect(rows()).toEqual([]);
    expect(texts("card__t")).toEqual([...LISTS, ...ARTISTS, ...AZ_ALBUMS].map((r) => r[0]));
  });
});

const createRow = () => all("lrow").filter((r) => r.textContent === "Crear tu primera lista");
const without = (more) => ({ ...model, lists: [], ...more });

describe("vista de lista sin listas: «Crear tu primera lista»", () => {
  it.each([
    ["escritorio, «Todo»", true, "Todo"],
    ["escritorio, «Listas»", true, "Listas"],
    ["teléfono", false, undefined],
  ])("en %s la ofrece y abre la misma acción que la cuadrícula", async (_, onPc, filter) => {
    pc = onPc;
    await mount("list", filter, without());
    expect(createRow()).toHaveLength(1);
    await press(createRow()[0]);
    expect(openNewList).toHaveBeenCalledWith(null, ctx);
  });

  it("en «Todo» va bajo el título «Listas», antes de artistas y álbumes", async () => {
    await mount("list", "Todo", without());
    expect(texts("sh2")).toEqual(["Carpetas", "Listas", "Artistas", "Álbumes"]);
    expect(all("lrow")[0].textContent).toBe("Crear tu primera lista");
  });

  it.each(["Artistas", "Álbumes"])("con «%s» no sale", async (filter) => {
    await mount("list", filter, without());
    expect(createRow()).toHaveLength(0);
  });

  it("con alguna lista, aunque esté en una carpeta, no sale", async () => {
    await mount("list", "Todo");
    expect(createRow()).toHaveLength(0);
    await mount("list", "Todo", without({ lists: [lists[0], { ...lists[1], folder_id: "f1" }] }));
    expect(createRow()).toHaveLength(0);
  });

  it("con las listas aún cargando no sale", async () => {
    await mount("list", "Todo", without({ listsReady: false }));
    expect(createRow()).toHaveLength(0);
  });
});

/* La cuadrícula ofrece lo mismo que la lista: en el teléfono (su rejilla es la
   de «Tus listas») y en PC con «Todo» o «Listas». */
describe("cuadrícula sin listas: «Crear tu primera lista»", () => {
  const createCard = () => all("card").filter((c) => c.textContent.includes("Crear tu primera lista"));

  it.each([
    ["escritorio, «Todo»", true, "Todo"],
    ["escritorio, «Listas»", true, "Listas"],
    ["teléfono", false, undefined],
  ])("en %s la ofrece", async (_, onPc, filter) => {
    pc = onPc;
    await mount("grid", filter, without());
    expect(createCard()).toHaveLength(1);
  });

  it.each(["Artistas", "Álbumes"])("con «%s» no sale", async (filter) => {
    pc = true;
    await mount("grid", filter, without());
    expect(createCard()).toHaveLength(0);
  });

  it("con alguna lista o con las listas cargando no sale", async () => {
    pc = false;
    await mount("grid");
    expect(createCard()).toHaveLength(0);
    await mount("grid", undefined, without({ listsReady: false }));
    expect(createCard()).toHaveLength(0);
  });
});

describe("vista de lista: la marca de lo que suena", () => {
  const marked = () => all("lrow--playing").map((r) => all("lrow__t", r)[0].textContent);
  const bars = () => all("lrow--playing").flatMap((r) => all("eq", r));
  const cases = [
    ["un álbum", albumSource("ROSALÍA", "MOTOMAMI"), "MOTOMAMI"],
    ["un álbum con otras mayúsculas y tildes", albumSource("Rosalia", "Motomami"), "MOTOMAMI"],
    ["un artista", artistSource("Imagine Dragons"), "Imagine Dragons"],
    ["una lista", "list:Verano", "Verano"],
  ];

  it.each(cases)("marca %s, con las barras en marcha", async (_, source, name) => {
    sounding = { source, playing: true };
    await mount("list", "Todo");
    expect(marked()).toEqual([name]);
    expect(bars()).toHaveLength(1);
    expect(bars()[0].attrs["data-on"]).toBeDefined();
  });

  it.each(cases)("en pausa, %s sigue marcado con las barras quietas", async (_, source, name) => {
    sounding = { source, playing: false };
    await mount("list", "Todo");
    expect(marked()).toEqual([name]);
    expect(bars()[0].attrs["data-on"]).toBeUndefined();
  });

  it("también en el teléfono", async () => {
    pc = false;
    sounding = { source: albumSource("ROSALÍA", "MOTOMAMI"), playing: true };
    await mount("list");
    expect(marked()).toEqual(["MOTOMAMI"]);
  });

  it("un álbum del mismo nombre de otro artista no se marca", async () => {
    sounding = { source: albumSource("Otro", "MOTOMAMI"), playing: true };
    await mount("list", "Todo");
    expect(marked()).toEqual([]);
  });
});

describe("vista de lista: la portada de una lista es la de la cuadrícula", () => {
  const covers = [1, 2, 3, 4].map((n) => ({ ...song("A", "B", `c${n}`, n), thumbKey: `c${n}.jpg` }));
  const withCovers = (list) => ({
    ...model,
    lists: [{ id: "p9", name: "Mosaico", keys: covers.map((e) => e.key), ...list }],
    byKey: new Map(covers.map((e) => [e.key, e])),
  });
  const imgs = async (list) => {
    await mount("list", "Listas", withCovers(list));
    const row = all("lrow")[0];
    expect(all("mos", row)).toHaveLength(1);
    return row.tags("img").map((i) => i.src || i.attrs.src);
  };

  it("con cuatro portadas, las cuatro", async () => {
    expect(await imgs()).toHaveLength(4);
  });

  it("con menos de cuatro, una sola", async () => {
    expect(await imgs({ keys: covers.slice(0, 2).map((e) => e.key) })).toHaveLength(1);
  });

  it("con portada elegida, esa", async () => {
    const found = await imgs({ cover_key: "elegida.jpg" });
    expect(found).toHaveLength(1);
    expect(found[0]).toContain("elegida.jpg");
  });
});

/* M1 y M5: la carpeta se anuncia creada cuando lo está, no antes. */
describe("nueva carpeta", () => {
  it.each([[true, 1], [false, 0]])("si el servidor responde %s, %i avisos de creada", async (ok, n) => {
    ctx.show.mockClear();
    let done;
    made.settled.mockReturnValue(new Promise((r) => { done = r; }));
    await mount("list");
    const part = (role) => root.find((n) => n.attrs.role === role)[0];
    await press(part("new-folder"));
    expect(part("name").attrs.title).toBe("Nombre de la carpeta");
    await press(part("name"));
    expect(ctx.show).not.toHaveBeenCalled();
    await act(async () => done(ok));
    expect(ctx.show).toHaveBeenCalledTimes(n);
  });

  it("en el teléfono, la cifra de listas no cuenta las carpetas", async () => {
    pc = false;
    await mount("list");
    expect(all("tile")[0].textContent).toBe("2Listas");
  });
});
