import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { rowCap } from "./HomeFeed.jsx";

const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
const listen = read("./listen.css");
const search = read("../download/search.css");

/* Ancho de un estante: la ventana menos el riel, 32 px a cada lado y, en
   Windows, la barra de scroll. */
const shelfWidth = (win, rail, bar) => win - rail - 2 * 32 - bar;

describe("pantallas anchas: una fila completa por estante", () => {
  it.each([
    [1440, 5],
    [1920, 8],
    [2560, 11],
  ])("a %i px caben %i tarjetas, con riel de 232 o de 280, con y sin barra", (win, cards) => {
    for (const rail of [232, 280]) {
      for (const bar of [0, 15]) expect(rowCap(shelfWidth(win, rail, bar))).toBe(cards);
    }
  });

  it("una columna mas solo cuando cabe entera, y nunca menos de una", () => {
    expect(rowCap(5 * 176 + 4 * 20)).toBe(5);
    expect(rowCap(5 * 176 + 4 * 20 - 1)).toBe(4);
    expect(rowCap(100)).toBe(1);
  });

  it("la rejilla de listen.css usa las mismas medidas que rowCap", () => {
    expect(listen).toContain("repeat(auto-fill, minmax(176px, 1fr))");
    expect(listen).toMatch(/\.listen \.grid \{[^}]*gap: var\(--sp-5\);/);
    expect(listen).toMatch(/\.listen \.grid \.card \{\s*max-width: 240px;/);
    expect(listen).toMatch(/--gutter: var\(--sp-8\);/);
  });

  it("ni Inicio y Biblioteca ni Buscar tienen tope de 1200", () => {
    expect(listen).not.toContain("max-width: 1200px");
    expect(search).not.toContain("max-width: 1200px");
  });
});
