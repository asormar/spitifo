import { describe, expect, it } from "vitest";
import { detailMeta, detailOf } from "./detail.js";
import { albumTone, buildIndex, toneOf, withFollowed } from "./home.js";
import { normalizeEntry } from "./library.js";

const file = (key, folder, album, extra = {}) =>
  normalizeEntry({
    key,
    filename: `${key}.mp3`,
    folder,
    bytes: 1,
    size_mb: 1,
    duration_s: 120,
    modified: 1,
    kind: "audio",
    thumb_key: null,
    has_audio: true,
    album,
    ...extra,
  });

const entries = [
  file("a2", "Rosalía", "El mal querer", { track: 2, title: "Pienso" }),
  file("a1", "Rosalía", "El mal querer", { track: 1, title: "Malamente" }),
  file("b1", "Rosalía", "Motomami", { track: 1, title: "Saoko" }),
  file("c1", "Zoé", null, { title: "Vía Láctea" }),
];
const index = buildIndex(entries);
const byKey = new Map(entries.map((e) => [e.key, e]));
const env = (extra = {}) => ({ index, byKey, lists: [], listsReady: true, listsError: false, ...extra });
const list = (keys, id = "p1", name = "Cocina") => ({ id, name, keys });
const albumView = (name) => ({ type: "album", id: index.albums.find((g) => g.name === name).id });
const artistView = (name) => ({ type: "artist", id: index.artists.find((g) => g.name === name).id });

describe("detailOf an album", () => {
  it("orders the rows by track and knows its artist page", () => {
    const d = detailOf(albumView("El mal querer"), env());
    expect(d.state).toBe("ok");
    expect(d.rows.map((e) => e.key)).toEqual(["a1", "a2"]);
    expect(d.artist).toBe("Rosalía");
    expect(d.artistId).toBe(index.artists.find((g) => g.name === "Rosalía").id);
    expect(d.tone).toBe(albumTone("Rosalía", "El mal querer"));
  });

  it("is missing when the album left the library", () => {
    expect(detailOf({ type: "album", id: "album:nadie|nada" }, env()).state).toBe("missing");
  });
});

describe("detailOf an artist", () => {
  it("lists the songs A to Z and groups the albums", () => {
    const d = detailOf(artistView("Rosalía"), env());
    expect(d.rows.map((e) => e.title)).toEqual(["Malamente", "Pienso", "Saoko"]);
    expect(d.albums.map((g) => g.name)).toEqual(["El mal querer", "Motomami"]);
    expect(d.tone).toBe(toneOf("Rosalía"));
  });

  it("has no albums for an artist without them", () => {
    const d = detailOf(artistView("Zoé"), env());
    expect(d.albums).toEqual([]);
    expect(d.rows).toHaveLength(1);
  });
});

describe("detailOf a followed artist without songs", () => {
  it("is not missing and says it is followed, without zeros", () => {
    const d = detailOf({ type: "artist", id: "artist:zoe" }, { index: withFollowed(buildIndex([]), ["Zoé"]) });
    expect(d).toMatchObject({ state: "ok", name: "Zoé", rows: [], followed: "Zoé" });
    expect(detailMeta(d, "este dispositivo")).toEqual({ who: "Artista que sigues" });
  });
});

describe("detailOf a list", () => {
  it("keeps the order of the list and drops the keys gone from the library", () => {
    const pl = list(["c1", "gone", "a1"]);
    const d = detailOf({ type: "list", id: "p1" }, env({ lists: [pl] }));
    expect(d.rows.map((e) => e.key)).toEqual(["c1", "a1"]);
    expect(d.pl).toBe(pl);
    expect(d.gone).toBe(false);
  });

  it("resolves saved song ids through savedById and hides unresolved ones", () => {
    const sid = "yt:dQw4w9WgXcQ";
    const song = {
      id: sid, title: "Guardada", artist: "Artista", album: null,
      duration: 180, artwork_url: null, source: "youtube",
      source_id: "dQw4w9WgXcQ", file_key: null,
    };
    const pl = list([sid, "a1", "yt:desaparecida"]);
    const d = detailOf({ type: "list", id: "p1" }, env({
      lists: [pl], savedById: new Map([[sid, song]]),
    }));
    expect(d.rows.map((e) => e.key)).toEqual([sid, "a1"]);
    expect(d.rows[0]).toMatchObject({
      sid, kind: "stream", title: "Guardada", artist: "Artista",
    });
    expect(d.gone).toBe(false);
  });

  it("takes the tone of the first song, or of the name when it is empty", () => {
    const some = detailOf({ type: "list", id: "p1" }, env({ lists: [list(["a1"])] }));
    expect(some.tone).toBe(albumTone("Rosalía", "El mal querer"));
    const none = detailOf({ type: "list", id: "p1" }, env({ lists: [list([])] }));
    expect(none.tone).toBe(toneOf("Cocina"));
  });

  it("tells an empty list from one whose songs are all gone", () => {
    expect(detailOf({ type: "list", id: "p1" }, env({ lists: [list([])] })).gone).toBe(false);
    const all = detailOf({ type: "list", id: "p1" }, env({ lists: [list(["x", "y"])] }));
    expect(all.state).toBe("ok");
    expect(all.rows).toEqual([]);
    expect(all.gone).toBe(true);
  });

  it("un cliente viejo ve una carpeta como una lista vacía, sin error", () => {
    /* Las claves de una carpeta son IDs de playlist: ninguna es una canción.
       detailOf no las puede resolver, pero no lanza: muestra la lista vacía
       que ya existía antes de que existieran las carpetas. */
    const folder = { ...list(["l1", "l2"], "c1", "Viajes"), is_folder: true };
    const d = detailOf({ type: "list", id: "c1" }, env({ lists: [folder] }));
    expect(d.state).toBe("ok");
    expect(d.rows).toEqual([]);
    expect(d.gone).toBe(true);
    expect(() => detailMeta(d, "Google Drive")).not.toThrow();
  });

  it("is loading, failed or missing while the lists are not there", () => {
    const view = { type: "list", id: "p9" };
    expect(detailOf(view, env({ listsReady: false })).state).toBe("loading");
    expect(detailOf(view, env({ listsReady: false, listsError: true })).state).toBe("error");
    expect(detailOf(view, env({ lists: [list([])] })).state).toBe("missing");
  });
});

