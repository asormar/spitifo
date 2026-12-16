import { describe, expect, it, vi } from "vitest";

/* Sin red o con un despliegue que cambio los hashes, el import del chunk
   rechaza. El cargador lo captura: quien lo llama recibe undefined y decide. */
vi.mock("./ArtistChunk.jsx", () => {
  throw new Error("Sin red");
});

const { loadArtistChunk } = await import("./artistChunk.js");

describe("carga del chunk del artista", () => {
  it("si el chunk no carga, la promesa se resuelve sin error", async () => {
    await expect(loadArtistChunk()).resolves.toBeUndefined();
  });
});
