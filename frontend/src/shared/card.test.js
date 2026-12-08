import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

describe("shared card primitives (R69)", () => {
  it("defines sheet-body and vcard once in shared/card.css", () => {
    const card = read("shared/card.css");
    const ficha = read("download/ficha.css");
    const menus = read("listen/menus.css");

    expect(card).toMatch(/\.sheet-body\s*\{/);
    expect(card).toMatch(/\.vcard\s*\{/);

    // fb/fsheet__b: shared scroll body, not duplicated.
    expect(ficha).not.toMatch(/^\.fb\s*\{/m);
    expect(menus).not.toMatch(/\.fsheet__b\s*\{/);

    // vcard/fvcard: one verdict card primitive, not two copies.
    expect(ficha).not.toMatch(/^\.vcard\s*\{/m);
    expect(menus).not.toMatch(/\.fvcard\s*\{/);
  });

  it("shares the facts/dfacts base rules", () => {
    const card = read("shared/card.css");
    const ficha = read("download/ficha.css");
    const menus = read("listen/menus.css");

    // Common base (display grid, dt color, dd reset) lives in the shared sheet.
    expect(card).toMatch(/\.facts,\s*[\r\n]+\.dfacts\s*\{/);
    expect(card).toMatch(/\.facts dt,\s*[\r\n]+\.dfacts dt\s*\{/);
    expect(card).toMatch(/\.facts dd,\s*[\r\n]+\.dfacts dd\s*\{/);

    // The duplicated per-sheet copies are gone.
    expect(ficha).not.toMatch(/\.facts dt\s*\{[^}]*color:\s*var\(--mut\)/);
    expect(ficha).not.toMatch(/\.facts dd\s*\{[^}]*overflow-wrap:\s*anywhere/);
    expect(menus).not.toMatch(/^\.dfacts dt\s*\{/m);
    expect(menus).not.toMatch(/^\.dfacts dd\s*\{/m);
  });
});
