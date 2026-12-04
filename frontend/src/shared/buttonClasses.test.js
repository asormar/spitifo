import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/* Toda clase btn--* que pone un componente tiene que existir en algun CSS: si
   no, el boton sale con el aspecto que le da el navegador (R68, btn--soft). */

const SRC = fileURLToPath(new URL("../", import.meta.url));
const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]
  );
const files = walk(SRC);
const read = (ext) => files.filter((f) => f.endsWith(ext)).map((f) => [relative(SRC, f), readFileSync(f, "utf8")]);

/* "btn--x" suelto: no cuenta cbtn--x ni settings__btn--x, que son otras clases. */
const USED = /(?<![\w-])btn--[\w-]+/g;
const DEFINED = /(?<![\w-])\.btn--([\w-]+)/g;

describe("clases btn--*", () => {
  it("cada una que usa un .jsx existe en algún .css", () => {
    const defined = new Set(read(".css").flatMap(([, css]) => [...css.matchAll(DEFINED)].map((m) => `btn--${m[1]}`)));
    const missing = read(".jsx").flatMap(([file, src]) =>
      [...src.matchAll(USED)].filter(([cls]) => !defined.has(cls)).map(([cls]) => `${file}: ${cls}`)
    );
    expect(defined.size).toBeGreaterThan(0);
    expect(missing).toEqual([]);
  });
});

/* Ocultar a la vista y dejarlo para el lector de pantalla es .sr-only
   (motion.css). Una clase «vh» no existe: el texto salia en pantalla, y la
   etiqueta del buscador de la lista repetia «Buscar en esta lista» (T18). */
describe("texto solo para lectores de pantalla", () => {
  it("usa .sr-only, que existe, y ninguna clase vh", () => {
    expect(read(".css").some(([, css]) => /(?<![\w-])\.sr-only\b/.test(css))).toBe(true);
    const vh = read(".jsx").filter(([, src]) => /className="(?:[^"]*\s)?vh(?:\s[^"]*)?"/.test(src)).map(([f]) => f);
    expect(vh).toEqual([]);
  });
});
