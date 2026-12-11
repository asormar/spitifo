import { describe, expect, it } from "vitest";
import { libraryAfter, mainArtist } from "./searchQueue.js";

/* La cola tras tocar un resultado de Buscar: la cancion elegida y despues, solo
   si las hay, las del MISMO artista que ya estan en la biblioteca. Nunca los
   demas resultados de la busqueda. */

const played = {
  title: "Virtual Insanity",
  artist: "Jamiroquai",
  album: "Travelling Without Moving",
  source: "ytdlp",
  source_id: "abcdefghijk",
  extra: { webpage_url: "https://www.youtube.com/watch?v=abcdefghijk" },
};

const lib = (over = {}) => ({
  key: "jamiroquai/tema.m4a",
  title: "Cosmic Girl",
  artist: "Jamiroquai",
  ...over,
});

describe("mainArtist", () => {
  it("keeps only the main name of a credit", () => {
    expect(mainArtist("Satsuki feat. Hatsune Miku")).toBe("Satsuki");
    expect(mainArtist("Nick Cave & The Bad Seeds")).toBe("Nick Cave");
    expect(mainArtist("  Jamiroquai ")).toBe("Jamiroquai");
    expect(mainArtist("")).toBe("");
    expect(mainArtist(null)).toBe("");
  });
});

describe("libraryAfter", () => {
  it("queues the same artist's library songs, in order, and no other artist", () => {
    const cosmic = lib();
    const other = lib({ key: "radiohead/x.m4a", title: "Creep", artist: "Radiohead" });
    const canDL = lib({ key: "jamiroquai/2.m4a", title: "Canned Heat" });
    expect(libraryAfter(played, [cosmic, other, canDL])).toEqual([cosmic, canDL]);
  });

  it("never queues the other search results", () => {
    const searchResults = [
      played,
      { ...played, title: "Virtual Insanity (Remastered)", source_id: "bbbbbbbbbbb", extra: { webpage_url: "https://www.youtube.com/watch?v=bbbbbbbbbbb" } },
      { ...played, title: "Virtual Insanity (Live)", source_id: "ccccccccccc", extra: { webpage_url: "https://www.youtube.com/watch?v=ccccccccccc" } },
    ];
    const cosmic = lib();
    const after = libraryAfter(played, [cosmic]);
    expect(after).toEqual([cosmic]);
    expect(searchResults.every((s) => !after.includes(s))).toBe(true);
  });

  it("does not queue the played song again, by song id or by title and artist", () => {
    const bySid = lib({
      key: "yt:abcdefghijk",
      sid: "yt:abcdefghijk",
      title: "Virtual Insanity (Official Video)",
    });
    const byTitle = lib({
      key: "jamiroquai/3.m4a",
      title: "virtual insanity",
      artist: "JAMIROQUAI",
    });
    const byVariant = lib({ key: "jamiroquai/4.m4a", title: "Virtual Insanity - Remastered" });
    const cosmic = lib();
    expect(libraryAfter(played, [bySid, byTitle, byVariant, cosmic])).toEqual([cosmic]);
  });

  it("matches the artist ignoring case and accents, on the main artist", () => {
    const entry = lib({ artist: "jámiroquai" });
    expect(libraryAfter(played, [entry])).toEqual([entry]);
    expect(libraryAfter({ ...played, artist: "Jamiroquai feat. Alguien" }, [lib()])).toHaveLength(1);
    expect(libraryAfter({ ...played, artist: "JAMIROQUAI" }, [lib()])).toHaveLength(1);
  });

  it("is empty with an empty library", () => {
    expect(libraryAfter(played, [])).toEqual([]);
    expect(libraryAfter(played, null)).toEqual([]);
    expect(libraryAfter(played, undefined)).toEqual([]);
  });

  it("is empty when the artist is unknown", () => {
    const noArtist = { ...played, artist: "Artista desconocido" };
    expect(libraryAfter(noArtist, [lib({ artist: "Artista desconocido" })])).toEqual([]);
    expect(libraryAfter({ ...played, artist: "" }, [lib()])).toEqual([]);
  });
});
