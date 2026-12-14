import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

const css = read("./pages.css");
const row = read("./rows.jsx");
const head = read("./PlaylistTools.jsx");

function colCount(source, marker) {
  // find a --cols declaration inside a rule whose selector contains `marker`
  const re = /([^{}]+)\{([^}]+)\}/g;
  for (const m of source.matchAll(re)) {
    if (!m[1].includes(marker)) continue;
    const cols = m[2].match(/--cols:\s*([^;]+);/);
    if (cols) return cols[1].trim().split(/\s+/).length;
  }
  return 0;
}

describe("list selection columns", () => {
  it("adds one grid column for the checkbox in selection mode (header and rows)", () => {
    const normal = colCount(css, ".srow--lst");
    const selecting = colCount(css, ".srow--lst.srow--selecting");
    expect(normal).toBeGreaterThan(0);
    expect(selecting).toBe(normal + 1);
  });

  it("keeps the extra column in narrow list tables too", () => {
    const narrow760 = css.match(/@container dtable \(max-width: 759\.98px\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
    const narrow620 = css.match(/@container dtable \(max-width: 619\.98px\) \{([\s\S]*?)\n\}/)?.[1] ?? "";

    const n760 = colCount(narrow760, ".srow--lst");
    const s760 = colCount(narrow760, ".srow--lst.srow--selecting");
    const n620 = colCount(narrow620, ".srow--lst");
    const s620 = colCount(narrow620, ".srow--lst.srow--selecting");

    expect(n760).toBeGreaterThan(0);
    expect(n620).toBeGreaterThan(0);
    expect(s760).toBe(n760 + 1);
    expect(s620).toBe(n620 + 1);
  });

  it("adds it to «Todas tus canciones» too", () => {
    expect(colCount(css, ".srow--lib.srow--selecting")).toBe(colCount(css, ".srow--t.srow--lib") + 1);
  });

  it("marks the row and header when selection mode is on", () => {
    expect(row).toMatch(/select.*srow--selecting|srow--selecting.*select/s);
    expect(head).toMatch(/bulk.*thd--selecting|thd--selecting.*bulk/s);
  });
});
