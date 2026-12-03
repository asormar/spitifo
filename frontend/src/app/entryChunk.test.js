import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/* R65 · El chunk de entrada (lo que index.html carga antes de pintar) tiene su
   propio tope en scripts/perf/budgets.json, y lo que solo se abre a demanda no
   viaja en el. */

const root = fileURLToPath(new URL("../../../", import.meta.url));
const script = join(root, "scripts/perf/check_size.mjs");
const budgets = JSON.parse(readFileSync(join(root, "scripts/perf/budgets.json"), "utf8"));

const dirs = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

/* Un dist de mentira: index.html con su script, un modulepreload y su hoja, y
   un chunk perezoso que no cuenta para la entrada. */
function fakeDist({ entryJs, preloadJs = 100, entryCss = 100, lazyJs = 100 }) {
  const dir = mkdtempSync(join(tmpdir(), "spitifo-entry-"));
  dirs.push(dir);
  mkdirSync(join(dir, "assets"));
  const put = (name, bytes) => writeFileSync(join(dir, "assets", name), "x".repeat(bytes));
  put("index-a.js", entryJs);
  put("shared-b.js", preloadJs);
  put("index-c.css", entryCss);
  put("Lazy-d.js", lazyJs);
  writeFileSync(
    join(dir, "index.html"),
    `<!doctype html><html><head>
    <script type="module" crossorigin src="/assets/index-a.js"></script>
    <link rel="modulepreload" crossorigin href="/assets/shared-b.js">
    <link rel="stylesheet" crossorigin href="/assets/index-c.css">
    </head><body></body></html>`
  );
  return dir;
}

function run(dir) {
  try {
    return { code: 0, out: execFileSync(process.execPath, [script, "bundle", dir], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } }) };
  } catch (e) {
    return { code: e.status, out: `${e.stdout}` };
  }
}

describe("check_size: chunk de entrada", () => {
  it("tiene topes propios de JS y CSS", () => {
    expect(budgets.entry?.js?.budget).toBeGreaterThan(0);
    expect(budgets.entry?.css?.budget).toBeGreaterThan(0);
  });

  it("mide el script de entrada mas sus modulepreload, no los chunks perezosos", () => {
    const { code, out } = run(fakeDist({ entryJs: 1000, preloadJs: 234, lazyJs: 50_000 }));
    expect(code).toBe(0);
    expect(out).toMatch(/Entry JS \(2 files\) \| 1\.2 KiB/);
    expect(out).toMatch(/Entry CSS \(1 files\)/);
  });

  it("falla si la entrada pasa de su tope aunque el total quepa", () => {
    const { code, out } = run(fakeDist({ entryJs: budgets.entry.js.budget + 1 }));
    expect(code).toBe(1);
    expect(out).toMatch(/::error::Entry JS/);
  });
});

describe("App: lo que no pinta en el primer cuadro no va en la entrada", () => {
  const read = (f) => readFileSync(fileURLToPath(new URL(f, import.meta.url)), "utf8");
  const app = read("./App.jsx");
  const extras = read("./ShellExtras.jsx");
  const staticImport = (src, path) => new RegExp(`^import [^;]*"${path.replace(/[.]/g, "\\.")}"`, "m").test(src);

  it("ShellExtras se pide con import()", () => {
    expect(app).toContain('import("./ShellExtras.jsx")');
    expect(staticImport(app, "./ShellExtras.jsx")).toBe(false);
  });

  it.each(["../player/StreamErrors.jsx", "./PanelDivider.jsx", "./BulkBar.jsx", "../player/VideoHost.jsx"])(
    "%s llega por ShellExtras, no desde App",
    (path) => {
      expect(staticImport(app, path)).toBe(false);
      expect(app).not.toContain(`import("${path}")`);
      expect(extras).toContain(`"${path}"`);
    }
  );

  it("no usa el objeto React por defecto (arrastra toda la API de compat a la entrada)", () => {
    expect(app).not.toMatch(/^import React\b/m);
    expect(app).not.toMatch(/\bReact\.\w+\(/);
  });
});
