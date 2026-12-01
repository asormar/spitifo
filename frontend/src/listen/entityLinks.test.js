import { describe, expect, it, vi } from "vitest";
import { albumId, artistId } from "./library.js";
import { albumView, artistView, fetchArtistGenres, relatedArtists } from "./entityLinks.js";

describe("un destino por entidad", () => {
  const entries = [
    { artist: "ROSALÍA", album: "Motomami" },
    { artist: "Rosalía", album: "El mal querer" },
  ];

  it("el artista resuelve siempre al id del indice, sin importar mayusculas", () => {
    const a = artistView("ROSALÍA", entries);
    const b = artistView("rosalia", entries);
    expect(a.id).toBe(artistId({ artist: "ROSALÍA" }));
    expect(b.id).toBe(a.id);
    expect(a.name).toBe("ROSALÍA");
  });

  it("un artista que no esta en la biblioteca no tiene pagina local", () => {
    expect(artistView("Soda Stereo", entries)).toBeNull();
    expect(artistView("", entries)).toBeNull();
  });

  it("el album lleva el id compuesto de artista y titulo", () => {
    expect(albumView("ROSALÍA", "Motomami")).toEqual({
      type: "album",
      id: albumId({ artist: "ROSALÍA", album: "Motomami" }),
      name: "Motomami",
      artist: "ROSALÍA",
    });
    expect(albumView("ROSALÍA", "")).toBeNull();
  });

  /* Forma de GET /api/discover (artists) y /api/artist/genres (genres). */
  const reco = [
    { name: "Rosalía", score: 1, genres: ["flamenco pop"], because: [] },
    { name: "Metallica", score: 0.9, genres: ["thrash metal"], because: ["Slayer"] },
    { name: "Rosana", score: 0.8, genres: [], because: ["ROSALÍA"] },
    { name: "Bad Gyal", score: 0.7, genres: ["Pop Latino"], because: ["Karol G"] },
    { name: "C. Tangana", score: 0.2, genres: ["hip hop", "flamenco pop"], because: ["Rosalia"] },
  ];
  const mine = [{ name: "flamenco pop", share: 0.6 }, { name: "pop latino", share: 0.4 }];

  it("solo son similares los que comparten genero, con ese genero como motivo", () => {
    expect(relatedArtists("ROSALÍA", mine, reco)).toEqual([
      { name: "C. Tangana", genre: "Flamenco pop" },
      { name: "Bad Gyal", genre: "Pop latino" },
    ]);
    expect(relatedArtists("ROSALÍA", mine, reco, 1)).toHaveLength(1);
  });

  it("sin generos comunes no hay similares, aunque el nombre coincida o los recomiende", () => {
    const trap = [
      { name: "Bad Bunny", score: 1, genres: ["rosalía tribute"], because: ["ROSALÍA"] },
      { name: "Daft Punk", score: 1, genres: ["house"], because: [] },
    ];
    expect(relatedArtists("ROSALÍA", mine, trap)).toEqual([]);
    expect(relatedArtists("ROSALÍA", [], reco)).toEqual([]);
  });

  it("los generos del artista salen de /api/artist/genres; si falla, no hay ninguno", async () => {
    const fetcher = vi.fn(async () => ({ ok: true, json: async () => ({ genres: mine }) }));
    expect(await fetchArtistGenres("A & B", fetcher)).toEqual(mine);
    expect(fetcher.mock.calls[0][0]).toBe("/api/artist/genres?name=A%20%26%20B");
    expect(await fetchArtistGenres("A", async () => ({ ok: false, json: async () => ({}) }))).toEqual([]);
    expect(await fetchArtistGenres("A", async () => { throw new Error("red"); })).toEqual([]);
  });
});
