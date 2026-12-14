import { describe, expect, it } from "vitest";
import { pickBest } from "./bestPick.js";

const song = (title, artist = "ROSALÍA") => ({ source: "itunes", source_id: title, title, artist });
const artist = (name) => ({ id: 1, name, genre: "Flamenco pop" });
const album = (title) => ({ id: 2, title, artist: "ROSALÍA" });

describe("pickBest", () => {
  it("gana el titulo exacto de una cancion antes que un artista", () => {
    const best = pickBest({
      query: "Despechá",
      results: [song("Despechá"), song("Monaco", "Bad Bunny")],
      artists: [artist("ROSALÍA")],
      albums: [album("Motomami")],
    });
    expect(best).toMatchObject({ kind: "song", title: "Despechá" });
    /* El veredicto no lo decide la eleccion: solo una comprobacion del audio. */
    expect(best).not.toHaveProperty("verdict");
    expect(best.sub).toBe("ROSALÍA");
  });

  it("dibuja un artista cuando el texto lo nombra, con tildes y mayusculas ignoradas", () => {
    const best = pickBest({ query: "rosalia", results: [song("Despechá")], artists: [artist("ROSALÍA")] });
    expect(best).toMatchObject({ kind: "artist", title: "ROSALÍA" });
    expect(best.sub).toBe("Flamenco pop");
  });

  it("encuentra un album exacto y luego un difuso por prefijo", () => {
    expect(pickBest({ query: "Motomami", albums: [album("Motomami +")] })).toMatchObject({
      kind: "album", title: "Motomami +",
    });
    expect(pickBest({ query: "Despe", results: [song("Despechá")] })).toMatchObject({
      kind: "song", title: "Despechá",
    });
  });

  /* G10: casos reales del catalogo. */
  it("«rosalia despecha»: titulo y artista juntos nombran la cancion", () => {
    expect(pickBest({
      query: "rosalia despecha",
      results: [song("DESPECHÁ"), song("rosalia despecha type beat", "x")],
      artists: [artist("ROSALÍA")],
    })).toMatchObject({ kind: "song", title: "DESPECHÁ", sub: "ROSALÍA" });
  });

  it("«mozart» y «camaron»: el artista, no una cancion que se llama parecido", () => {
    expect(pickBest({
      query: "mozart",
      results: [song("Mozart", "BabySleepDreams")],
      artists: [{ name: "Wolfgang Amadeus Mozart", genre: "Classical" }],
    })).toMatchObject({ kind: "artist", title: "Wolfgang Amadeus Mozart" });
    expect(pickBest({
      query: "camaron",
      results: [song("Camarón Caramelo", "Colectivo"), song("Camarón", "La Corredera")],
      artists: [artist("Camarón de la Isla")],
    })).toMatchObject({ kind: "artist", title: "Camarón de la Isla" });
  });

  it("un titulo famoso gana al artista sin obra que se llama igual", () => {
    expect(pickBest({
      query: "creep",
      results: [song("Creep (Remastered)", "Radiohead"), song("Creep", "TLC")],
      artists: [artist("Creep")],
    })).toMatchObject({ kind: "song" });
    expect(pickBest({
      query: "queen",
      results: [song("Queen", "Loren Gray")],
      artists: [artist("Queen")],
      albums: [{ title: "Greatest Hits", artist: "Queen" }, { title: "Jazz", artist: "Queen" }],
    })).toMatchObject({ kind: "artist", title: "Queen" });
  });

  it("no inventa tarjeta sin texto o sin coincidencia", () => {
    expect(pickBest({ query: "  ", results: [song("Despechá")] })).toBeNull();
    expect(pickBest({ query: "zzzz", results: [song("Despechá")] })).toBeNull();
  });
});
