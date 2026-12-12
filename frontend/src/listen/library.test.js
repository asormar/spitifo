import { describe, expect, it } from "vitest";
import {
  DOWNLOAD_FILTERS,
  emptyFilterNote,
  filterByDownload,
  filterEntries,
  fold,
  groupAlbums,
  groupArtists,
  albumId,
  artistId,
  normalizeEntry,
  normalizeLibrary,
  rowArt,
  toQueue,
  visibleRange,
} from "./library.js";

const file = (overrides = {}) => ({
  key: "k",
  filename: "Song.mp3",
  folder: "Artist",
  bytes: 1024,
  size_mb: 1,
  duration_s: 120,
  modified: "2026-01-01",
  kind: "audio",
  thumb_key: null,
  has_audio: true,
  ...overrides,
});

describe("fold", () => {
  it("lowercases, strips accents and trims", () => {
    expect(fold("  Canción Ñandú ")).toBe("cancion nandu");
    expect(fold("Álvaro")).toBe("alvaro");
  });

  it("is null-safe", () => {
    expect(fold(null)).toBe("");
    expect(fold(undefined)).toBe("");
  });
});

describe("normalizeEntry", () => {
  it("keeps the tags when they are present", () => {
    const entry = normalizeEntry(
      file({
        key: "k1",
        filename: "track.mp3",
        folder: "Folder",
        title: "Song",
        artist: "Artist",
        album: "Album",
        size_mb: 3.5,
        duration_s: 200,
        thumb_key: "thumb-1",
      })
    );
    expect(entry).toEqual({
      key: "k1",
      kind: "audio",
      title: "Song",
      artist: "Artist",
      album: "Album",
      duration: 200,
      leadS: null,
      tailS: null,
      filename: "track.mp3",
      folder: "Folder",
      sizeMb: 3.5,
      thumbKey: "thumb-1",
      thumbS: false,
      verdict: null,
      metaSrc: null,
      fileSrc: null,
      real: null,
      track_no: null,
      disc_no: null,
      album_id: null,
      artist_id: null,
      added: 0,
      hasAudio: true,
      unread: false,
      downloaded: true,
      search: "song artist album",
      titleKey: "song",
    });
  });

  it("carries the measured silence edges, or null when unknown", () => {
    const trimmed = normalizeEntry(file({ lead_s: 1.5, tail_s: 3.25 }));
    expect([trimmed.leadS, trimmed.tailS]).toEqual([1.5, 3.25]);
    const clean = normalizeEntry(file({ lead_s: 0, tail_s: 0 }));
    expect([clean.leadS, clean.tailS]).toEqual([0, 0]);
    const legacy = normalizeEntry(file({}));
    expect([legacy.leadS, legacy.tailS]).toEqual([null, null]);
    const compactUnknown = normalizeEntry(file({ lead_s: null, tail_s: null }));
    expect([compactUnknown.leadS, compactUnknown.tailS]).toEqual([null, null]);
  });

  it("carries the disc, track and album id from the backend, or null", () => {
    const tagged = normalizeEntry(
      file({ track_no: 3, disc_no: 2, album_id: 12345, artist_id: 77 })
    );
    expect([tagged.track_no, tagged.disc_no, tagged.album_id, tagged.artist_id]).toEqual([3, 2, "12345", "77"]);
    const legacy = normalizeEntry(file({}));
    expect([legacy.track_no, legacy.disc_no, legacy.album_id, legacy.artist_id]).toEqual([null, null, null, null]);
  });

  it("reads the stored verdict and provenance, and leaves a legacy file at null", () => {
    const checked = normalizeEntry(
      file({
        thumb_key: "A/a.jpg",
        thumb_s: true,
        verdict: "partial",
        meta_src: "itunes",
        file_src: "youtube",
        real: "Numb (Live)",
      })
    );
    expect(checked).toMatchObject({
      thumbS: true,
      verdict: "partial",
      metaSrc: "itunes",
      fileSrc: "youtube",
      real: "Numb (Live)",
    });
    const legacy = normalizeEntry(file());
    expect([legacy.verdict, legacy.metaSrc, legacy.fileSrc, legacy.real, legacy.thumbS]).toEqual([
      null,
      null,
      null,
      null,
      false,
    ]);
  });

  it("keeps the modification time as the added date", () => {
    expect(normalizeEntry(file({ modified: 1760000000.5 })).added).toBe(1760000000.5);
    expect(normalizeEntry(file({ modified: undefined })).added).toBe(0);
  });

  it("falls back to the folder and the Artist - Title filename", () => {
    const entry = normalizeEntry({
      key: "k2",
      filename: "Los Fabulosos - La Cumbia.mp3",
      folder: "Los Fabulosos",
      kind: "audio",
      size_mb: 2,
      duration_s: null,
      has_audio: false,
      thumb_key: null,
    });
    expect(entry.artist).toBe("Los Fabulosos");
    expect(entry.title).toBe("La Cumbia");
    expect(entry.album).toBe("");
    expect(entry.duration).toBeNull();
    expect(entry.search).toBe("la cumbia los fabulosos");
  });

  it("keeps a filename that does not start with the artist", () => {
    const entry = normalizeEntry(
      file({ key: "k3", filename: "Otra Cancion.mp3", folder: "Artista X" })
    );
    expect(entry.artist).toBe("Artista X");
    expect(entry.title).toBe("Otra Cancion");
  });

  it("falls back to an unknown artist without a folder", () => {
    const entry = normalizeEntry({ key: "k4", filename: "Suelta.mp3" });
    expect(entry.artist).toBe("Artista desconocido");
    expect(entry.title).toBe("Suelta");
  });

  it("normalizes a library keeping the backend order", () => {
    const entries = normalizeLibrary([
      file({ key: "first" }),
      file({ key: "second" }),
    ]);
    expect(entries.map((entry) => entry.key)).toEqual(["first", "second"]);
  });
});