describe("detailMeta", () => {
  it("writes who and how much for a list, and skips minutes without durations", () => {
    const d = detailOf({ type: "list", id: "p1" }, env({ lists: [list(["a1", "a2", "c1"])] }));
    expect(detailMeta(d, "Google Drive")).toEqual({ who: "Tu lista", much: "3 canciones, 6 min" });
    const lone = { ...d, rows: d.rows.slice(0, 1), mins: null };
    expect(detailMeta(lone, "x")).toEqual({ who: "Tu lista", much: "1 canción" });
  });

  it("writes the album liner with where it is stored", () => {
    const d = detailOf(albumView("El mal querer"), env());
    expect(detailMeta(d, "Google Drive")).toEqual({ much: "2 canciones, 4 min", liner: ["", "En Google Drive"] });
    expect(detailMeta(d, "este dispositivo").liner[1]).toBe("En este dispositivo");
    expect(detailMeta({ ...d, mins: null }, "x").much).toBe("2 canciones");
  });

  it("counts what the library has of the real tracklist, keeping the minutes", () => {
    const d = detailOf(albumView("El mal querer"), env());
    const known = detailMeta(d, "Google Drive", { have: 2, total: 11 });
    expect([known.much, known.liner[0]]).toEqual(["2 canciones, 4 min", "2 de 11 en tu biblioteca"]);
    expect(detailMeta(d, "Google Drive", { have: null, total: null }).liner[0]).toBe("");
  });

  it("adds Todo coincide to the liner when every track has a matching verdict", () => {
    const checked = (key, folder, album, extra) => file(key, folder, album, { verdict: "match", meta_src: "itunes", ...extra });
    const list = [checked("m1", "Beck", "Odelay"), checked("m2", "Beck", "Odelay")];
    const idx = buildIndex(list);
    const d = detailOf({ type: "album", id: idx.albums[0].id }, { ...env(), index: idx, byKey: new Map(list.map((e) => [e.key, e])) });
    expect(detailMeta(d, "Google Drive").liner).toEqual(["Todo coincide", "En Google Drive"]);
  });

  it("counts the matches when only some tracks do, and leaves the storage line alone", () => {
    const list = [
      file("m1", "Beck", "Odelay", { verdict: "match", meta_src: "itunes" }),
      file("m2", "Beck", "Odelay", { verdict: "partial", meta_src: "itunes", real: "Otra" }),
      file("m3", "Beck", "Odelay"),
    ];
    const idx = buildIndex(list);
    const d = detailOf({ type: "album", id: idx.albums[0].id }, { ...env(), index: idx, byKey: new Map(list.map((e) => [e.key, e])) });
    const { liner } = detailMeta(d, "este dispositivo");
    expect(liner[0]).toBe("1 de 3 coinciden");
    expect(liner[1]).toBe("En este dispositivo");
  });

  it("does not touch the liner of an album with no stored verdicts, nor the meta of lists and artists", () => {
    const motomami = detailMeta(detailOf(albumView("Motomami"), env()), "x");
    expect([motomami.much, motomami.liner[0]]).toEqual(["1 canción, 2 min", ""]);
    const rosalia = detailOf(artistView("Rosalía"), env());
    expect(detailMeta(rosalia, "x").much).not.toMatch(/coincid/);
  });

  it("writes the artist meta with the plural of albums", () => {
    const rosalia = detailOf(artistView("Rosalía"), env());
    expect(detailMeta(rosalia, "x")).toEqual({ who: "Artista", much: "2 álbumes · 3 canciones, 6 min" });
    const one = { ...rosalia, albums: rosalia.albums.slice(0, 1) };
    expect(detailMeta(one, "x").much).toBe("1 álbum · 3 canciones, 6 min");
  });
});
