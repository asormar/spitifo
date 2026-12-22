import { describe, expect, it } from "vitest";
import {
  albumTone,
  artistSub,
  albumOrder,
  buildIndex,
  continueItems,
  entryTone,
  finishedItems,
  greeting,
  GRID_ALL,
  homeGreeting,
  libraryCounts,
  libraryGrid,
  progressLabel,
  toggleFilter,
  toneOf,
  minutes,
  mosaicTones,
  plural,
  queryTerms,
  recentAlbums,
  recentEntries,
  relevance,
  searchLibrary,
  searchSongs,
  shortcutEntries,
  sortEntries,
  topArtists,
  topItems,
  withFollowed,
} from "./home.js";
import { normalizeLibrary } from "./library.js";

const file = (key, artist, title, extra = {}) => ({
  key,
  filename: `${title}.mp3`,
  folder: artist,
  artist,
  title,
  kind: "audio",
  duration_s: 200,
  modified: 1000,
  has_audio: true,
  ...extra,
});

const LIB = normalizeLibrary([
  file("rosalia/saoko", "Rosalía", "Saoko", { album: "Motomami", modified: 10 }),
  file("rosalia/candy", "Rosalía", "Candy", { album: "Motomami", modified: 11 }),
  file("rosalia/malamente", "Rosalía", "Malamente", { album: "El mal querer", modified: 5 }),
  file("soda/musica", "Soda Stereo", "De música ligera", { album: "Canción animal", modified: 30 }),
  file("soda/signos", "Soda Stereo", "Signos", { album: "Signos", modified: 20 }),
  file("bb/titi", "Bad Bunny", "Tití me preguntó", { album: "Un verano sin ti", modified: 40 }),
  file("zoe/azul", "Zoé", "Azul", { modified: 2 }),
  file("zoe/video", "Zoé", "Azul en vivo", { kind: "video", modified: 50 }),
]);
const byKey = new Map(LIB.map((e) => [e.key, e]));
const INDEX = buildIndex(LIB);

describe("relevance", () => {
  it("ranks exact over prefix over word-prefix over contains, ignoring accents", () => {
    expect(relevance("Rosalía", "rosalia")).toBe(100);
    expect(relevance("Rosalía Vega", "rosalia")).toBe(80);
    expect(relevance("Un verano sin ti", "sin")).toBe(60);
    expect(relevance("Motomami", "tom")).toBe(40);
    expect(relevance("Motomami", "zzz")).toBe(0);
  });

  it("is 0 for an empty query or name", () => {
    expect(relevance("algo", "")).toBe(0);
    expect(relevance("", "algo")).toBe(0);
  });
});

describe("queryTerms", () => {
  it("folds, splits on whitespace and drops empties", () => {
    expect(queryTerms("  Música   LIGERA ")).toEqual(["musica", "ligera"]);
    expect(queryTerms("   ")).toEqual([]);
  });
});

