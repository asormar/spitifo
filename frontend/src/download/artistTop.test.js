import { afterEach, describe, expect, it, vi } from "vitest";
import { artistPopulares, fetchArtistTop } from "./artistTop.js";

afterEach(() => vi.unstubAllGlobals());

const song = (title, extra = {}) => ({ title, artist: "Radiohead", preview_url: "p", extra });
const searched = [song("De busqueda")];

/* Las paginas llaman con TRES argumentos (backend, resultados, nombre): el
   plan que filtraba antes no existia en produccion y ResultRow ya se encarga
   de como suena cada fila, previews de 30 s incluidos. */
describe("artistPopulares", () => {
  it("prefiere las canciones del backend", () => {
    expect(artistPopulares([song("Del backend")], searched, "Radiohead").map((t) => t.title))
      .toEqual(["Del backend"]);
  });

  it("cae a los resultados de Buscar si el backend no trae nada", () => {
    expect(artistPopulares([], searched, "Radiohead").map((t) => t.title))
      .toEqual(["De busqueda"]);
    expect(artistPopulares(undefined, searched, "Radiohead").map((t) => t.title))
      .toEqual(["De busqueda"]);
  });

  it("no hay seccion si ambas fuentes estan vacias", () => {
    expect(artistPopulares([], [], "Radiohead")).toEqual([]);
    expect(artistPopulares([], searched, null)).toEqual([]);
  });

  it("respeta el tope de cinco", () => {
    const many = Array.from({ length: 8 }, (_, i) => song(`Cancion ${i}`));
    expect(artistPopulares(many, [], "Radiohead")).toHaveLength(5);
  });

  it("deja pasar los previews: la fila decide como suena", () => {
    const soloPreview = [{ title: "Solo preview", artist: "Radiohead", preview_url: "p", extra: {} }];
    expect(artistPopulares(soloPreview, [], "Radiohead").map((t) => t.title))
      .toEqual(["Solo preview"]);
  });
});

describe("fetchArtistTop", () => {
  const respuesta = (body) => () =>
    Promise.resolve({ ok: true, json: () => Promise.resolve(body) });

  it("dice failed cuando iTunes cayo, aunque la lista vaya vacia", async () => {
    vi.stubGlobal("fetch", vi.fn(respuesta({ id: 7, songs: [], failed: true })));
    const list = await fetchArtistTop(7);
    expect(list).toHaveLength(0);
    expect(list.failed).toBe(true);
  });

  it("un top vacio de verdad no lleva failed", async () => {
    vi.stubGlobal("fetch", vi.fn(respuesta({ id: 7, songs: [] })));
    const list = await fetchArtistTop(7);
    expect(list).toHaveLength(0);
    expect(list.failed).toBeUndefined();
  });

  it("devuelve las canciones sin marca de fallo", async () => {
    const songs = [song("Creep")];
    vi.stubGlobal("fetch", vi.fn(respuesta({ id: 7, songs })));
    expect(await fetchArtistTop(7)).toEqual(songs);
  });
});
