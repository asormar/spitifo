import { describe, expect, it } from "vitest";
import { mergeLibrary } from "./mergedLibrary.js";
import { buildIndex, searchLibrary } from "./home.js";

const file = (key, extra = {}) => ({
  key,
  filename: "Tema.mp3",
  folder: "Artista",
  title: "Tema",
  artist: "Artista",
  album: "Disco",
  duration_s: 120,
  modified: 1000,
  kind: "audio",
  has_audio: true,
  ...extra,
});

const song = (id, extra = {}) => ({
  id,
  title: "Tema",
  artist: "Artista",
  album: "Disco",
  duration: 120,
  artwork_url: "https://img.example/t.jpg",
  source: id.startsWith("yt:") ? "youtube" : "archive",
  source_id: id.slice(3),
  itunes: {},
  file_key: null,
  added_at: 2000,
  updated_at: 2000,
  ...extra,
});

const byId = (...songs) => new Map(songs.map((s) => [s.id, s]));

describe("mergeLibrary", () => {
  it("keeps a file without a record as an implicitly saved, downloaded row", () => {
    const { entries, byKey } = mergeLibrary([file("A/a.mp3")], new Map());
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ key: "A/a.mp3", downloaded: true });
    expect(entries[0].sid).toBeUndefined();
    expect(byKey.get("A/a.mp3")).toBe(entries[0]);
  });

  it("makes one entry per saved song with a live file, reachable by both keys", () => {
    const saved = song("yt:dQw4w9WgXcQ", { file_key: "A/a.mp3" });
    const { entries, byKey } = mergeLibrary([file("A/a.mp3")], byId(saved));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      key: "A/a.mp3", sid: saved.id, song: saved, downloaded: true,
    });
    expect(byKey.get(saved.id)).toBe(entries[0]);
    expect(byKey.get("A/a.mp3")).toBe(entries[0]);
  });

  it("adds a stream row for a saved song without a live file", () => {
    const saved = song("ia:item/01.mp3", { added_at: 4321 });
    const { entries, byKey } = mergeLibrary([], byId(saved));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      key: saved.id, sid: saved.id, kind: "stream", added: 4321, downloaded: false,
      artworkUrl: saved.artwork_url,
    });
    expect(byKey.get(saved.id)).toBe(entries[0]);
  });

  it("falls back to a stream row when the recorded file is gone", () => {
    const saved = song("yt:dQw4w9WgXcQ", { file_key: "A/borrada.mp3" });
    const { entries } = mergeLibrary([], byId(saved));
    expect(entries).toHaveLength(1);
    expect(entries[0].downloaded).toBe(false);
  });

  it("includes saved songs in groups and search through the merged index", () => {
    const saved = song("yt:dQw4w9WgXcQ");
    const { entries } = mergeLibrary([file("A/a.mp3")], byId(saved));
    const index = buildIndex(entries);
    expect(index.artists).toHaveLength(1);
    expect(index.artists[0].entries).toHaveLength(2);
    expect(index.albums[0].entries).toHaveLength(2);
    const r = searchLibrary(index, "tema", {});
    expect(r.songs.map((e) => e.key)).toEqual(["A/a.mp3", saved.id]);
  });
});

describe("mergeLibrary names", () => {
  it("keeps the saved names on a downloaded song", () => {
    const { entries } = mergeLibrary(
      [file("Artista/Artista - Tema.m4a", { title: "Tema (Official Video)", album: "" })],
      new Map([["yt:abcdefghijk", song("yt:abcdefghijk", { file_key: "Artista/Artista - Tema.m4a" })]])
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].title).toBe("Tema");
    expect(entries[0].album).toBe("Disco");
    expect(entries[0].search).toContain("disco");
  });
});

/* Las filas ya hechas se reutilizan: lo que sale tiene que ser lo mismo que
   juntando de cero (con copias, que no estan en la cache). */
describe("mergeLibrary reuses the rows it already made", () => {
  const file = (n) => ({ key: `N/${n}.mp3`, kind: "audio", title: `T${n}`, artist: `Á${n % 3}`, album: n % 2 ? "Disco" : "", modified: n });
  const song = (n, key = null, extra) => ({ id: `yt:${n}`, title: `Guardada ${n}`, artist: `Ñ${n % 4}`, album: null, file_key: key, added_at: n, ...extra });
  const scratch = (files, book) => mergeLibrary(structuredClone(files), new Map(structuredClone([...book])));

  it("gives the same result as from scratch through 400 random changes", () => {
    let seed = 7;
    const rnd = (n) => (seed = (seed * 16807) % 2147483647) % n;
    let files = Array.from({ length: 12 }, (_, n) => file(n));
    let book = new Map();
    for (let i = 0; i < 400; i++) {
      const n = rnd(16);
      const act = rnd(6);
      if (act === 0) files = files.filter((f) => f.key !== `N/${n}.mp3`);
      else if (act === 1) files = [...files.filter((f) => f.key !== `N/${n}.mp3`), file(n)];
      else {
        book = new Map(book);
        if (act === 2) book.delete(`yt:${n}`);
        else book.set(`yt:${n}`, song(n, act === 3 ? null : `N/${rnd(16)}.mp3`, act === 5 ? { title: `Otra ${i}` } : {}));
      }
      const got = mergeLibrary(files, book);
      const want = scratch(files, book);
      expect(got).toEqual(want);
      expect([...got.byKey.keys()]).toEqual([...want.byKey.keys()]);
    }
  });

  it("keeps the row object of every song that did not change", () => {
    const files = [file(1), file(2)];
    const book = new Map([1, 5].map((n) => [`yt:${n}`, song(n, `N/${n}.mp3`)]));
    const before = mergeLibrary(files, book).entries;
    const after = mergeLibrary(files, new Map([...book, ["yt:9", song(9)]])).entries;
    expect(after.slice(0, 3).every((e, i) => e === before[i])).toBe(true);
    expect(after).toHaveLength(4);
  });
});
