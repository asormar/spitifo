import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/*
 * LA TABLA DE RESULTADOS ENTRE 960 Y 1199 px (R20, U-desktop-layout-4)
 *
 * Sin navegador: se leen rows.css y shell.css, se resuelve la cascada de las
 * consultas de contenedor para el ancho del contenido y se calcula cuanto le
 * queda al titulo.
 */

const read = (path) =>
  readFileSync(new URL(path, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const rows = read("./rows.css");
const shell = read("../app/shell.css");
const tokens = read("../shared/tokens.css");

/* Bloques `selector { cuerpo }` de un nivel, con llaves balanceadas. */
function blocks(css) {
  const found = [];
  let depth = 0;
  let start = 0;
  let open = 0;
  for (let i = 0; i < css.length; i++) {
    if (css[i] === "{") {
      if (depth++ === 0) open = i;
    } else if (css[i] === "}") {
      if (--depth === 0) {
        found.push([css.slice(start, open).trim(), css.slice(open + 1, i)]);
        start = i + 1;
      }
    }
  }
  return found;
}

/* Las reglas de la tabla que valen con un contenido de `width` px, en orden. */
function tableRules(width) {
  const out = [];
  const walk = (css) => {
    for (const [head, body] of blocks(css)) {
      if (head === "@media (--pc)") walk(body);
      else if (head.startsWith("@container rsec")) {
        const [, side, px] = head.match(/(min|max)-width:\s*([\d.]+)px/);
        if (side === "max" ? width <= Number(px) : width >= Number(px)) walk(body);
      } else if (!head.startsWith("@")) out.push([head.split(",").map((s) => s.trim()), body]);
    }
  };
  for (const [head, body] of blocks(rows)) if (head === "@media (--pc)") walk(body);
  return out;
}

const token = (name) => Number(tokens.match(new RegExp(String.raw`${name}:\s*([\d.]+)px`))[1]);
const px = (value) => {
  const v = value?.match(/var\((--[\w-]+)\)/);
  return v ? token(v[1]) : parseFloat(value);
};

function titleWidth(content) {
  const rules = tableRules(content);
  const get = (selector, prop) =>
    rules
      .filter(([sel]) => sel.includes(selector))
      .map(([, body]) => body.match(new RegExp(String.raw`(?<![\w-])${prop}:\s*([^;]+);`))?.[1])
      .filter(Boolean)
      .at(-1);
  const columns = get(".res", "grid-template-columns").replace("minmax(0, 1fr)", "1fr").split(/\s+/);
  const fixed = columns.filter((c) => c !== "1fr").reduce((sum, c) => sum + px(c), 0);
  const column = content - fixed - (columns.length - 1) * px(get(".res", "column-gap"));
  if (get(".res .thumb", "display") === "none") return column;
  const thumb = Math.max(px(get(".thumb", "width")), px(get(".thumb--wide", "width")));
  return column - thumb - px(get(".res__main", "gap") ?? "var(--sp-3)");
}

/* Barra de scroll clasica de Windows: el peor caso. */
const SCROLLBAR = 16;

function contentWidth({ vw, nav, panel }) {
  const gutter = Math.min(56, Math.max(16, vw * 0.044));
  let right = gutter;
  if (panel) {
    const reserve = Number(shell.match(/--np-fit:[^;]*?-\s*([\d.]+)px\s*\)\s*\)/)?.[1] ?? NaN);
    const fit = Number.isNaN(reserve) ? panel : Math.min(panel, vw - nav - gutter - token("--sp-6") - reserve);
    right = fit + token("--sp-6");
  }
  return Math.min(1200, vw - SCROLLBAR - nav - gutter - right);
}

describe("tabla de resultados en PC", () => {
  for (const vw of [960, 1000, 1100, 1199, 1200, 1440, 1920]) {
    for (const panel of [0, 280, 340, 520]) {
      for (const nav of [64, 232, 320]) {
        it(`titulo de 160 px o mas a ${vw}, panel ${panel || "cerrado"}, riel ${nav}`, () => {
          expect(titleWidth(contentWidth({ vw, nav, panel }))).toBeGreaterThanOrEqual(160);
        });
      }
    }
  }

  it(".rsec es el contenedor de las reglas @container rsec", () => {
    expect(rows).toMatch(/\.rsec\s*\{[^}]*container:\s*rsec\s*\/\s*inline-size/);
  });

  it("el titulo llega a 160 px en todo ancho de contenido desde 260", () => {
    const short = [];
    for (let w = 260; w <= 1200; w++) if (titleWidth(w) < 160) short.push(w);
    expect(short).toEqual([]);
  });

  /* P2-2: con sitio de sobra, artista y album tienen su columna, y la cabecera
     y las filas la empiezan en el mismo punto. */
  it("a 1200 de contenido hay columna de artista y álbum", () => {
    const last = (selector) => tableRules(1200)
      .filter(([sel]) => sel.includes(selector)).map(([, b]) => b.match(/grid-template-columns:\s*([^;]+);/)?.[1]).filter(Boolean).at(-1);
    expect(last(".rsec .thead")).toContain(" 38cqi ");
    expect(last(".rsec .res__txt")).toBe("minmax(0, 1fr) 38cqi");
  });

  it("el panel encogido nunca baja de su minimo de 280 px", () => {
    const reserve = Number(shell.match(/--np-fit:[^;]*?-\s*([\d.]+)px\s*\)\s*\)/)[1]);
    expect(960 - 320 - 960 * 0.044 - token("--sp-6") - reserve).toBeGreaterThanOrEqual(280);
  });

  it("pagina, barra, avisos, panel y asa usan el mismo ancho encogido", () => {
    for (const selector of [".app", ".topbar", ".lnotice", ".np--pane", ".np-divider"]) {
      const rule = new RegExp(
        `html[[]data-rp="docked"] [${selector[0]}]${selector.slice(1)}[^{}]*[{][^}]*var[(]--np-fit[)]`,
      );
      expect(shell, selector).toMatch(rule);
    }
  });
});
