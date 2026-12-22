import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { requestSearch, takeSearch } from "./searchRequest.js";

describe("pedido de busqueda", () => {
  it("lleva la marca de guardar solo si se pide, y se entrega una vez", () => {
    requestSearch("  rosalia ", { remember: true });
    expect(takeSearch()).toEqual({ text: "rosalia", remember: true });
    expect(takeSearch()).toBeNull();
    requestSearch("Rock");
    expect(takeSearch()).toEqual({ text: "Rock", remember: false });
  });

  it("el ultimo pedido manda tambien en la marca; uno vacio no la cambia", () => {
    requestSearch("escrito", { remember: true });
    requestSearch("Rock");
    expect(takeSearch()).toEqual({ text: "Rock", remember: false });
    requestSearch("escrito", { remember: true });
    requestSearch("  ");
    expect(takeSearch()).toEqual({ text: "escrito", remember: true });
  });

  /* Solo lo que el usuario escribio va a recientes. Un llamador nuevo tiene
     que apuntarse aqui y decidirlo. */
  it("solo marcan los llamadores de texto escrito", () => {
    const SRC = fileURLToPath(new URL("../", import.meta.url));
    const calls = {};
    for (const file of readdirSync(SRC, { recursive: true })) {
      if (!/\.jsx?$/.test(file) || /\.test\./.test(file)) continue;
      const source = readFileSync(join(SRC, file), "utf8");
      for (const [, args] of source.matchAll(/\brequestSearch\((.*)\);/g)) {
        (calls[file.split(sep).join("/")] ||= []).push(/remember: true/.test(args));
      }
    }
    expect(calls).toEqual({
      "app/App.jsx": [false],
      "download/ResultRow.jsx": [false],
      "app/TopBar.jsx": [true, true],
      "discover/DiscoverView.jsx": [false],
      "import/ImportFlow.jsx": [false],
      "listen/rows.jsx": [false],
      "listen/Detail.jsx": [false, false],
      "listen/LibraryScreen.jsx": [true],
      "listen/ListenProvider.jsx": [false],
      "listen/SearchResults.jsx": [true],
      "listen/SimilarArtists.jsx": [false],
      "onboarding/FirstRunCard.jsx": [false],
      "player/NowCards.jsx": [false],
    });
  }, 20_000); // recorre y lee todo src: con la maquina cargada pasaba de 5 s
});
