import { renderToString } from "preact-render-to-string";
import { describe, expect, it, vi } from "vitest";
import SearchResults from "./SearchResults.jsx";
import BestResult from "../download/BestResult.jsx";

vi.mock("../app/useNav.js", () => ({ useNav: () => ({ goTab() {} }) }));
vi.mock("../player/useEngine.js", () => ({ useEngine: (pick) => pick({ track: null, playing: false }) }));
vi.mock("../download/resultPlayback.js", () => ({
  useResultPlayback: () => ({ play() {}, isCurrent: false, playing: false }),
}));

/* Mejor resultado de la biblioteca y de Buscar: una sola tarjeta (R79). */
const entry = { key: "k1", title: "Malamente", artist: "ROSALÍA", album: "El mal querer" };
const none = { songs: [], artists: [], albums: [], lists: [] };
const library = (best) => renderToString(<SearchResults r={{ ...none, best }} query="mala" ctx={{}} />);
const search = () => {
  const t = { source: "itunes", source_id: "1", title: "Malamente", artist: "ROSALÍA", downloadable: true };
  const best = { kind: "song", title: "Malamente", sub: "ROSALÍA · El mal querer", item: t };
  return renderToString(<BestResult best={best} results={[t]} query="mala" onOpen={() => {}} />);
};
/* El esqueleto de clases, sin las del tono de la portada. */
const shape = (html) => [...html.matchAll(/class="([^"]*)"/g)].map((m) => m[1].replace(/\s*cv-p\d+/g, ""));
const card = (html) => html.slice(html.indexOf('<div class="bestc"'));

describe("mejor resultado de la biblioteca", () => {
  it("usa la tarjeta de Buscar: tipo encima y la línea gris sin el tipo", () => {
    const html = library({ kind: "song", item: entry });
    expect(html).toContain('class="bestc"');
    expect(html).toContain('<span class="bestc__kind">Canción</span>');
    expect(html).toContain('<span class="bestc__m">ROSALÍA · El mal querer</span>');
    expect(html).not.toContain("best__");
  });

  it("artista y álbum llevan su tipo encima y la portada de 72", () => {
    const artist = library({ kind: "artist", item: { id: "a", name: "ROSALÍA", entries: [entry] } });
    expect(artist).toContain('<span class="bestc__kind">Artista</span>');
    expect(artist).toContain('<span class="bestc__m">1 canción</span>');
    expect(artist).toContain("cv--round");
    expect(artist).toContain("--s:72px");
    const album = library({ kind: "album", item: { id: "b", name: "El mal querer", artist: "ROSALÍA", entries: [entry] } });
    expect(album).toContain('<span class="bestc__kind">Álbum</span>');
    expect(album).toContain('<span class="bestc__m">ROSALÍA · 1 canción</span>');
  });

  it("pinta las mismas piezas que la de Buscar", () => {
    expect(shape(card(library({ kind: "song", item: entry })))).toEqual(shape(card(search())));
  });
});