describe("searchLibrary", () => {
  const lists = [
    { id: "p1", name: "Para correr", keys: ["rosalia/saoko"] },
    { id: "p2", name: "Rock en español", keys: [] },
  ];

  it("returns nothing for an empty query", () => {
    const r = searchLibrary(INDEX, "  ", { lists });
    expect(r.empty).toBe(true);
    expect(r.best).toBeNull();
    expect(r.songs).toEqual([]);
  });

  it("groups songs, artists, albums and lists, ignoring accents", () => {
    const r = searchLibrary(INDEX, "rosalia", { lists });
    expect(r.artists.map((a) => a.name)).toEqual(["Rosalía"]);
    expect(r.albums.map((a) => a.name).sort()).toEqual(["El mal querer", "Motomami"]);
    expect(r.songs.map((s) => s.key).sort()).toEqual([
      "rosalia/candy",
      "rosalia/malamente",
      "rosalia/saoko",
    ]);
    expect(r.lists).toEqual([]);
    expect(r.empty).toBe(false);
  });

  it("matches every term anywhere in title, artist or album", () => {
    const r = searchLibrary(INDEX, "motomami saoko");
    expect(r.songs.map((s) => s.key)).toEqual(["rosalia/saoko"]);
    expect(r.artists).toEqual([]);
  });

  it("finds lists by name", () => {
    const r = searchLibrary(INDEX, "correr", { lists });
    expect(r.lists.map((p) => p.id)).toEqual(["p1"]);
    expect(r.songs).toEqual([]);
    expect(r.empty).toBe(false);
  });

  it("is empty when nothing matches", () => {
    const r = searchLibrary(INDEX, "xyzzy", { lists });
    expect(r.empty).toBe(true);
    expect(r.best).toBeNull();
  });

  it("orders songs by name relevance, then by plays", () => {
    const r = searchLibrary(INDEX, "signos", { plays: {} });
    expect(r.songs[0].key).toBe("soda/signos");

    const tie = searchLibrary(INDEX, "azul", { plays: { "zoe/video": 9, "zoe/azul": 1 } });
    /* "Azul" es exacto (100) y "Azul en vivo" solo empieza por ella (80). */
    expect(tie.songs.map((s) => s.key)).toEqual(["zoe/azul", "zoe/video"]);

    const tie2 = searchLibrary(INDEX, "rosalia", { plays: { "rosalia/candy": 5 } });
    expect(tie2.songs[0].key).toBe("rosalia/candy");
  });

  describe("searchSongs", () => {
    it("is empty for a blank query", () => {
      expect(searchSongs(INDEX, "  ")).toEqual([]);
    });

    it("returns the same ordered songs as searchLibrary", () => {
      const plays = { "zoe/video": 9, "zoe/azul": 1, "rosalia/candy": 5 };
      for (const q of ["azul", "rosalia", "signos", "motomami saoko", "xyzzy"]) {
        expect(searchSongs(INDEX, q, plays)).toEqual(searchLibrary(INDEX, q, { plays }).songs);
      }
    });

    it("orders by title relevance, then by plays", () => {
      expect(searchSongs(INDEX, "azul", { "zoe/video": 9, "zoe/azul": 1 }).map((s) => s.key)).toEqual([
        "zoe/azul",
        "zoe/video",
      ]);
      expect(searchSongs(INDEX, "rosalia", { "rosalia/candy": 5 })[0].key).toBe("rosalia/candy");
    });
  });

  describe("best result", () => {
    it("prefers the artist over an equally named album or song", () => {
      const lib = buildIndex(
        normalizeLibrary([
          file("a/1", "Signos", "Algo", { album: "Otra cosa" }),
          file("b/1", "Soda Stereo", "Signos", { album: "Signos" }),
        ])
      );
      const best = searchLibrary(lib, "signos").best;
      expect(best.kind).toBe("artist");
      expect(best.item.name).toBe("Signos");
    });

    it("prefers an exact album over a song that only contains the query", () => {
      const best = searchLibrary(INDEX, "motomami").best;
      expect(best.kind).toBe("album");
      expect(best.item.name).toBe("Motomami");
    });

    it("picks a song when its title is the closest match", () => {
      const best = searchLibrary(INDEX, "saoko").best;
      expect(best.kind).toBe("song");
      expect(best.item.key).toBe("rosalia/saoko");
    });

    it("falls back to the first artist, album or song when no name matches", () => {
      /* "saoko rosalia" cruza titulo y artista: ningun nombre la contiene. */
      const best = searchLibrary(INDEX, "saoko rosalia").best;
      expect(best.kind).toBe("song");
      expect(best.item.key).toBe("rosalia/saoko");
      expect(best.score).toBe(0);

      /* El album casa por su nombre y su artista, y va antes que las canciones. */
      const fromAlbum = searchLibrary(INDEX, "motomami rosalia").best;
      expect(fromAlbum.kind).toBe("album");
      expect(fromAlbum.item.name).toBe("Motomami");
    });
  });
});

describe("sortEntries", () => {
  it("sorts A-Z by title without touching the input", () => {
    const before = LIB.map((e) => e.key);
    const out = sortEntries(LIB, "az");
    expect(out[0].title).toBe("Azul");
    expect(out.map((e) => e.title).slice(0, 3)).toEqual(["Azul", "Azul en vivo", "Candy"]);
    expect(LIB.map((e) => e.key)).toEqual(before);
  });

  it("sorts by artist, then by title", () => {
    const out = sortEntries(LIB, "artist").map((e) => e.key);
    expect(out.slice(0, 1)).toEqual(["bb/titi"]);
    expect(out.slice(1, 4)).toEqual(["rosalia/candy", "rosalia/malamente", "rosalia/saoko"]);
  });

  it("sorts recent with the newest first and keeps ties in order", () => {
    const out = sortEntries(LIB, "recent").map((e) => e.key);
    expect(out[0]).toBe("zoe/video");
    expect(out[1]).toBe("bb/titi");
    const ties = sortEntries(
      normalizeLibrary([file("1", "A", "x", { modified: 7 }), file("2", "A", "y", { modified: 7 })]),
      "recent"
    );
    expect(ties.map((e) => e.key)).toEqual(["1", "2"]);
  });

  it("falls back to recent for an unknown mode", () => {
    expect(sortEntries(LIB, "otro")[0].key).toBe("zoe/video");
  });

  it("caches the sorted array by (entries, mode): same library, same mode, same reference", () => {
    expect(sortEntries(LIB, "az")).toBe(sortEntries(LIB, "az"));
    expect(sortEntries(LIB, "az")).not.toBe(sortEntries(LIB, "artist"));
  });

  it("a different library array does not reuse another one's cached sort", () => {
    const other = LIB.slice();
    expect(sortEntries(other, "az")).not.toBe(sortEntries(LIB, "az"));
    expect(sortEntries(other, "az")).toEqual(sortEntries(LIB, "az"));
  });
});

