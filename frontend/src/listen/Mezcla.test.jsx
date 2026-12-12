import { renderToStringAsync } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/* X53: en PC home.css coloca los chips dentro del bloque azul (position:
   absolute); si se pintan fuera, flotan al pie de la ventana. En el telefono
   van debajo de los atajos. */
let pc = false;
let engineState = { source: null, playing: false, track: null };
vi.mock("../shared/viewport.js", () => ({ usePc: () => pc, isPc: () => pc }));
vi.mock("./history.js", () => ({ useHistory: () => [] }));
vi.mock("../player/engine.js", () => ({ engine: { getState: () => ({ source: null }), toggle: () => {} } }));
vi.mock("../player/useEngine.js", () => ({ useEngine: (pick) => pick(engineState) }));

beforeEach(() => {
  pc = false;
  engineState = { source: null, playing: false, track: null };
});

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

/* X63: en PC solo filas completas de cuatro (8 si los hay, si no 4); el
   telefono enseña todos, hasta 8. */
describe("atajos de Inicio", () => {
  const many = (n) => Array.from({ length: n }, (_, i) => song(`T${i}`));
  const count = async (n) => {
    const list = many(n);
    const html = await renderToStringAsync(
      <Mezcla entries={list} byKey={new Map(list.map((e) => [e.key, e]))} ctx={{}} top={list} recent={[]} />
    );
    return html.split('class="shortcut"').length - 1;
  };

  it.each([[3, 3], [4, 4], [5, 4], [7, 4], [8, 8], [12, 8]])("en PC, con %i salen %i", async (n, shown) => {
    pc = true;
    expect(await count(n)).toBe(shown);
  });

  it("en el teléfono salen todos, hasta 8", async () => {
    pc = false;
    expect(await count(5)).toBe(5);
    expect(await count(12)).toBe(8);
  });
});

/* T92.2: el atajo que suena va teñido (is-current) y lleva las barras tras el
   título, sonando o en pausa. */
describe("el atajo que suena", () => {
  it("sonando: is-current con las barras en marcha", async () => {
    engineState = { source: "library:Atajos", playing: true, track: { key: entries[0].key } };
    const html = await mezcla();
    expect(html).toContain('class="shortcut is-current"');
    expect(html).toContain('class="eq"');
    expect(html).toContain("data-on");
  });

  it("en pausa: is-current con las barras quietas", async () => {
    engineState = { source: "library:Atajos", playing: false, track: { key: entries[0].key } };
    const html = await mezcla();
    expect(html).toContain('class="shortcut is-current"');
    expect(html).toContain('class="eq"');
    expect(html).not.toContain("data-on");
  });

  it("si suena otra canción, ningún atajo va marcado", async () => {
    engineState = { source: "library:Atajos", playing: true, track: { key: "otra.mp3" } };
    const html = await mezcla();
    expect(html).not.toContain("is-current");
    expect(html).not.toContain('class="eq"');
  });
});
