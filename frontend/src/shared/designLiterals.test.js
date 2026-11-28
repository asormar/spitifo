import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * NINGUN VALOR FIJO EN EL CSS DE COMPONENTES (DESIGN.md, "Scale-Only Rule")
 *
 * Recorre todos los .css de src salvo shared/tokens.css (ahi viven los tokens,
 * no es codigo de componente) y exige 0 en cada comprobacion que bloquea:
 * colores sueltos, tamanos de letra, radios, espaciado, duraciones, curvas y
 * el corte de 960 px. Un valor que no tenga token va a tokens.css (si es de
 * una zona, entre las marcas de su zona) y se usa con var().
 *
 * Reglas y excepciones (lo que NO se cuenta):
 *   0 (incluso 0px), los porcentajes, fr, vh/dvh, env(safe-area-*) y cualquier
 *     tamano que no sea px/rem no compite con una escala en px. Los tamanos en
 *     em tampoco: son relativos al texto de alrededor.
 *   Las llamadas var() enteras (nombre y reserva), salvo la reserva: los numeros
 *     distintos de cero con px/rem/ms/s tras la coma se cuentan aparte, igual
 *     que un color o una curva sueltos en la reserva; 0px no cuenta nunca. Lo que hay alrededor en un calc() si se mide:
 *     calc(var(--sp-2) + 2px) cuenta el 2px.
 *   El atajo font: cuenta como font-size, salvo la tipografia fluida con clamp()
 *   y el interlineado que va tras la barra.
 *   Un borde de 1px no es espaciado.
 *   Los @keyframes y backdrop-filter se cuentan solo como dato.
 *
 * Para ver el detalle por archivo de unas carpetas:
 *   DS_FILES=player/,listen/ npx vitest run src/shared/designLiterals.test.js
 */

const SRC = fileURLToPath(new URL("../", import.meta.url));
const EXCLUDED = new Set(["shared/tokens.css"]);

const CHECKS = [
  "raw hex colour",
  "raw rgb/rgba/hsl",
  "font-size px literal",
  "font-size off the nine steps",
  "radius off the scale",
  "spacing px literal",
  "spacing off the 4px scale",
  "raw duration",
  "raw cubic-bezier / easing keyword",
  "var() fallback literal",
  "960px breakpoint literal",
  "backdrop-filter",
  "@keyframes",
];
/* Solo dato: los @keyframes y el cristal (backdrop-filter) son legitimos; se
   cuentan para vigilar el coste, no para llevarlos a 0. */
const DATA_ONLY = ["@keyframes", "backdrop-filter"];

const NINE = [11, 12, 13, 14, 15, 18, 22, 28, 44];
/* La escala nueva de DESIGN.md (Shapes): 12, 16, 24, 30 y pildora. Los radios
   heredados 14/18/22 se cuentan como fuera de escala a proposito. */
const RADII = [12, 16, 24, 30, 999];
const SPACING = [4, 8, 12, 16, 20, 24, 32, 40, 48];
const SPACING_PROPS = "margin|padding|gap|row-gap|column-gap|inset|top|right|bottom|left";

function cssFiles(dir = SRC, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) cssFiles(path, found);
    else if (entry.name.endsWith(".css")) {
      const key = relative(SRC, path).split(sep).join("/");
      if (!EXCLUDED.has(key)) found.push([key, path]);
    }
  }
  return found.sort((a, b) => a[0].localeCompare(b[0]));
}

/* Los comentarios se rellenan con espacios: asi no se pegan valores vecinos. */
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, (m) => " ".repeat(m.length));
const blank = (s, from, to) => s.slice(0, from) + " ".repeat(to - from) + s.slice(to);

/* Llamadas funcionales con parentesis balanceados (sin contar comillas: en CSS
   no hay literales de cadena con parentesis en ninguna de estas funciones). */