describe("recentEntries", () => {
  it("returns the newest playable entries, without videos", () => {
    const keys = recentEntries(LIB, 3).map((e) => e.key);
    expect(keys).toEqual(["bb/titi", "soda/musica", "soda/signos"]);
  });

  it("handles n of 0 and larger than the library", () => {
    expect(recentEntries(LIB, 0)).toEqual([]);
    expect(recentEntries(LIB, 50)).toHaveLength(7);
  });
});

describe("topArtists and recentAlbums", () => {
  it("ranks artists by song count, then name", () => {
    const names = topArtists(INDEX.artists, 3).map((a) => a.name);
    expect(names).toEqual(["Rosalía", "Soda Stereo", "Zoé"]);
  });

  it("ranks albums by their newest song", () => {
    const names = recentAlbums(INDEX.albums, 2).map((a) => a.name);
    expect(names).toEqual(["Un verano sin ti", "Canción animal"]);
  });
});

describe("albumOrder", () => {
  it("keeps the download order and breaks ties by title", () => {
    const entries = normalizeLibrary([
      file("c", "A", "Cuarta", { modified: 5 }),
      file("a", "A", "Primera", { modified: 1 }),
      file("b", "A", "Beta", { modified: 5 }),
    ]);
    expect(albumOrder(entries).map((e) => e.key)).toEqual(["a", "b", "c"]);
  });

  it("sorts numbered tracks by disc and track, with the unnumbered last", () => {
    const entries = normalizeLibrary([
      file("late", "A", "Zeta", { album: "D", modified: 9 }),
      file("d2t10", "A", "Diez", { album: "D", modified: 5, disc_no: 2, track_no: 10 }),
      file("d1t2", "A", "Dos", { album: "D", modified: 8, disc_no: 1, track_no: 2 }),
      file("d1t1", "A", "Uno", { album: "D", modified: 7, disc_no: 1, track_no: 1 }),
      file("early", "A", "Alfa", { album: "D", modified: 2 }),
    ]);
    expect(albumOrder(entries).map((e) => e.key)).toEqual([
      "d1t1",
      "d1t2",
      "d2t10",
      "early",
      "late",
    ]);
  });

  it("uses added then title to break number ties and order the unnumbered", () => {
    const entries = normalizeLibrary([
      file("b", "A", "Zeta", { album: "D", modified: 1, disc_no: 1, track_no: 1 }),
      file("a", "A", "Alfa", { album: "D", modified: 2, disc_no: 1, track_no: 1 }),
      file("y", "A", "Y", { album: "D", modified: 4 }),
      file("x", "A", "X", { album: "D", modified: 4 }),
    ]);
    expect(albumOrder(entries).map((e) => e.key)).toEqual(["b", "a", "x", "y"]);
  });
});

