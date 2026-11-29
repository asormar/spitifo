import { readFileSync } from "node:fs";
import { createElement } from "react";
import render from "preact-render-to-string";
import { describe, expect, it } from "vitest";
import MiniPlayer from "./MiniPlayer.jsx";

/* La barra de progreso no puede quitar toques a los controles que comparten
   pieza con ella. En la pastilla del telefono solo muestra el progreso; en la
   pantallita de escritorio se arrastra, con la zona de toque (`.scrub::before`)
   por debajo de la portada y el corazon. Sin navegador: las cajas se calculan
   con las medidas literales de player.css y tokens.css. No mira otras hojas ni
   lo que se pinte encima. */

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
  const rem = value.match(/^([\d.]+)rem$/);
  if (rem) return Number(rem[1]) * 16;
  const plain = value.match(/^(\d+)px$/);
  if (plain) return Number(plain[1]);
  throw new Error(`medida no entendida: ${value}`);
}

/* Borde de abajo de un control centrado en una franja de alto `row`. */
const bottomOf = (height, row) => (row + height) / 2;

describe("barra de progreso de la pastilla", () => {
  const mini = px(rule(".mini").height);
  const row = px(rule(".mini__row").height, mini);

  it("solo muestra: ni control, ni foco, ni zona de toque", () => {
    const html = render(createElement(MiniPlayer, { onOpen() {}, npOpen: false }));
    const bar = html.match(/<div[^>]*class="mini__bar"[^>]*>/)[0];
    expect(bar).toContain('role="progressbar"');
    expect(bar).toContain('aria-valuenow="0"');
    expect(bar).not.toContain("tabindex");
    expect(html).not.toContain('role="slider"');
    expect(html).not.toContain('class="scrub"');
    expect(rule(".mini__bar")["pointer-events"]).toBe("none");
    expect(css).not.toMatch(/\.mini \.scrub\b/);
  });

  it("el titulo ocupa todo el alto de la fila", () => {
    expect(px(rule(".mini__txt").height, row)).toBe(row);
  });

  it.each([
    ["titulo", ".mini__txt"],
    ["corazon", ".mini .shrt"],
    ["siguiente", ".mini .mini__next"],
    ["reproducir", ".pbtn"],
  ])("el boton mide 44 px o mas y no llega a la banda del trazo: %s", (_, selector) => {
    const height = px(rule(selector).height, row);
    expect(height).toBeGreaterThanOrEqual(44);
    expect(bottomOf(height, row)).toBeLessThanOrEqual(mini - px(rule(".mini__bar").height));
  });
});

describe("zona de toque de la barra en la pantallita de escritorio", () => {
  const lcd = px(rule(".lcd").height);
  const before = { ...rule(".scrub::before"), ...rule(".lcd .scrub::before") };
  const zoneTop = lcd - px(before.height);

  /* La portada va centrada en la pieza. */
  const cover = bottomOf(px(rule(".lcd__cv").height), lcd);

  /* El corazon no: va en la primera de las dos lineas de la columna de texto
     (titulo y corazon; meta debajo), y es la columna la que va centrada. */
  const lineHeight = 1.3;
  const heartHeight = px(rule(".lcd .shrt").height);
  const first = Math.max(heartHeight, px("var(--fs-ui)") * lineHeight);
  const column = first + px("var(--fs-label)") * lineHeight;
  const heart = (lcd - column) / 2 + bottomOf(heartHeight, first);

  it("mide el borde real del corazon", () => {
    expect(rule(".lcd__t").font).toContain(`var(--fs-ui) / ${lineHeight}`);
    expect(rule(".lcd__s")["font-size"]).toBe("var(--fs-label)");
    expect(rule(".lcd__s")["line-height"]).toBe(String(lineHeight));
    expect(Math.round(heart)).toBe(41);
  });

  it.each([
    ["portada", cover],
    ["corazon", heart],
  ])("no pisa: %s", (_, bottom) => {
    expect(before.inset).toBe("auto 0 0");
    expect(before.transform).toBe("none");
    expect(zoneTop).toBeGreaterThan(bottom);
  });

  it("ocupa el hueco libre bajo la portada, menos 1 px de margen", () => {
    expect(px(before.height)).toBe(lcd - cover - 1);
  });

  it("fuera de la pantallita sigue midiendo 48 px", () => {
    expect(px(rule(".scrub::before").height)).toBe(48);
  });
});
