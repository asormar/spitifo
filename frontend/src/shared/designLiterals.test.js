import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * MEDIDAS DE VALORES FIJOS DEL CSS DE COMPONENTES
 *
 * Recorre todos los .css de src salvo shared/tokens.css (ahi viven los tokens,
 * no es codigo de componente). Cuenta, archivo por archivo, las mismas
 * comprobaciones de la linea base .ux-sim/spotify-gap/ds-baseline.md. La lista
 * provisional designLiterals.baseline.json solo puede bajar: si un recuento
 * sube, o aparece un archivo nuevo con valores fijos, el test falla.
 *
 * Reglas y excepciones (lo que NO se cuenta):
 *   0 y los porcentajes, fr, vh/dvh, env(safe-area-*) y cualquier tamano que no
 *     sea px/rem no compite con una escala en px.
 *   Los valores de reserva de var(--x, 4px) son alternativas legales, no un
 *   valor fijo del componente.
 *   El cuerpo de calc() que contiene var() se mide desde el token; un calc()
 *   sin tokens si se mide.
 *   Los radios de 1px en bordes no son espaciado: un borde no es un hueco.
 *   Los @keyframes se cuentan solo como dato, no bloquean.
 *
 * Para regenerar la lista provisional:
 *   UPDATE_DS_BASELINE=1 npx vitest run src/shared/designLiterals.test.js
 * En PowerShell:
 *   $env:UPDATE_DS_BASELINE=1; npx vitest run src/shared/designLiterals.test.js
 */

const SRC = fileURLToPath(new URL("../", import.meta.url));
const BASELINE_FILE = fileURLToPath(new URL("./designLiterals.baseline.json", import.meta.url));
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
  for (const c of calls(out, "calc")) {
    if (out.slice(c.args, c.end - 1).includes("var(")) out = blank(out, c.args, c.end - 1);
  }
  for (const c of calls(out, "var")) {
    const args = out.slice(c.args, c.end - 1);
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
    if (comma >= 0) out = blank(out, c.args + comma + 1, c.end - 1);
  }
  return out;
}

function declarations(code, props) {
  const re = new RegExp(`(?<![\\w-])(?:${props})\\s*:\\s*([^;}]+)`, "g");
  return [...code.matchAll(re)].map((m) => m[1]);
}

const numbers = (text, unit) =>
  [...text.matchAll(new RegExp(`\\b(\\d+(?:\\.\\d+)?)${unit}\\b`, "g"))].map((m) => Number(m[1]));

function count(code) {
  const out = Object.fromEntries(CHECKS.map((key) => [key, 0]));

  out["raw hex colour"] = [...code.matchAll(/#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})\b/gi)].length;
  out["raw rgb/rgba/hsl"] = [...code.matchAll(/\b(?:rgba?|hsla?)\s*\(/g)].length;

  for (const value of declarations(code, "font-size")) {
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
  out["raw cubic-bezier / easing keyword"] =
    [...code.matchAll(/(?<![\w-])(?:cubic-bezier|steps)\s*\(/g)].length +
    [...code.matchAll(/(?<![\w-])(?:ease-in-out|ease-in|ease-out|ease|linear|step-start|step-end)(?![\w-])/g)].length;

  /* Solo el par de cortes de 960 px: min-width 960 y su complemento 959.98.
     Un max-width: 959px es otro corte, distinto, y no se toca. */
  for (const m of code.matchAll(/@media([^{}]*)\{/g)) {
    out["960px breakpoint literal"] += [...m[1].matchAll(/\(\s*(?:min-width\s*:\s*960px|max-width\s*:\s*959\.98px)\s*\)/g)].length;
  }

  out["backdrop-filter"] = [...code.matchAll(/(?<![\w-])backdrop-filter\s*:/g)].length;
  out["@keyframes"] = [...code.matchAll(/@keyframes\b/g)].length;
  return out;
}

const current = Object.fromEntries(
  cssFiles().map(([key, path]) => [key, count(maskExceptions(stripComments(readFileSync(path, "utf8"))))])
);

const updating = process.env.UPDATE_DS_BASELINE === "1";
let baseline;
if (updating) baseline = { checks: CHECKS, files: current };
else {
  try {
    baseline = JSON.parse(readFileSync(BASELINE_FILE, "utf8"));
  } catch {
    baseline = { checks: CHECKS, files: {} };
  }
}
if (updating) writeFileSync(BASELINE_FILE, `${JSON.stringify(baseline, null, 2)}\n`);

function totals(rows) {
  const out = Object.fromEntries(CHECKS.map((key) => [key, 0]));
  for (const counts of Object.values(rows)) for (const key of CHECKS) out[key] += counts[key] || 0;
  return out;
}

const before = totals(baseline.files);
const after = totals(current);

function summary() {
  const rows = CHECKS.map((key) => `| ${key} | ${before[key]} | ${after[key]} |`);
  console.log(["", "| Check | Antes | Despues |", "| --- | --- | --- |", ...rows, ""].join("\n"));
}

/* DS_FILES=player/,listen/ imprime ademas el detalle por archivo de esas
   carpetas, "lista provisional -> hoy" en cada comprobacion. */
const filesFilter = (process.env.DS_FILES || "").split(",").map((s) => s.trim()).filter(Boolean);

function detail() {
  if (!filesFilter.length) return;
  const keys = CHECKS.filter((key) => !DATA_ONLY.includes(key));
  const rows = Object.entries(current)
    .filter(([file]) => filesFilter.some((prefix) => file.startsWith(prefix)))
    .map(([file, counts]) => `| ${file} | ${keys.map((key) => `${baseline.files[file]?.[key] ?? "-"} -> ${counts[key]}`).join(" | ")} |`);
  console.log(["", `| Archivo | ${keys.join(" | ")} |`, `| --- |${keys.map(() => " --- |").join("")}`, ...rows, ""].join("\n"));
}

describe("valores fijos del CSS de componentes", () => {
  it("imprime el resumen de totales", () => {
    summary();
    detail();
    expect(Object.keys(current).length).toBeGreaterThan(0);
  });

  it("ningun recuento sube y ningun archivo nuevo trae valores fijos", () => {
    const problems = [];
    for (const [file, counts] of Object.entries(current)) {
      const previous = baseline.files[file];
      if (!previous) {
        const total = Object.values(counts).reduce((a, b) => a + b, 0);
        if (total > 0) problems.push(`${file}: archivo nuevo con ${total} valores fijos`);
        continue;
      }
      for (const key of CHECKS) {
        if (DATA_ONLY.includes(key)) continue;
        if (previous[key] === undefined) problems.push(`${file}: falta la comprobacion ${key} en la lista provisional`);
        else if (counts[key] > previous[key]) problems.push(`${file}: ${key} ${previous[key]} -> ${counts[key]}`);
      }
    }
    expect(problems).toEqual([]);
  });
});