describe("continueItems", () => {
  const state = {
    ready: true,
    tracks: {},
    recent: [
      { key: "rosalia/saoko", last: 30, pos: 50_000, dur: 200_000, o: "partial" },
      { key: "gone/missing", last: 29, pos: 10_000, dur: 100_000, o: "partial" },
      { key: "zoe/video", last: 28, pos: 5_000, dur: 100_000, o: "partial" },
      { key: "soda/signos", last: 27, pos: 120_000, dur: 240_000, o: "partial" },
    ],
  };

  it("maps progress in seconds and skips missing keys and videos", () => {
    const items = continueItems(state, byKey, 5);
    expect(items.map((i) => i.entry.key)).toEqual(["rosalia/saoko", "soda/signos"]);
    expect(items[0]).toMatchObject({ pos: 50, dur: 200, left: 150, pct: 25, finished: false, at: 50 });
    expect(items[1]).toMatchObject({ pct: 50, left: 120 });
  });

  it("respects the limit", () => {
    expect(continueItems(state, byKey, 1)).toHaveLength(1);
    expect(continueItems(state, byKey, 0)).toEqual([]);
  });

  it("leaves finished tracks out and refills with the next unfinished one", () => {
    const state = {
      tracks: {},
      recent: [
        { key: "zoe/azul", last: 30, pos: 195_000, dur: 200_000, o: "play" },
        { key: "rosalia/saoko", last: 29, pos: 50_000, dur: 200_000, o: "partial" },
        { key: "soda/signos", last: 28, pos: 120_000, dur: 240_000, o: "partial" },
      ],
    };
    expect(continueItems(state, byKey, 5).map((i) => i.entry.key)).toEqual([
      "rosalia/saoko",
      "soda/signos",
    ]);
    expect(continueItems(state, byKey, 1).map((i) => i.entry.key)).toEqual(["rosalia/saoko"]);
  });

  it("puts finished tracks on their own shelf", () => {
    const state = {
      tracks: {},
      recent: [
        { key: "zoe/azul", last: 5, pos: 195_000, dur: 200_000, o: "play" },
        { key: "rosalia/saoko", last: 4, pos: 50_000, dur: 200_000, o: "partial" },
      ],
    };
    const [item] = finishedItems(state, byKey, 5);
    expect(item.entry.key).toBe("zoe/azul");
    expect(item).toMatchObject({ finished: true, at: 0, pct: 98 });
    expect(finishedItems(state, byKey, 0)).toEqual([]);
  });

  it("falls back to the library duration when the record has none", () => {
    const odd = { tracks: {}, recent: [{ key: "zoe/azul", last: 5, pos: 20_000, dur: 0 }] };
    const [item] = continueItems(odd, byKey, 5);
    expect(item.dur).toBe(200);
    expect(item.pct).toBe(10);
  });

  it("is empty with no history", () => {
    expect(continueItems({ recent: [] }, byKey, 5)).toEqual([]);
    expect(continueItems(undefined, byKey, 5)).toEqual([]);
  });
});

describe("topItems", () => {
  const state = {
    recent: [],
    tracks: {
      "rosalia/saoko": { plays: 5, last: 10 },
      "rosalia/candy": { plays: 5, last: 20 },
      "soda/signos": { plays: 2, last: 5 },
      "bb/titi": { plays: 0, skips: 4, last: 50 },
      "gone/missing": { plays: 99, last: 1 },
      "zoe/video": { plays: 50, last: 1 },
    },
  };

  it("orders by plays, then by the latest event, and filters the unplayed", () => {
    const items = topItems(state, byKey, 5);
    expect(items.map((i) => i.entry.key)).toEqual([
      "rosalia/candy",
      "rosalia/saoko",
      "soda/signos",
    ]);
    expect(items.map((i) => i.plays)).toEqual([5, 5, 2]);
  });

  it("respects the limit and handles no history", () => {
    expect(topItems(state, byKey, 1)).toHaveLength(1);
    expect(topItems({ tracks: {} }, byKey, 5)).toEqual([]);
    expect(topItems(undefined, byKey, 5)).toEqual([]);
  });
});

describe("saved songs with plays under two keys", () => {
  const entry = { key: "A/a.mp3", sid: "yt:dQw4w9WgXcQ", title: "Tema", artist: "Artista", kind: "audio" };
  const merged = new Map([["A/a.mp3", entry], [entry.sid, entry]]);

  it("topItems dedupes the entry and sums its plays", () => {
    const state = {
      tracks: {
        "A/a.mp3": { plays: 2, last: 5 },
        [entry.sid]: { plays: 3, last: 9 },
      },
    };
    const items = topItems(state, merged, 5);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ entry, plays: 5, last: 9 });
  });

  /* El tope del historial saca claves de `tracks`; `plays` las conserva. */
  it("topItems also sums the plays of a key the cap dropped", () => {
    const state = {
      tracks: { [entry.sid]: { plays: 40, last: 9 } },
      plays: new Map([[entry.sid, 40], ["A/a.mp3", 1]]),
    };
    const items = topItems(state, merged, 5);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ entry, plays: 41, last: 9 });
  });

  it("topItems breaks a tie by the latest event, also for a dropped key", () => {
    const other = { key: "B/b.mp3", title: "Otra", artist: "Artista", kind: "audio" };
    const state = {
      tracks: { [other.key]: { plays: 3, last: 5 } },
      plays: new Map([[other.key, 3], ["A/a.mp3", 3]]),
      lasts: new Map([[other.key, 5], ["A/a.mp3", 9]]),
    };
    const items = topItems(state, new Map([...merged, [other.key, other]]), 5);
    expect(items.map((t) => [t.entry, t.last])).toEqual([[entry, 9], [other, 5]]);
  });

  it("topItems counts a song with both keys dropped", () => {
    const state = { tracks: {}, plays: new Map([[entry.sid, 4], ["A/a.mp3", 3]]) };
    expect(topItems(state, merged, 5)).toMatchObject([{ entry, plays: 7 }]);
  });

  it("continueItems keeps one card, the most recent listen", () => {
    const state = {
      recent: [
        { key: "A/a.mp3", last: 30, pos: 20_000, dur: 100_000 },
        { key: entry.sid, last: 20, pos: 50_000, dur: 100_000 },
      ],
    };
    const items = continueItems(state, merged, 5);
    expect(items).toHaveLength(1);
    expect(items[0].entry).toBe(entry);
    expect(items[0].pos).toBe(20);
  });
});

