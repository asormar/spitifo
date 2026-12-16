import { describe, expect, it } from "vitest";
import { artistLinkFor, linkFromSearch, peekArtistLink, resolveArtistLink } from "./artistLink.js";

describe("Más de <artista>", () => {
  it("solo acepta una coincidencia exacta del nombre", () => {
    expect(linkFromSearch("Soda Stereo", [{ id: 7, name: "soda stereo", genre: "Rock" }])).toEqual({
      type: "itunesartist", id: 7, name: "soda stereo", genre: "Rock",
    });
    expect(linkFromSearch("Soda Stereo", [{ id: 8, name: "Soda Stereo en vivo" }])).toBe(null);
    expect(linkFromSearch("Soda Stereo", [])).toBe(null);
  });

  it("usa el id guardado sin consultar la red", async () => {
    const search = () => { throw new Error("no debe buscar"); };
    const view = await resolveArtistLink("Soda Stereo", [{ artist: "Soda Stereo", artist_id: "77" }], search);
    expect(view).toEqual({ type: "itunesartist", id: "77", name: "Soda Stereo" });
  });

  it("busca el nombre si no hay id guardado", async () => {
    const search = async () => [{ id: 9, name: "Soda Stereo", genre: "Rock" }];
    const view = await resolveArtistLink("Soda Stereo", [], search);
    expect(view).toEqual({ type: "itunesartist", id: 9, name: "Soda Stereo", genre: "Rock" });
  });

  it("devuelve null si la busqueda falla o no coincide", async () => {
    expect(await resolveArtistLink("X", [], async () => { throw new Error("caida"); })).toBe(null);
    expect(await resolveArtistLink("X", [], async () => [{ id: 1, name: "Otro" }])).toBe(null);
  });
});

describe("una sola pagina de artista: lo resuelto se recuerda", () => {
  it("tras la primera busqueda la siguiente visita no espera ni busca", async () => {
    let calls = 0;
    const search = async () => {
      calls += 1;
      return [{ id: 9, name: "Soda Stereo" }];
    };
    expect(peekArtistLink("Soda Stereo", [])).toBe(undefined);
    expect(await artistLinkFor("Soda Stereo", [], search)).toMatchObject({ id: 9 });
    expect(calls).toBe(1);
    expect(peekArtistLink("SODA STEREO", [])).toMatchObject({ type: "itunesartist", id: 9 });
  });

  it("el id guardado se conoce sin esperar ni buscar", () => {
    expect(peekArtistLink("Los Planetas", [{ artist: "Los Planetas", artist_id: 77 }]))
      .toEqual({ type: "itunesartist", id: 77, name: "Los Planetas" });
  });

  it("el id guardado en una cancion manda sobre lo recordado por nombre", async () => {
    const search = async () => [{ id: 3, name: "Nombre Repetido" }];
    expect(await artistLinkFor("Nombre Repetido", [], search)).toMatchObject({ id: 3 });
    const entries = [{ artist: "Nombre Repetido", artist_id: 77 }];
    expect(peekArtistLink("Nombre Repetido", entries)).toEqual({
      type: "itunesartist", id: 77, name: "Nombre Repetido",
    });
    expect(await artistLinkFor("Nombre Repetido", entries, search)).toEqual({
      type: "itunesartist", id: 77, name: "Nombre Repetido",
    });
  });

  it("un «no hay» (o la red caida) no se recuerda: la siguiente visita lo vuelve a intentar", async () => {
    let up = false;
    const search = async () => {
      if (!up) throw new Error("sin red");
      return [{ id: 3, name: "Kiko" }];
    };
    expect(await artistLinkFor("Kiko", [], search)).toBe(null);
    expect(peekArtistLink("Kiko", [])).toBe(undefined);
    up = true;
    expect(await artistLinkFor("Kiko", [], search)).toMatchObject({ id: 3 });
  });
});
