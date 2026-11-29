import { describe, expect, it } from "vitest";
import { matchTracks, parseM3u } from "./playlistImport.js";
import { listMenuItems } from "./Overlays.jsx";

/* Texto que produce el backend (tests/test_playlists.py) para una lista con
   tildes y comas. Las rutas absolutas son las de la biblioteca local. */
const exported = [
  "#EXTM3U",
  "#EXTINF:193,ROSALÍA - Despechá",
  "C:\\Music\\Bad Gyal\\Despechá.m4a",
  "#EXTINF:161,Satsuki - Mesmerizer",
  "C:\\Music\\Satsuki\\Mesmerizer.mp3",
  "#EXTINF:200,La Oreja de Van Gogh - Un, dos y tres",
  "C:\\Music\\Otro\\Un, dos y tres.mp3",
].join("\n");

const entries = [
  { key: "a", title: "Despechá", artist: "ROSALÍA" },
  { key: "b", title: "Mesmerizer", artist: "Satsuki" },
  { key: "c", title: "Un, dos y tres", artist: "La Oreja de Van Gogh" },
];

describe("exportar e importar: ida y vuelta", () => {
  it("parseM3u y matchTracks devuelven las mismas canciones y en el mismo orden", () => {
    const tracks = parseM3u(exported);
    const { matches, missing } = matchTracks(tracks, entries);

    expect(missing).toEqual([]);
    expect(tracks.map((_, i) => matches.get(i).key)).toEqual(["a", "b", "c"]);
    expect(tracks.map((t) => `${t.artist} - ${t.title}`)).toEqual([
      "ROSALÍA - Despechá",
      "Satsuki - Mesmerizer",
      "La Oreja de Van Gogh - Un, dos y tres",
    ]);
  });
});

describe("menú ⋯ de la lista", () => {
  it("en PC ofrece «Exportar (M3U)»", () => {
    delete globalThis.window;
    expect(listMenuItems().find(([kind]) => kind === "export")?.[2])
      .toBe("Exportar (M3U)");
  });

  it("en Android no ofrece exportar: el WebView no descarga archivos", () => {
    globalThis.window = { SpitifoAndroid: { share: () => {} } };
    try {
      expect(listMenuItems().some(([kind]) => kind === "export")).toBe(false);
    } finally {
      delete globalThis.window;
    }
  });
});
