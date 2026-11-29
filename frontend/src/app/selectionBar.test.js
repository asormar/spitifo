import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/*
 * LA BARRA DE SELECCION CON LA COLUMNA "AHORA SUENA" ACOPLADA
 *
 * Sin navegador: se leen desktop.css, shell.css y tokens.css y se calculan las
 * cajas horizontales de la barra, la columna y los avisos para cada ancho de
 * ventana. Los porcentajes son sobre la ventana menos la barra de scroll.
 */

const read = (path) =>
  readFileSync(new URL(path, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const desktop = read("./desktop.css");
const shell = read("./shell.css");
const tokens = read("../shared/tokens.css");

const token = (name) => parseFloat(tokens.match(new RegExp(String.raw`${name}:\s*([\d.]+)px`))[1]);

/* Valor de `name` en la ultima regla que nombra `selector` en su lista. */
function decl(css, selector, name) {
  let value = null;
  for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectors.split(",").some((s) => s.trim() === selector)) continue;
    value = body.match(new RegExp(String.raw`(?<![\w-])${name}:\s*([^;]+);`))?.[1].trim() ?? value;
  }
  return value;
}

/* calc(), min(), var(), px, rem, vw y % a un numero. */
function px(value, vars, percent) {
  let expr = value;
  while (/var\(/.test(expr)) {
    expr = expr.replace(/var\((--[\w-]+)\)/g, (_, v) => (v in vars ? `(${vars[v]})` : `${token(v)}px`));
  }
  expr = expr
    .replace(/calc/g, "")
    .replace(/\b(min|max)\(/g, "Math.$1(")
    .replace(/([\d.]+)rem/g, (_, n) => `${n * 16}`)
    .replace(/([\d.]+)%/g, (_, n) => `${(n * percent) / 100}`)
    .replace(/([\d.]+)vw/g, (_, n) => `${(n * vars.viewport) / 100}`)
    .replace(/px/g, "");
  return Function(`return ${expr}`)();
}

const SCROLLBAR = 16;
const DOCKED = 'html[data-rp="docked"]';

function boxes({ vw, nav, panel }) {
  const width = vw - SCROLLBAR;
  const vars = {
    viewport: vw,
    "--nav-w": `${nav}px`,
    "--np-w": `${panel}px`,
    "--dock-l": `${nav + token("--sp-3")}px`,
    "--gutter": `${Math.min(56, Math.max(16, vw * 0.044))}px`,
    "--np-fit": decl(shell, DOCKED, "--np-fit"),
  };
  const get = (value) => px(value, vars, width);
  const size = get(decl(desktop, `${DOCKED} .selbar`, "width") ?? "NaNpx");
  const center = get(decl(desktop, `${DOCKED} .selbar`, "left") ?? "50%");
  const centerOf = (cls) => {
    const left = get(decl(shell, `${DOCKED} .${cls}`, "left") ?? "var(--dock-l)");
    const right = decl(shell, `${DOCKED} .${cls}`, "right");
    return right ? (left + width - get(right)) / 2 : NaN;
  };
  return {
    bar: { width: size, center, left: center - size / 2, right: center + size / 2 },
    /* La columna va a sp-3 del borde derecho. */
    area: { left: nav, right: width - get("var(--np-fit)") - token("--sp-3") },
    toast: centerOf("lnotice"),
    stream: centerOf("stream-note"),
  };
}

describe("barra de seleccion con la columna acoplada", () => {
  for (const vw of [960, 1024, 1100, 1280, 1920]) {
    for (const panel of [280, 340, 520]) {
      for (const nav of [64, 232, 320]) {
        it(`cabe entre el riel y la columna a ${vw}, panel ${panel}, riel ${nav}`, () => {
          const { bar, area, toast, stream } = boxes({ vw, nav, panel });
          expect(bar.left).toBeGreaterThanOrEqual(area.left);
          expect(bar.right).toBeLessThanOrEqual(area.right);
          expect(toast).toBeCloseTo(bar.center, 5);
          expect(stream).toBeCloseTo(bar.center, 5);
        });
      }
    }
  }

  /* Medido en Chromium (Onest 13px, "999 seleccionadas"): con los textos la
     barra pide 460px; solo con iconos, 274. */
  it("con textos solo si caben; si no, iconos, que caben en el hueco minimo", () => {
    const inner = token("--sp-3") + token("--sp-2");
    const threshold = 16 * parseFloat(desktop.match(/@container selbar \(max-width:\s*([\d.]+)rem\)/)?.[1]);
    expect(threshold + inner).toBeGreaterThanOrEqual(460);
    expect(boxes({ vw: 960, nav: 320, panel: 520 }).bar.width).toBeGreaterThanOrEqual(274);
    expect(boxes({ vw: 1920, nav: 232, panel: 340 }).bar.width - inner).toBeGreaterThan(threshold);
  });

  it("en modo iconos el texto sigue siendo el nombre del boton", () => {
    const block = desktop.slice(desktop.indexOf("@container selbar"));
    const text = block.match(/\.selbar__txt\s*\{([^}]*)\}/)?.[1];
    expect(text).toMatch(/clip-path:\s*inset\(50%\)/);
    expect(text).not.toMatch(/display:\s*none|visibility:\s*hidden/);
    const code = readFileSync(new URL("./BulkBar.jsx", import.meta.url), "utf8");
    for (const name of ["Añadir a cola", "Añadir a playlist"]) {
      expect(code).toContain(`title="${name}"`);
      expect(code).toContain(`<span className="selbar__txt">${name}</span>`);
    }
  });

  it("sin columna acoplada la barra sigue centrada en la ventana", () => {
    expect(decl(desktop, ".selbar", "left")).toBe("50%");
    expect(decl(desktop, ".selbar", "width")).toBeNull();
  });
});
