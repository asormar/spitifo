import { beforeEach, describe, expect, it, vi } from "vitest";
import render from "preact-render-to-string";
import DetailPage from "./Detail.jsx";
import { mergeAlbumTracks } from "./albumTracks.js";
import { sortRows } from "./libraryView.js";
import { buildIndex } from "./home.js";
import { normalizeLibrary } from "./library.js";
import { tracksFor } from "../player/savedTrack.js";

/* Sin DOM no corren effects ni clics: se inyectan la lista de iTunes y el orden
   de columna, se pintan todas las filas y se llama al onClick de los botones. */
const seen = vi.hoisted(() => ({ acts: null, rows: [], sort: null }));
const TRACKS = vi.hoisted(() =>
  ["Intro", "Zamba", "Aire", "Interludio", "Mango"].map((title, i) => ({
    title,
    extra: { disc_number: 1, track_number: i + 1 },
  }))
);

vi.mock("./albumTracks.js", async (original) => {
  const real = await original();
  return { ...real, mergeAlbumTracks: (songs, list) => real.mergeAlbumTracks(songs, list ?? TRACKS) };
});
vi.mock("./libraryView.js", async (original) => {
  const real = await original();
  return { ...real, sortRows: (rows, sort) => real.sortRows(rows, seen.sort ?? sort) };
});
vi.mock("../app/useNav.js", () => ({ useNav: () => ({ stack: [], tab: "home" }) }));
vi.mock("../shared/viewport.js", () => ({ usePc: () => false, isPc: () => false }));
vi.mock("./VirtualList.jsx", () => ({
  default: ({ count, renderRow }) => <>{Array.from({ length: count }, (_, i) => renderRow(i, false))}</>,
}));
vi.mock("./DetailHero.jsx", () => ({
  default: ({ acts }) => {
    seen.acts = acts;
    return null;
  },
}));

const file = (track_no, title) => ({
  key: `Banda/${title}.mp3`, kind: "audio", title, artist: "Banda", album: "Disco",
  track_no, disc_no: 1, album_id: "11",
});
/* En la biblioteca faltan las pistas 1 y 4 del disco. */
const entries = normalizeLibrary([file(2, "Zamba"), file(3, "Aire"), file(5, "Mango")]);
const index = buildIndex(entries);
const byKey = new Map(entries.map((e) => [e.key, e]));
const savedById = new Map();

function open() {
  const playGroup = vi.fn();
  const song = (entry, list) => {
    seen.rows.push({ entry, list });
    return null;
  };
  render(
    <DetailPage
      view={{ type: "album", id: index.albums[0].id }}
      index={index} byKey={byKey} savedById={savedById}
      lists={[]} listsReady storage={null} active
      ctx={{ song, playGroup }}
    />
  );
  return playGroup;
}

const press = (label) =>
  [seen.acts.props.children]
    .flat()
    .find((b) => b && [b.props.children].flat().includes(label))
    .props.onClick();

/* La cola que arma ListenProvider a partir de lo que recibe. */
const queueOf = (list) => tracksFor(list, byKey, savedById, (key) => key);
const titles = (list) => queueOf(list).map((t) => t.title);

describe("album queue", () => {
  beforeEach(() => {
    seen.acts = null;
    seen.rows = [];
    seen.sort = null;
  });

  it.each([
    ["Reproducir", false],
    ["Aleatorio", true],
  ])("%s queues only owned songs, in the shown order", (label, shuffle) => {
    const playGroup = open();
    press(label);
    const [group, shuffled] = playGroup.mock.calls[0];
    expect(shuffled).toBe(shuffle);
    expect(titles(group)).toEqual(["Zamba", "Aire", "Mango"]);
    expect(queueOf(group).every((t) => t.meta === "Banda · Disco" && !t.src.startsWith("missing:"))).toBe(true);
  });

  it("tapping the third row plays that song", () => {
    open();
    /* Filas: Intro (falta), Zamba, Aire. La primera falta, asi que "Aire" es
       la segunda llamada a ctx.song y la segunda de la cola. */
    const { entry, list } = seen.rows[1];
    expect(entry.title).toBe("Aire");
    const queue = queueOf(list);
    const at = queue.findIndex((t) => t.key === entry.key);
    expect(at).toBe(1);
    expect(queue[at].title).toBe("Aire");
    expect(titles(list)).toEqual(["Zamba", "Aire", "Mango"]);
  });

  it("queues in the sorted order when a column sorts the album", () => {
    seen.sort = { key: "title", dir: 1 };
    const playGroup = open();
    press("Reproducir");
    expect(titles(playGroup.mock.calls[0][0])).toEqual(["Aire", "Mango", "Zamba"]);
    expect(seen.rows.map((r) => r.entry.title)).toEqual(["Aire", "Mango", "Zamba"]);
  });

  it.each([1, -1])("sorting by title reorders wrapped rows, missing ones last (dir %i)", (dir) => {
    const { rows } = mergeAlbumTracks(entries, TRACKS);
    const sorted = sortRows(rows, { key: "title", dir });
    const owned = dir === 1 ? ["Aire", "Mango", "Zamba"] : ["Zamba", "Mango", "Aire"];
    expect(sorted.map((r) => r.entry?.title ?? r.title)).toEqual([...owned, "Intro", "Interludio"]);
  });
});

describe("sortRows y filterByDownload con filas envueltas", () => {
  it("en orden descendente los empates conservan su orden", async () => {
    const { sortRows } = await import("./libraryView.js");
    const rows = [
      { type: "entry", key: "a", entry: { key: "a", title: "Mismo" } },
      { type: "entry", key: "b", entry: { key: "b", title: "Mismo" } },
      { type: "entry", key: "c", entry: { key: "c", title: "Otro" } },
    ];
    const out = sortRows(rows, { key: "title", dir: -1 }).map((r) => r.key);
    expect(out).toEqual(["c", "a", "b"]);
  });

  it("el filtro de descargas mira la cancion de una fila envuelta", async () => {
    const { filterByDownload } = await import("./library.js");
    const rows = [
      { entry: { key: "a", downloaded: true }, plays: 3 },
      { entry: { key: "b", downloaded: false }, plays: 1 },
    ];
    expect(filterByDownload(rows, "downloaded").map((r) => r.entry.key)).toEqual(["a"]);
    expect(filterByDownload(rows, "stream").map((r) => r.entry.key)).toEqual(["b"]);
    expect(filterByDownload([{ key: "x", downloaded: true }], "downloaded")).toHaveLength(1);
  });
});
