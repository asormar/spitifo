import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PC_MIN } from "./viewport.js";

/*
 * El CSS no puede importar PC_MIN. El numero vive una sola vez en tokens.css
 * (@custom-media --pc y --pc-down) y este test obliga a que siga siendo el
 * mismo que usa usePc(). Ademas comprueba que no se define en otro archivo.
 */

const SRC = new URL("../", import.meta.url);
const DEFINITIONS = /@custom-media\s+(--pc(?:-down)?)\s*\(\s*(min|max)-width:\s*([\d.]+)px\s*\)/g;

function cssFiles(dir = SRC, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) cssFiles(new URL(`${entry.name}/`, dir), found);
    else if (entry.name.endsWith(".css")) found.push(new URL(entry.name, dir));
  }
  return found;
}

const definitions = cssFiles().flatMap((file) =>
  [...readFileSync(file, "utf8").matchAll(DEFINITIONS)].map((m) => ({
    file: file.pathname.split("/").pop(),
    name: m[1],
    kind: m[2],
    px: Number(m[3]),
  }))
);

const one = (name) => {
  const found = definitions.filter((d) => d.name === name);
  expect(found).toHaveLength(1);
  return found[0];
};

describe("umbral de escritorio", () => {
  it("PC_MIN es 960 px", () => {
    expect(PC_MIN).toBe(960);
  });

  it("--pc usa el mismo numero que PC_MIN", () => {
    expect(one("--pc")).toMatchObject({ file: "tokens.css", kind: "min", px: PC_MIN });
  });

  it("--pc-down es el complemento exacto", () => {
    expect(one("--pc-down")).toMatchObject({ file: "tokens.css", kind: "max", px: PC_MIN - 0.02 });
  });
});
