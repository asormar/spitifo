import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/* El fragmento de 30 s se llama «avance» en toda la app: ni «preview», ni
   «vista previa», ni «muestra» como nombre. Los nombres internos del codigo
   (kind: "preview", previewTrack, preview_url) y los comentarios se quedan:
   solo se miran las cadenas con prosa (con un espacio) y el texto de los JSX,
   que es lo que ve o lee un lector de pantalla. */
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

/* Archivos que otro encargo todavia tiene abiertos: se quitan de aqui cuando
   cambien sus textos (hoy dicen «muestra» en 5 sitios). */
const PENDIENTES = ["discover/ForYouLists.jsx"];

/* «muestra» verbo («muestra el…») no cuenta: solo el nombre, con su articulo,
   su determinante o como encabezado/accion («Escuchar muestra», «muestras de»). */
const WORDS = /\b(?:preview|previews|vista previa|muestras?)\b/i;
const QUOTED = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g;
const JSX_TEXT = /[>}]([^<>{}=;()"`&?][^<>{}=;()"`&?]*)(?=[<{])/g;

const visibleStrings = (code) => {
  const found = [];
  for (const [text] of code.matchAll(QUOTED)) {
    if (/\s/.test(text.slice(1, -1))) found.push(text);
  }
  for (const [, text] of code.matchAll(JSX_TEXT)) found.push(text.trim());
  return found;
};

/* Recorre y lee todo src: el mismo plazo que las otras pruebas de este tipo. */
describe("textos visibles", { timeout: 20_000 }, () => {
  it("ningun texto visible dice «preview», «vista previa» ni «muestra»", () => {
    const hits = sources(SRC)
      .filter(
        (path) =>
          !PENDIENTES.includes(path.slice(SRC.length).replaceAll("\\", "/")),
      )
      .flatMap((path) =>
        visibleStrings(withoutComments(readFileSync(path, "utf8")))
          .filter((text) => WORDS.test(text))
          .map(
            (text) => `${path.slice(SRC.length)}: ${text.replace(/\s+/g, " ")}`,
          ),
      );
    expect(hits).toEqual([]);
  });
});
