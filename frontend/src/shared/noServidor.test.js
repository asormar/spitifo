import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/* La app no habla de «servidor»: para quien la usa, spitifo es la app. Los
   comentarios del codigo si pueden decirlo; los textos que se pintan, no. */
const SRC = fileURLToPath(new URL("..", import.meta.url));

const sources = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    const code = /\.jsx?$/.test(name) && !/\.(test|testkit)\.jsx?$/.test(name);
    return code ? [path] : [];
  });

const BLOCK = /\/\*[\s\S]*?\*\//g;
const LINE = /(^|[^:"'`\\])\/\/.*$/gm;
const withoutComments = (code) => code.replace(BLOCK, "").replace(LINE, "$1");

/* Recorre y lee todo src: el mismo plazo que las otras pruebas de este tipo. */
describe("textos visibles", { timeout: 20_000 }, () => {
  it("ningun archivo del frontend dice «servidor» fuera de un comentario", () => {
    const hits = sources(SRC).flatMap((path) =>
      withoutComments(readFileSync(path, "utf8"))
        .split("\n")
        .filter((line) => /servidor/i.test(line))
        .map((line) => `${path.slice(SRC.length)}: ${line.trim()}`)
    );
    expect(hits).toEqual([]);
  });
});
