import { renderToStringAsync } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

/* X53: en PC home.css coloca los chips dentro del bloque azul (position:
   absolute); si se pintan fuera, flotan al pie de la ventana. En el telefono
   van debajo de los atajos. */
let pc = false;
vi.mock("../shared/viewport.js", () => ({ usePc: () => pc, isPc: () => pc }));
vi.mock("./history.js", () => ({ useHistory: () => [] }));
vi.mock("../player/engine.js", () => ({ engine: { getState: () => ({ source: null }), toggle: () => {} } }));
vi.mock("../player/useEngine.js", () => ({ useEngine: (pick) => pick({ source: null, playing: false }) }));

import Mezcla from "./Mezcla.jsx";
import { HomeSkeleton } from "./HomeScreen.jsx";

const song = (title) => ({ key: `A/B/${title}.mp3`, artist: "A", album: "B", title });
const entries = [song("Uno"), song("Dos")];
const byKey = new Map(entries.map((e) => [e.key, e]));

const mezcla = () =>
  renderToStringAsync(<Mezcla entries={entries} byKey={byKey} ctx={{}} top={entries} recent={entries} />);

/* El trozo de HTML del bloque azul, de su apertura a su cierre. */
const hero = (html, open, close) => {
  const start = html.indexOf(open);
  expect(start).toBeGreaterThanOrEqual(0);
  return html.slice(start, html.indexOf(close, start));
};
/* react-dom/server pone class al final: se busca la clase, no la etiqueta. */
const SECTION = ['class="mezcla', "</section>"];

describe("chips de la Mezcla", () => {
  it("en PC van dentro del bloque azul", async () => {
    pc = true;
    expect(hero(await mezcla(), ...SECTION)).toContain('class="mixes"');
  });

  it("en el teléfono van fuera, después de los atajos", async () => {
    pc = false;
    const html = await mezcla();
    expect(hero(html, ...SECTION)).not.toContain('class="mixes"');
    expect(html.indexOf('class="mixes"')).toBeGreaterThan(html.indexOf('class="shortcuts"'));
  });

  it("el esqueleto de Inicio los coloca igual", async () => {
    pc = true;
    expect(hero(await renderToStringAsync(<HomeSkeleton />), 'class="mezcla hsk', "</div>")).toContain('class="mixes"');
    pc = false;
    const phone = await renderToStringAsync(<HomeSkeleton />);
    expect(phone).toContain('class="mezcla hsk hsk--hero"></div>');
    expect(phone).toContain('class="mixes"');
  });
});