function calls(code, name) {
  const found = [];
  const re = new RegExp(`\\b${name}\\(`, "g");
  for (const m of code.matchAll(re)) {
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < code.length && depth > 0; i++) {
      if (code[i] === "(") depth++;
      else if (code[i] === ")") depth--;
    }
    if (depth === 0) found.push({ start: m.index, args: m.index + m[0].length, end: i });
  }
  return found;
}

function maskExceptions(code) {
  let out = code;
  for (const c of calls(out, "env")) {
    if (/^safe-area-/.test(out.slice(c.args, c.end - 1).trim())) out = blank(out, c.start, c.end);
  }
  /* var() entero (nombre y reserva) no es un valor fijo. Lo que queda de un
     calc() alrededor si se mide: calc(var(--sp-2) + 2px) cuenta el 2px. */
  for (const c of calls(out, "var")) out = blank(out, c.start, c.end);
  return out;
}

/* Colores y curvas sueltos: los mide count() y tambien la reserva de un var(). */
const HEX = /#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})\b/gi;
const RGB_HSL = /\b(?:rgba?|hsla?)\s*\(/g;
const CURVE_CALL = /(?<![\w-])(?:cubic-bezier|steps)\s*\(/g;
const CURVE_KEYWORD = /(?<![\w-])(?:ease-in-out|ease-in|ease-out|ease|linear|step-start|step-end)(?![\w-])/g;
const hits = (text, re) => [...text.matchAll(re)].length;
const colourAndCurveHits = (text) =>
  hits(text, HEX) + hits(text, RGB_HSL) + hits(text, CURVE_CALL) + hits(text, CURVE_KEYWORD);

/* La reserva de un var() tambien es codigo de componente: un literal con
   unidad px/rem/ms/s compite con una escala. Solo se cuentan los distintos de
   cero; un 0 con unidad nunca cuenta. Los porcentajes, em y los valores sin
   unidad quedan fuera, y una reserva que es otra var() la cuenta su llamada. */
function varFallbackLiterals(code) {
  let total = 0;
  for (const c of calls(code, "var")) {
    const args = code.slice(c.args, c.end - 1);
    let depth = 0;
    let comma = -1;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "(") depth++;
      else if (args[i] === ")") depth--;
      else if (args[i] === "," && depth === 0) {
        comma = i;
        break;
      }
    }
    if (comma < 0) continue;
    let fallback = args.slice(comma + 1);
    for (const inner of calls(fallback, "var")) fallback = blank(fallback, inner.start, inner.end);
    for (const m of fallback.matchAll(/\b(\d+(?:\.\d+)?)(?:px|rem|ms|s)\b/g)) {
      if (Number(m[1]) !== 0) total++;
    }
    total += colourAndCurveHits(fallback);
  }
  return total;
}

function declarations(code, props) {
  const re = new RegExp(`(?<![\\w-])(?:${props})\\s*:\\s*([^;}]+)`, "g");
  return [...code.matchAll(re)].map((m) => m[1]);
}

const numbers = (text, unit) =>
  [...text.matchAll(new RegExp(`\\b(\\d+(?:\\.\\d+)?)${unit}\\b`, "g"))]
    .map((m) => Number(m[1]))
    .filter((n) => n !== 0);

