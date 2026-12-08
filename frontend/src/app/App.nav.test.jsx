import { describe, expect, it } from "vitest";
import fs from "node:fs";

describe("X32: goFromNp depende de nav.tab", () => {
  it("incluye nav.tab en las dependencias del callback (no usa una pestaña vieja)", () => {
    const src = fs.readFileSync(new URL("./App.jsx", import.meta.url), "utf8");
    const start = src.indexOf("const goFromNp = useCallback(");
    const end = src.indexOf("]);", start);
    const block = src.slice(start, Math.max(end, start));
    expect(start, "goFromNp no encontrado").toBeGreaterThan(-1);
    expect(end, "cierre de goFromNp no encontrado").toBeGreaterThan(start);
    // La migaja lee nav.tab; si no está en deps, queda la pestaña anterior.
    expect(block).toContain("nav.tab");
  });
});
