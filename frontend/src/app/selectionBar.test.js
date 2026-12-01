import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/*
 * LA BARRA DE SELECCION ENTRE EL RIEL Y LA COLUMNA "AHORA SUENA"
 *
 * Sin navegador: se leen las hojas de estilo y se calculan las cajas
 * horizontales de la barra, el hueco de las paginas y los avisos para cada
 * ancho de ventana, con y sin columna. Los porcentajes son sobre la ventana
 * menos la barra de scroll.
 */

const read = (path) =>
  readFileSync(new URL(path, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const desktop = read("./desktop.css");
const shell = read("./shell.css");
const stream = read("../player/streamErrors.css");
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

/* Sin columna (panel 0) no hay data-rp: manda la regla base. */
function boxes({ vw, nav, panel }) {
  const width = vw - SCROLLBAR;
  /* Lo que declara la regla acoplada (shell.css o la propia hoja) o, si no, la
     de siempre. */
  const rule = (css, cls, name) => {
    const docked = panel
      ? decl(shell, `${DOCKED} .${cls}`, name) ?? decl(css, `${DOCKED} .${cls}`, name)
      : null;
    return docked ?? decl(css, `.${cls}`, name);
  };
  const vars = {
    viewport: vw,
    "--nav-w": `${nav}px`,
    "--np-w": `${panel}px`,
    "--dock-l": `${nav + token("--sp-3")}px`,
    "--gutter": `${Math.min(56, Math.max(16, vw * 0.044))}px`,
    "--np-fit": decl(shell, DOCKED, "--np-fit"),
  };
  vars["--sel-end"] = rule(desktop, "selbar", "--sel-end");
  const get = (value) => px(value, vars, width);
  const size = get(rule(desktop, "selbar", "width"));
  const center = get(rule(desktop, "selbar", "left"));
  const centerOf = (css, cls) => (get(rule(css, cls, "left")) + width - get(rule(css, cls, "right"))) / 2;
  /* La columna va a sp-3 del borde derecho. */
  const column = panel ? get("var(--np-fit)") + token("--sp-3") : 0;
  return {
    bar: { width: size, center, left: center - size / 2, right: center + size / 2 },
    area: { left: nav, right: width - column },
    toast: centerOf(shell, "lnotice"),
    stream: centerOf(stream, "stream-note"),
  };
}

describe("barra de seleccion en el hueco de las paginas", () => {
  for (const vw of [960, 1024, 1100, 1280, 1920]) {
    for (const panel of [0, 280, 340, 520]) {
      for (const nav of [64, 232, 280, 320]) {
        it(`cabe en su hueco a ${vw}, panel ${panel}, riel ${nav}`, () => {
          const { bar, area, toast, stream } = boxes({ vw, nav, panel });
          expect(bar.left).toBeGreaterThanOrEqual(area.left);
          expect(bar.right).toBeLessThanOrEqual(area.right);
          expect(toast).toBeCloseTo(bar.center, 5);
          expect(stream).toBeCloseTo(bar.center, 5);
        });
      }
    }
  }

  /* Medido en Chromium (Onest 13px): con los textos la barra pide 470px con
     "999 seleccionadas" y 475 con cuatro cifras; solo con iconos, 277 y 282. */
  it("con textos solo si caben; si no, iconos, que caben en el hueco minimo", () => {
    const inner = token("--sp-3") + token("--sp-2");
    const threshold = 16 * parseFloat(desktop.match(/@container selbar \(max-width:\s*([\d.]+)rem\)/)?.[1]);
    expect(threshold).toBeGreaterThanOrEqual(475);
    expect(boxes({ vw: 960, nav: 320, panel: 520 }).bar.width).toBeGreaterThanOrEqual(282);
    expect(boxes({ vw: 1920, nav: 232, panel: 340 }).bar.width - inner).toBeGreaterThan(threshold);
  });

  it("con la columna flotando (over), los avisos no la tapan", () => {
    for (const cls of ["lnotice", "stream-note"]) {
      const re = new RegExp(String.raw`html\[data-rp="over"\] \.${cls}[^{]*\{\s*right: calc\(var\(--np-w\) \+ var\(--sp-6\)\)`);
      expect(shell).toMatch(re);
    }
  });

  it("en modo iconos los tres botones miden 44px", () => {
    const block = desktop.slice(desktop.indexOf("@container selbar"));
    for (const name of ["width", "height"]) {
      expect(px(decl(block, ".selbar__btn", name), {}, 0)).toBe(44);
    }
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

  /* La ventana minima de Tauri es de 380px. */
  it("por debajo de 960 va centrada en la ventana y tambien sabe si le caben los textos", () => {
    const base = desktop.match(/\n\.selbar\s*\{([^}]*)\}/)[1];
    expect(base).toMatch(/left:\s*50%;/);
    expect(base).toMatch(/container:\s*selbar \/ inline-size;/);
    const width = px(base.match(/(?<![\w-])width:\s*([^;]+);/)[1], {}, 380 - SCROLLBAR);
    expect(width).toBeGreaterThanOrEqual(282);
  });
});

/* La caja `.selbar` conserva su ancho definido (de el depende la consulta de
   contenedor): lo que se ve es `.selbar__pill`, que en modo iconos se encoge.
   Medido en Chromium: caja de 344 a 484px, pastilla de 244px. */
describe("en modo iconos la barra mide lo que sus iconos", () => {
  const code = readFileSync(new URL("./BulkBar.jsx", import.meta.url), "utf8");
  const fit = () => read("./selbar.css");

  it("la barra carga su hoja y envuelve cuenta y botones en la pastilla", () => {
    expect(code).toContain('import "./selbar.css";');
    const pill = code.slice(code.indexOf('<div className="selbar__pill">'));
    expect(code).toContain('<div className="selbar__pill">');
    for (const part of ["<b>{note}</b>", "Añadir a cola", "Añadir a playlist", "Limpiar selección"]) {
      expect(pill).toContain(part);
    }
  });

  it("la pastilla ocupa la barra y solo en modo iconos se ajusta al contenido", () => {
    const css = fit();
    const at = css.indexOf("@container selbar");
    const threshold = (sheet) => sheet.match(/@container selbar \(max-width:\s*([\d.]+rem)\)/)?.[1];
    expect(threshold(css)).toBe(threshold(desktop));
    expect(decl(css.slice(0, at), ".selbar__pill", "inset")).toBe("0");
    expect(decl(css.slice(0, at), ".selbar__pill", "width")).toBeNull();
    expect(decl(css.slice(0, at), ".selbar__pill", "margin-inline")).toBe("auto");
    expect(decl(css.slice(at), ".selbar__pill", "width")).toBe("fit-content");
  });

  it("la caja no pinta nada ni recibe clics: solo la pastilla", () => {
    const css = fit();
    const box = ".selbar.selbar[data-state]";
    expect(decl(css, box, "background")).toBe("none");
    expect(decl(css, box, "box-shadow")).toBe("none");
    expect(decl(css, box, "pointer-events")).toBe("none");
    expect(decl(css, '.selbar[data-state="open"] .selbar__pill', "pointer-events")).toBe("auto");
    expect(decl(css, ".selbar__pill", "background")).toBe("var(--ink)");
    expect(decl(css, ".selbar__pill", "box-shadow")).toBe("var(--shadow)");
  });
});
