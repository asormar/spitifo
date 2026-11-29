import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/* La zona de toque de la barra de progreso (`.scrub::before`) no puede pisar
   los controles que comparten pieza con ella. Sin navegador: las cajas se
   calculan con las medidas literales de player.css y tokens.css. Los dos
   contenedores centran sus controles en vertical y recortan o terminan en su
   borde de abajo, que es donde se apoya la barra. */

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const tokens = read("../shared/tokens.css");
const css = read("./player.css");

/* Declaraciones de las reglas sueltas cuya lista de selectores incluye `selector`,
   en orden de hoja (la ultima gana). */
function rule(selector) {
  const out = {};
  for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectors.split(",").some((s) => s.trim() === selector)) continue;
    for (const [, prop, value] of body.matchAll(/([a-z-]+):\s*([^;]+);/g)) out[prop] = value.trim();
  }
  return out;
}

function px(value, whole) {
  const token = value.match(/^var\((--[a-z0-9-]+)\)$/);
  if (token) return px(tokens.match(new RegExp(`${token[1]}:\\s*([^;]+);`))[1].trim(), whole);
  const less = value.match(/^calc\((100%|var\(--[a-z0-9-]+\)) - (\d+)px\)$/);
  if (less) return px(less[1], whole) - Number(less[2]);
  if (value === "100%") return whole;
  const plain = value.match(/^(\d+)px$/);
  if (plain) return Number(plain[1]);
  throw new Error(`medida no entendida: ${value}`);
}

/* Zona de toque de la barra dentro de `piece`, medida desde el borde de arriba
   de la pieza. La caja `.scrub` va pegada abajo. */
function touchZone(piece, pieceHeight) {
  const box = px(rule(`${piece} .scrub`).height);
  const before = { ...rule(".scrub::before"), ...rule(`${piece} .scrub::before`) };
  const height = px(before.height, box);
  const boxTop = pieceHeight - box;
  if (before.inset === "auto 0 0" && before.transform === "none") {
    return { top: pieceHeight - height, height };
  }
  expect(before.inset).toBe("50% 0 auto");
  expect(before.transform).toBe("translateY(-50%)");
  return { top: boxTop + box / 2 - height / 2, height };
}

/* Borde de abajo de un control centrado en una franja de alto `row`. */
const bottomOf = (height, row) => (row + height) / 2;

describe("zona de toque de la barra de progreso", () => {
  const mini = px(rule(".mini").height);
  const row = px(rule(".mini__row").height, mini);
  const lcd = px(rule(".lcd").height);

  it.each([
    ["titulo", ".mini__txt"],
    ["corazon", ".mini .shrt"],
    ["siguiente", ".mini .mini__next"],
    ["reproducir", ".pbtn"],
  ])("en la pastilla no pisa: %s", (_, selector) => {
    const bottom = bottomOf(px(rule(selector).height, row), row);
    expect(touchZone(".mini", mini).top).toBeGreaterThan(bottom);
  });

  it.each([
    ["portada", ".lcd__cv"],
    ["corazon", ".lcd .shrt"],
  ])("en la pantallita de escritorio no pisa: %s", (_, selector) => {
    const bottom = bottomOf(px(rule(selector).height), lcd);
    expect(touchZone(".lcd", lcd).top).toBeGreaterThan(bottom);
  });

  it("ocupa el hueco libre bajo los controles, menos 1 px de margen", () => {
    expect(touchZone(".mini", mini).height).toBe(mini - bottomOf(px(rule(".mini .shrt").height), row) - 1);
    expect(touchZone(".lcd", lcd).height).toBe(lcd - bottomOf(px(rule(".lcd__cv").height), lcd) - 1);
  });

  it("los controles de la pastilla siguen midiendo al menos 44 px", () => {
    expect(px(rule(".mini__txt").height, row)).toBeGreaterThanOrEqual(44);
  });

  it("fuera de la pastilla y la pantallita sigue midiendo 48 px", () => {
    expect(px(rule(".scrub::before").height)).toBe(48);
  });
});
