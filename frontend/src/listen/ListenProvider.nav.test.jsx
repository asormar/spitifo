import { describe, expect, it } from "vitest";
import fs from "node:fs";

describe("X33: backLabel lee el nav vigente sin recrear el contexto", () => {
  const src = fs.readFileSync(new URL("./ListenProvider.jsx", import.meta.url), "utf8");

  it("mantiene el nav en un ref actualizado en cada render", () => {
    expect(src).toMatch(/const navRef = useRef\(nav\)/);
    expect(src).toMatch(/navRef\.current = nav/);
  });

  it("backLabel lee desde navRef.current (no un nav capturado en el memo)", () => {
    expect(src).toMatch(/backLabel:\s*\(\)\s*=>\s*backToLabel\(navRef\.current\)/);
    expect(src).not.toMatch(/backLabel:\s*\(\)\s*=>\s*backToLabel\(nav\)/);
  });
});