describe("download filters", () => {
  const entries = [
    { key: "file", downloaded: true },
    { key: "stream", downloaded: false },
  ];

  it("has the three chips in order", () => {
    expect(DOWNLOAD_FILTERS).toEqual([
      ["all", "Todo"],
      ["downloaded", "Descargadas"],
      ["stream", "Solo streaming"],
    ]);
  });

  it("keeps every row in Todo and splits the other two", () => {
    expect(filterByDownload(entries, "all")).toBe(entries);
    expect(filterByDownload(entries, "downloaded").map((e) => e.key)).toEqual(["file"]);
    expect(filterByDownload(entries, "stream").map((e) => e.key)).toEqual(["stream"]);
  });

  it("explains an empty filter without calling the library empty", () => {
    expect(emptyFilterNote("all")).toBe("");
    expect(emptyFilterNote("downloaded")).toBe("Nada descargado todavía.");
    expect(emptyFilterNote("stream")).toBe("Todo lo que guardaste está descargado.");
  });
});

describe("filterEntries", () => {
  const entries = [
    normalizeEntry(
      file({ key: "1", filename: "Canción Ñandú.mp3", folder: "Los Fabulosos" })
    ),
    normalizeEntry(file({ key: "2", filename: "Otra.mp3", folder: "Zoe" })),
  ];

  it("returns the same array for an empty query", () => {
    expect(filterEntries(entries, "")).toBe(entries);
    expect(filterEntries(entries, "   ")).toBe(entries);
    expect(filterEntries(entries, null)).toBe(entries);
  });

  it("matches every term without accents or case", () => {
    expect(filterEntries(entries, "cancion nandu").map((e) => e.key)).toEqual(["1"]);
    expect(filterEntries(entries, "CANCION fabulosos").map((e) => e.key)).toEqual([
      "1",
    ]);
    expect(filterEntries(entries, "zoe").map((e) => e.key)).toEqual(["2"]);
  });
});

describe("groupArtists", () => {
  it("sorts case-insensitively and counts distinct albums", () => {
    const entries = [
      normalizeEntry(
        file({ key: "1", filename: "uno.mp3", folder: "zoe", album: "Reptilectric" })
      ),
      normalizeEntry(
        file({ key: "2", filename: "dos.mp3", folder: "Álvaro", album: "Uno" })
      ),
      normalizeEntry(
        file({ key: "3", filename: "tres.mp3", folder: "Álvaro", album: "Dos" })
      ),
      normalizeEntry(file({ key: "4", filename: "cuatro.mp3", folder: "Álvaro" })),
      normalizeEntry(
        file({ key: "5", filename: "cinco.mp3", folder: "álvaro", album: "UNO" })
      ),
    ];

    const groups = groupArtists(entries);
    expect(groups.map((group) => group.name)).toEqual(["Álvaro", "zoe"]);
    expect(groups[0].id).toBe("artist:alvaro");
    expect(groups[0].entries.map((entry) => entry.key)).toEqual([
      "2",
      "3",
      "4",
      "5",
    ]);
    expect(groups[0].albumCount).toBe(2);
    expect(groups[1].albumCount).toBe(1);
  });
});

