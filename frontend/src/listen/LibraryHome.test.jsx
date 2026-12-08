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
vi.mock("./libraryView.js", async (importOriginal) => ({
  ...await importOriginal(),
  libraryView: { use: () => [{ library: view }, () => {}] },
}));
vi.mock("./PlaylistTools.jsx", () => ({ FolderRow: () => null, ViewSwitch: () => null }));
vi.mock("./PlaylistPicker.jsx", () => ({ NameField: () => null }));
vi.mock("./playlists.js", () => ({ playlists: {} }));
vi.mock("./art.js", () => ({ useArtRecord: () => null }));
const savedState = { byId: new Map() };
vi.mock("./saved.js", () => ({ useSaved: (selector) => selector(savedState) }));
vi.mock("../player/engine.js", () => ({
  engine: { subscribeState: () => () => {}, getState: () => ({ source: null, playing: false }) },
}));

import LibraryHome from "./LibraryHome.jsx";
import { buildIndex } from "./home.js";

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
  { id: "p1", name: "Verano", keys: entries.map((e) => e.key) },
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
const mount = async (nextView, filter) => {
  view = nextView;
  await act(() => render(null, root));
  await act(() => render(<LibraryHome model={model} ctx={ctx} />, root));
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
    expect(texts("sh2")).toEqual(heads);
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

describe("estantes de Tu biblioteca en el teléfono", () => {
  beforeEach(() => { pc = false; });

  it("en lista, las tres secciones van en filas", async () => {
    await mount("list");
    expect(texts("sh2")).toEqual(["Tus listas", "Artistas", "Álbumes"]);
    expect(rows()).toEqual([FOLDER, ...LISTS, ...ARTISTS, ...AZ_ALBUMS]);
    expect(all("shelf")).toHaveLength(0);
  });

  it("en cuadrícula, las mismas listas, artistas y álbumes van en tarjetas", async () => {
    await mount("grid");
    expect(rows()).toEqual([]);
    expect(texts("card__t")).toEqual([...LISTS, ...ARTISTS, ...AZ_ALBUMS].map((r) => r[0]));
  });
});
