import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/*
 * LA PISTA «DESLIZA PARA CAMBIAR DE MODO» NO TAPA LAS BARRAS DE ABAJO
 *
 * Sin navegador: se leen las hojas y se calcula cada pieza desde el borde
 * superior de la barra de navegacion (--nav-h = 0).
 */

const read = (path) =>
  readFileSync(new URL(path, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const shell = read("./shell.css");
const player = read("../player/player.css");
const pill = read("../download/queuePill.css");
const tokens = read("../shared/tokens.css");

/* Todas las declaraciones de las reglas que nombran `selector`, en orden. */
function all(css, selector, name) {
  const found = [];
  for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectors.split(",").some((s) => s.trim() === selector)) continue;
    const value = body.match(new RegExp(String.raw`(?<![\w-])${name}:\s*([^;]+);`))?.[1].trim();
    if (value) found.push(value);
  }
  return found;
}
const decl = (css, selector, name) => all(css, selector, name).at(-1) ?? null;

const token = (name) => tokens.match(new RegExp(String.raw`${name}:\s*([\d.]+px)`))[1];

/* El --mini-h del telefono es el primero de player.css; el del PC no cuenta. */
function px(value) {
  const vars = { "--nav-h": "0px", "--mini-h": decl(player, ":root", "--mini-h") };
  let expr = value;
  while (/var\(/.test(expr)) expr = expr.replace(/var\((--[\w-]+)\)/g, (_, v) => vars[v] ?? token(v));
  expr = expr
    .replace(/env\([^()]*\)/g, "0px")
    .replace(/calc/g, "")
    .replace(/\bmax\(/g, "Math.max(")
    .replace(/px/g, "");
  return Function(`return ${expr}`)();
}

/* Alto medido en Chromium a 390 y 360px: una linea con su relleno. */
const HINT_H = 30;
const hintBottom = (...selectors) =>
  px(selectors.map((s) => decl(shell, s, "bottom")).findLast(Boolean));

describe("pista del gesto", () => {
  it("con el mini-reproductor queda entera por encima", () => {
    const miniTop = px(decl(player, ".mini", "bottom")) + parseFloat(decl(player, ".mini", "height"));
    expect(hintBottom(".swipe-hint", "body.has-mini .swipe-hint")).toBeGreaterThanOrEqual(miniTop);
  });

  it("con el mini-reproductor y la pildora de descargas cabe entre las dos", () => {
    const top = hintBottom(".swipe-hint", "body.has-mini .swipe-hint") + HINT_H;
    expect(top).toBeLessThanOrEqual(px(decl(pill, "body.has-mini .qpike", "bottom")));
  });

  it("con la pildora de descargas y sin reproductor cabe debajo de ella", () => {
    const top = hintBottom(".swipe-hint", "body.has-queue:not(.has-mini) .swipe-hint") + HINT_H;
    expect(top).toBeLessThanOrEqual(px(decl(pill, ".qpike", "bottom")));
  });
});