describe("groupAlbums", () => {
  const entries = [
    normalizeEntry(
      file({ key: "1", filename: "a.mp3", folder: "Artista A", album: "Compartido" })
    ),
    normalizeEntry(
      file({ key: "2", filename: "b.mp3", folder: "Artista B", album: "Compartido" })
    ),
    normalizeEntry(file({ key: "3", filename: "c.mp3", folder: "Artista A" })),
    normalizeEntry(
      file({ key: "4", filename: "d.mp3", folder: "Artista A", album: "Zeta" })
    ),
    normalizeEntry(
      file({ key: "5", filename: "e.mp3", folder: "Artista B", album: "Alfa" })
    ),
  ];

  it("skips entries without an album", () => {
    const albums = groupAlbums(entries);
    expect(albums).toHaveLength(4);
    expect(albums.some((album) => album.entries.some((e) => e.key === "3"))).toBe(
      false
    );
    expect(albums.every((album) => album.name)).toBe(true);
  });

  it("sorts by name and artist, and splits the same name by artist", () => {
    const albums = groupAlbums(entries);
    expect(albums.map((album) => album.name)).toEqual([
      "Alfa",
      "Compartido",
      "Compartido",
      "Zeta",
    ]);
    expect(albums.map((album) => album.id)).toEqual([
      "album:artista b|alfa",
      "album:artista a|compartido",
      "album:artista b|compartido",
      "album:artista a|zeta",
    ]);
    const shared = albums.filter((album) => album.name === "Compartido");
    expect(shared.map((album) => album.artist)).toEqual(["Artista A", "Artista B"]);
    expect(shared[0].entries.map((entry) => entry.key)).toEqual(["1"]);
  });
});

describe("toQueue", () => {
  it("skips videos and maps the rest to engine tracks", () => {
    const entries = [
      normalizeEntry(
        file({ key: "a", filename: "Song.mp3", folder: "Artista", album: "Disco" })
      ),
      normalizeEntry(file({ key: "v", filename: "Clip.mp4", kind: "video" })),
      normalizeEntry(file({ key: "b", filename: "Otra.mp3", folder: "Artista" })),
    ];

    const tracks = toQueue(entries, (key) => `/api/media/${key}`);
    expect(tracks.map((track) => track.key)).toEqual(["a", "b"]);
    expect(tracks[0]).toEqual({
      key: "a",
      src: "/api/media/a",
      title: "Song",
      artist: "Artista",
      album: "Disco",
      meta: "Artista · Disco",
      duration: 120,
      leadS: null,
      tailS: null,
      artwork: null,
      kind: "library",
      label: "Song, Artista",
    });
    expect(tracks[1].meta).toBe("Artista");
  });

  it("puts the silence edges on library tracks for the engine", () => {
    const entry = normalizeEntry(file({ key: "a", lead_s: 2, tail_s: 4 }));
    const [track] = toQueue([entry], (key) => `/api/media/${key}`);
    expect([track.leadS, track.tailS]).toEqual([2, 4]);
  });

  it("points the artwork at the thumbnail sidecar when there is one", () => {
    const keyUrl = (key) => `/api/media/${key}`;
    const withThumb = normalizeEntry(file({ key: "a", thumb_key: "x/a.jpg" }));
    const without = normalizeEntry(file({ key: "b" }));
    expect(toQueue([withThumb], keyUrl)[0].artwork).toBe("/api/media/x/a.jpg");
    expect(toQueue([without], keyUrl)[0].artwork).toBeNull();
  });
});

