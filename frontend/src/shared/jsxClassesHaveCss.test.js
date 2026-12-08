import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

function walk(dir, ext) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p, ext));
    else if (ext.some((x) => p.endsWith(x))) out.push(p);
  }
  return out;
}

function rel(file) {
  return file.slice(ROOT.length).replace(/\\/g, "/").replace(/^\//, "");
}

// Classes used in JSX but intentionally without a CSS rule.
const ALLOWED_NO_CSS = new Set([
  // JS hooks / queried by code, not styled.
  "fy-more",        // ForYou.jsx: closest(".fy-menu, .fy-more")
  "is-multi",       // progress.test.jsx asserts it; state marker on .progstack
  // Test fixtures only (no production style needed).
  "dacts",          // DetailHero.test.jsx slot placeholder
  "handle",         // lostCapture.test.jsx drag-handle fixture
  "x",              // icons.test.jsx className passthrough fixture
  // Semantic / structural markers (layout or meaning comes from other classes/DOM).
  "appop",          // ArtistPopulares section marker alongside .aps
  "cf__end",        // CoverFinder end-state wrapper; inner elements carry the layout
  "dpage--artist",  // detail page modifier (no artist-specific rule)
  "fy-card__t--s",  // ForYou fallback title modifier; no visual spec // TODO decisión
  "fy-gen--off",    // non-clickable genre row; layout comes from .fy-gen
  "hempty",         // home empty-state container; .hempty__note is styled
  "hfeed",          // home feed container/ref target
  "lyr__spacer",    // lyrics header grid placeholder (3rd grid column)
  "np__file",       // Now Playing file-tab structural wrapper
  "pb__row--always",// playback "always on" row modifier
  "qnow",           // queue "now playing" wrapper
  "skel--pulse",    // skeleton modifier; animation comes from .skel
  "smp-btn",        // starter sample button hook alongside .vf
  "store",          // StorageSettings root; .store__* children are styled
  // Needs a design decision and/or a NO-list CSS file (rows.css). // TODO decisión
  "is-resolving",   // ResultRow resolving state; no existing style/name
]);

function cssClasses(files) {
  const names = new Set();
  for (const f of files) {
    const css = readFileSync(f, "utf8");
    for (const m of css.matchAll(/\.([a-zA-Z_][\w-]*)/g)) names.add(m[1]);
  }
  return names;
}

function jsxClassNames(files) {
  const used = new Map(); // class -> Set<file>
  for (const f of files) {
    const src = readFileSync(f, "utf8");
    const add = (name) => {
      if (!/^[a-zA-Z_][\w-]*$/.test(name)) return;
      if (!used.has(name)) used.set(name, new Set());
      used.get(name).add(rel(f));
    };
    const addTokens = (text) => {
      for (const t of text.split(/\s+/).filter(Boolean)) add(t);
    };

    // className="..." / className='...'
    for (const m of src.matchAll(/\bclassName\s*=\s*"([^"]*)"/g)) addTokens(m[1]);
    for (const m of src.matchAll(/\bclassName\s*=\s*'([^']*)'/g)) addTokens(m[1]);

    // className={...} expressions: take string literals that are NOT comparisons,
    // and static parts of template literals.
    for (const m of src.matchAll(/\bclassName\s*=\s*\{([^}]*(?:\{[^}]*\}[^}]*)*)\}/g)) {
      const expr = m[1];
      for (const s of expr.matchAll(/(["'])([^"']*)\1/g)) {
        const before = expr.slice(0, s.index).trimEnd();
        if (/[=!<>]=?$/.test(before)) continue; // comparison, not a class token
        addTokens(s[2]);
      }
      for (const t of expr.matchAll(/`([^`]*)`/g)) {
        for (const part of t[1].split(/\$\{[^}]*\}/g)) addTokens(part);
      }
    }
  }
  return used;
}

describe("JSX class names have CSS", () => {
  it("every className token exists in some CSS file (or is explicitly allowed)", () => {
    const jsx = walk(ROOT, [".jsx"]);
    const css = walk(ROOT, [".css"]);
    const defined = cssClasses(css);
    const used = jsxClassNames(jsx);

    const missing = [...used.entries()]
      .filter(([name]) => !defined.has(name) && !ALLOWED_NO_CSS.has(name))
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([name, files]) => `${name}  (${[...files].slice(0, 2).join(", ")})`);

    expect(missing, "Classes used in JSX but missing from CSS:\n" + missing.join("\n")).toEqual([]);
  });
});