function count(code, original = code) {
  const out = Object.fromEntries(CHECKS.map((key) => [key, 0]));

  out["raw hex colour"] = hits(code, HEX);
  out["raw rgb/rgba/hsl"] = hits(code, RGB_HSL);

  /* El tamano dentro del atajo font: (700 18px/1.2 ...) cuenta igual que font-size. */
  for (const raw of [...declarations(code, "font-size"), ...declarations(code, "font")]) {
    /* La tipografia fluida (clamp) y el interlineado tras la barra (/ 16px) no
       compiten con los nueve pasos. */
    let value = raw;
    for (const c of calls(value, "clamp")) value = blank(value, c.start, c.end);
    value = value.replace(/\/\s*\d+(?:\.\d+)?px/g, (m) => " ".repeat(m.length));
    const px = numbers(value, "px");
    out["font-size px literal"] += px.length;
    for (const n of px) if (!NINE.includes(n)) out["font-size off the nine steps"]++;
    for (const rem of numbers(value, "rem")) if (!NINE.includes(rem * 16)) out["font-size off the nine steps"]++;
  }

  for (const value of declarations(code, "[a-z-]*radius")) {
    for (const n of numbers(value, "px")) if (!RADII.includes(n)) out["radius off the scale"]++;
  }

  for (const value of declarations(code, `(?:${SPACING_PROPS})(?:-[a-z-]+)?`)) {
    const px = numbers(value, "px");
    out["spacing px literal"] += px.length;
    for (const n of px) if (!SPACING.includes(n)) out["spacing off the 4px scale"]++;
  }

  out["raw duration"] = [...code.matchAll(/\b\d+(?:\.\d+)?(?:ms|s)\b/g)].filter((m) => Number.parseFloat(m[0]) !== 0).length;
  out["raw cubic-bezier / easing keyword"] = hits(code, CURVE_CALL) + hits(code, CURVE_KEYWORD);

  /* Solo el par de cortes de 960 px: min-width 960 y su complemento 959.98.
     Un max-width: 959px es otro corte, distinto, y no se toca. */
  for (const m of code.matchAll(/@media([^{}]*)\{/g)) {
    out["960px breakpoint literal"] += [...m[1].matchAll(/\(\s*(?:min-width\s*:\s*960px|max-width\s*:\s*959\.98px)\s*\)/g)].length;
  }

  out["backdrop-filter"] = [...code.matchAll(/(?<![\w-])backdrop-filter\s*:/g)].length;
  out["@keyframes"] = [...code.matchAll(/@keyframes\b/g)].length;
  out["var() fallback literal"] = varFallbackLiterals(original);
  return out;
}

const current = Object.fromEntries(
  cssFiles().map(([key, path]) => {
    const code = stripComments(readFileSync(path, "utf8"));
    return [key, count(maskExceptions(code), code)];
  })
);

function totals(rows) {
  const out = Object.fromEntries(CHECKS.map((key) => [key, 0]));
  for (const counts of Object.values(rows)) for (const key of CHECKS) out[key] += counts[key] || 0;
  return out;
}

const now = totals(current);

function summary() {
  const rows = CHECKS.map((key) => `| ${key} | ${now[key]} |`);
  console.log(["", "| Check | Hoy |", "| --- | --- |", ...rows, ""].join("\n"));
}

/* DS_FILES=player/,listen/ imprime ademas el detalle por archivo de esas
   carpetas. */
const filesFilter = (process.env.DS_FILES || "").split(",").map((s) => s.trim()).filter(Boolean);

function detail() {
  if (!filesFilter.length) return;
  const keys = CHECKS.filter((key) => !DATA_ONLY.includes(key));
  const rows = Object.entries(current)
    .filter(([file]) => filesFilter.some((prefix) => file.startsWith(prefix)))
    .map(([file, counts]) => `| ${file} | ${keys.map((key) => counts[key]).join(" | ")} |`);
  console.log(["", `| Archivo | ${keys.join(" | ")} |`, `| --- |${keys.map(() => " --- |").join("")}`, ...rows, ""].join("\n"));
}

describe("valores fijos del CSS de componentes", () => {
  it("imprime el resumen de totales", () => {
    summary();
    detail();
    expect(Object.keys(current).length).toBeGreaterThan(0);
  });

  it("ningun CSS de componente trae valores fijos", () => {
    const problems = [];
    for (const [file, counts] of Object.entries(current)) {
      for (const key of CHECKS) {
        if (!DATA_ONLY.includes(key) && counts[key] > 0) problems.push(`${file}: ${key} ${counts[key]}`);
      }
    }
    expect(problems).toEqual([]);
  });
});