describe("covers", () => {
  it("gives the same tone to the same name, always in 0..63", () => {
    expect(toneOf("Rosalía")).toBe(toneOf("Rosalía"));
    expect(toneOf("Rosalía")).not.toBe(toneOf("Soda Stereo"));
    expect(toneOf("x")).toBeGreaterThanOrEqual(0);
    expect(toneOf("x")).toBeLessThan(64);
  });

  it("uses the album tone for a song with album and the artist's without", () => {
    expect(entryTone(byKey.get("rosalia/saoko"))).toBe(albumTone("Rosalía", "Motomami"));
    expect(entryTone(byKey.get("zoe/azul"))).toBe(toneOf("Zoé"));
  });

  it("builds a four-tone mosaic from the first songs still in the library", () => {
    const keys = ["gone/x", "rosalia/saoko", "soda/signos"];
    const tones = mosaicTones(keys, byKey);
    expect(tones).toHaveLength(4);
    expect(tones[0]).toBe(entryTone(byKey.get("rosalia/saoko")));
    expect(tones[1]).toBe(entryTone(byKey.get("soda/signos")));
    expect(tones[2]).toBe(tones[0]);
    expect(tones[3]).toBe(tones[0]);
  });

  it("caps the mosaic at four and is empty for a list with nothing left", () => {
    const keys = LIB.map((e) => e.key);
    expect(mosaicTones(keys, byKey)).toHaveLength(4);
    expect(mosaicTones(["gone/x"], byKey)).toEqual([]);
    expect(mosaicTones([], byKey)).toEqual([]);
  });
});

describe("labels", () => {
  it("pluralizes", () => {
    expect(plural(1, "canción", "canciones")).toBe("1 canción");
    expect(plural(0, "canción", "canciones")).toBe("0 canciones");
    expect(plural(12, "tema", "temas")).toBe("12 temas");
  });

  it("rounds minutes, at least 1, and is null without durations", () => {
    expect(minutes([{ duration: 200 }, { duration: 400 }])).toBe(10);
    expect(minutes([{ duration: 20 }])).toBe(1);
    expect(minutes([{ duration: null }])).toBeNull();
    expect(minutes([])).toBeNull();
  });
});

describe("greeting and shortcuts", () => {
  it("greets by time of day and names how many songs are ready", () => {
    expect(greeting(7)).toBe("Buenos días");
    expect(greeting(15)).toBe("Buenas tardes");
    expect(greeting(22)).toBe("Buenas noches");
    expect(greeting(3)).toBe("Buenas noches");
    expect(homeGreeting(1, 15)).toBe("Buenas tardes · 1 canción lista");
    expect(homeGreeting(42, 15)).toBe("Buenas tardes · 42 canciones listas");
  });

  it("puts the most played first and refills with the newest without repeats", () => {
    const top = [{ entry: LIB[0], plays: 9 }, { entry: LIB[1], plays: 4 }];
    const recent = [LIB[1], LIB[2], LIB[3]];
    expect(shortcutEntries(top, recent, 8).map((e) => e.key)).toEqual([
      "rosalia/saoko",
      "rosalia/candy",
      "rosalia/malamente",
      "soda/musica",
    ]);
    expect(shortcutEntries(top, recent, 2)).toHaveLength(2);
    expect(shortcutEntries([], [], 8)).toEqual([]);
  });
});