describe("rowArt", () => {
  const keyUrl = (key) => `/api/media/${encodeURIComponent(key)}`;
  const api = (key) => `/api/audio?key=${encodeURIComponent(key)}`;

  it("is null without a thumbnail and the encoded sidecar URL with one", () => {
    expect(rowArt(normalizeEntry(file({ key: "a" })), keyUrl)).toBeNull();
    const entry = normalizeEntry(file({ key: "a", thumb_key: "Artist/a b.jpg" }));
    expect(rowArt(entry, keyUrl)).toBe("/api/media/Artist%2Fa%20b.jpg");
  });

  it("matches the artwork of the queue track", () => {
    const entry = normalizeEntry(file({ key: "a", thumb_key: "x/a.jpg" }));
    expect(rowArt(entry, keyUrl)).toBe(toQueue([entry], keyUrl)[0].artwork);
  });

  it("asks for the small cover only when the file has one", () => {
    const both = normalizeEntry(file({ thumb_key: "A/a.jpg", thumb_s: true }));
    const onlyBig = normalizeEntry(file({ thumb_key: "A/a.jpg" }));
    expect(rowArt(both, keyUrl, true)).toBe("/api/media/A%2Fa.s.jpg");
    expect(rowArt(both, keyUrl)).toBe("/api/media/A%2Fa.jpg");
    expect(rowArt(onlyBig, keyUrl, true)).toBe("/api/media/A%2Fa.jpg");
  });

  it("is null without a cover even if the small flag is set", () => {
    expect(rowArt(normalizeEntry(file({ thumb_s: true })), keyUrl, true)).toBeNull();
  });

  it("adds the added date so a re-downloaded cover is fetched again", () => {
    const entry = normalizeEntry(file({ thumb_key: "A/a.jpg", thumb_s: true, modified: 1760000000.9 }));
    expect(rowArt(entry, api, true)).toBe("/api/audio?key=A%2Fa.s.jpg&v=1760000000");
    expect(rowArt(entry, keyUrl)).toBe("/api/media/A%2Fa.jpg?v=1760000000");
  });

  it("a custom picture wins over the sidecar at both sizes", () => {
    const entry = normalizeEntry(file({ key: "a", thumb_key: "A/a.jpg", thumb_s: true }));
    const record = { key: ".art/x.jpg", small_key: ".art/x.s.jpg", source: "upload" };
    expect(rowArt(entry, api, true, record)).toBe(api(".art/x.s.jpg"));
    expect(rowArt(entry, api, false, record)).toBe(api(".art/x.jpg"));
    expect(rowArt(entry, api, true)).toBe(api("A/a.s.jpg"));
  });

  it("keeps the 200 px cover on the queue track and the thumbnail of a video", () => {
    const audio = normalizeEntry(file({ thumb_key: "A/a.jpg", thumb_s: true, modified: 5 }));
    expect(toQueue([audio], api)[0].artwork).toBe("/api/audio?key=A%2Fa.jpg&v=5");
    const video = normalizeEntry(file({ kind: "video", thumb_key: "A/v.jpg" }));
    expect(rowArt(video, api, true)).toBe("/api/audio?key=A%2Fv.jpg");
  });
});

describe("visibleRange", () => {
  it("returns the window at the top", () => {
    expect(
      visibleRange({ scrollTop: 0, viewport: 200, rowHeight: 20, count: 1000 })
    ).toEqual({ start: 0, end: 18 });
  });

  it("returns the window in the middle", () => {
    expect(
      visibleRange({ scrollTop: 500, viewport: 200, rowHeight: 20, count: 1000 })
    ).toEqual({ start: 17, end: 43 });
  });

  it("clamps the end to the row count", () => {
    expect(
      visibleRange({ scrollTop: 19900, viewport: 200, rowHeight: 20, count: 1000 })
    ).toEqual({ start: 987, end: 1000 });
  });

  it("clamps a negative scrollTop to zero", () => {
    expect(
      visibleRange({ scrollTop: -100, viewport: 200, rowHeight: 20, count: 1000 })
    ).toEqual({ start: 0, end: 13 });
  });

  it("returns an empty range for an empty list", () => {
    expect(
      visibleRange({ scrollTop: 100, viewport: 200, rowHeight: 20, count: 0 })
    ).toEqual({ start: 0, end: 0 });
  });
});

describe("albumId and artistId", () => {
  const entries = [
    normalizeEntry(file({ key: "1", filename: "a.mp3", folder: "Édith Piaf", album: "La Vie en Rose" })),
    normalizeEntry(file({ key: "2", filename: "b.mp3", folder: "édith piaf", album: "la vie en rose" })),
    normalizeEntry(file({ key: "3", filename: "c.mp3", folder: "Otro", album: "Compartido" })),
    normalizeEntry(file({ key: "4", filename: "d.mp3", folder: "Otro" })),
  ];

  it("match the ids of the album and artist pages, ignoring case and accents", () => {
    const albums = groupAlbums(entries);
    const artists = groupArtists(entries);
    expect(albumId(entries[0])).toBe(albumId(entries[1]));
    expect(albums.map((a) => a.id)).toContain(albumId(entries[0]));
    expect(albums.map((a) => a.id)).toContain(albumId(entries[2]));
    expect(artistId(entries[0])).toBe(artistId(entries[1]));
    expect(artists.map((a) => a.id)).toContain(artistId(entries[0]));
    expect(artists.map((a) => a.id)).toContain(artistId(entries[3]));
  });

  it("have no album id without an album", () => {
    expect(albumId(entries[3])).toBeNull();
  });

  it("tell apart the same album of two artists", () => {
    const other = normalizeEntry(file({ key: "5", filename: "e.mp3", folder: "Alguien", album: "Compartido" }));
    expect(albumId(other)).not.toBe(albumId(entries[2]));
  });
});