describe("progressLabel", () => {
  it("says Escuchada for a finished track that is not playing", () => {
    expect(progressLabel({ finished: true, left: 4 })).toBe("Escuchada");
  });

  it("counts down the rest otherwise, also for the current finished track", () => {
    expect(progressLabel({ finished: false, left: 42 })).toBe("0:42 restantes");
    expect(progressLabel({ finished: true, left: 4 }, true)).toBe("0:04 restantes");
    expect(progressLabel({ finished: false, left: 125 }, true)).toBe("2:05 restantes");
  });
});

describe("libraryCounts", () => {
  it("counts songs, lists, albums and artists", () => {
    expect(libraryCounts(INDEX, [{ id: "p1" }, { id: "p2" }])).toEqual({
      songs: 8,
      lists: 2,
      albums: INDEX.albums.length,
      artists: 4,
    });
    expect(libraryCounts(buildIndex([]), [])).toEqual({ songs: 0, lists: 0, albums: 0, artists: 0 });
  });
});

describe("libraryGrid", () => {
  const lists = [{ id: "l1", name: "Una" }, { id: "l2", name: "Dos" }];
  const many = buildIndex(
    normalizeLibrary(
      Array.from({ length: 30 }, (_, i) =>
        file(`k${i}`, `Artista ${String(i).padStart(2, "0")}`, `Tema ${i}`, {
          album: `Disco ${i}`,
          modified: i + 1,
        })
      )
    )
  );
  const kinds = (grid) => grid.map((g) => g.kind);

  it("Todo is every list plus the first artists and the newest albums", () => {
    const grid = libraryGrid(many, lists, "all");
    expect(kinds(grid).filter((k) => k === "list")).toHaveLength(2);
    expect(kinds(grid).filter((k) => k === "artist")).toHaveLength(GRID_ALL);
    expect(kinds(grid).filter((k) => k === "album")).toHaveLength(GRID_ALL);
    expect(kinds(grid).slice(0, 2)).toEqual(["list", "list"]);
    expect(grid.find((g) => g.kind === "album").item.name).toBe("Disco 29");
  });

  it("is the default filter", () => {
    expect(libraryGrid(many, lists)).toEqual(libraryGrid(many, lists, "all"));
  });

  it("a single filter brings all of its kind and nothing else", () => {
    expect(libraryGrid(many, lists, "lists").map((g) => g.item.id)).toEqual(["l1", "l2"]);
    expect(libraryGrid(many, lists, "artists")).toHaveLength(30);
    expect(libraryGrid(many, lists, "albums")).toHaveLength(30);
    expect(kinds(libraryGrid(many, lists, "albums")).every((k) => k === "album")).toBe(true);
  });

  it("works with no lists and a short library", () => {
    expect(libraryGrid(INDEX, [], "all", 2)).toHaveLength(4);
    expect(libraryGrid(buildIndex([]), [], "all")).toEqual([]);
  });

  it("pressing the active filter goes back to Todo", () => {
    expect(toggleFilter("all", "lists")).toBe("lists");
    expect(toggleFilter("lists", "lists")).toBe("all");
    expect(toggleFilter("lists", "albums")).toBe("albums");
  });
});

describe("artistas que se siguen", () => {
  const own = buildIndex([
    { key: "a", title: "Tema", artist: "Rosalía", album: "", search: "tema rosalia", titleKey: "tema" },
  ]);
  const index = withFollowed(own, ["Zoé", "ROSALIA", "Ábaco"]);

  it("entran en orden; el que ya tiene canciones no se repite", () => {
    expect(index.artists.map((a) => [a.name, a.entries.length, a.followed])).toEqual([
      ["Ábaco", 0, "Ábaco"], ["Rosalía", 1, "ROSALIA"], ["Zoé", 0, "Zoé"],
    ]);
    expect(libraryCounts(index, []).artists).toBe(3);
    expect(own.artists).toHaveLength(1);
    expect(own.artists[0].followed).toBeUndefined();
  });

  it("sin seguidos el índice es el mismo", () => {
    expect(withFollowed(own, [])).toBe(own);
  });

  it("se encuentran al buscar en la biblioteca", () => {
    expect(searchLibrary(index, "zoe").best).toMatchObject({ kind: "artist", item: { name: "Zoé" } });
  });

  it("el subtítulo dice las canciones o que lo sigues", () => {
    expect(index.artists.map((a) => artistSub(a, true)))
      .toEqual(["Artista que sigues", "Artista · 1 canción", "Artista que sigues"]);
    expect(artistSub(index.artists[1])).toBe("1 canción");
  });
});
