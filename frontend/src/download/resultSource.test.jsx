import { readFileSync } from "node:fs";
import renderToString from "preact-render-to-string";
import { describe, expect, it, vi } from "vitest";
import { ResultRow } from "./ResultRow.jsx";

vi.mock("../listen/ListenProvider.jsx", () => ({ useListen: () => ({ ctx: {}, model: {} }) }));

/*
 * LA FUENTE Y LA DURACION EN EL MOVIL (R53, U-search-ux-8)
 *
 * Sin navegador: se lee rows.css y se mira que, por debajo de PC, la segunda
 * linea de un resultado sea «artista · sigla · duracion» sin encoger lo ultimo.
 */

const css = readFileSync(new URL("./rows.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/* [selectores, cuerpo] de las reglas que valen en el movil: las sueltas y las
   de @media (--pc-down). */
function phoneRules(source) {
  const out = [];
  let depth = 0;
  let start = 0;
  let open = 0;
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "{") {
      if (depth++ === 0) open = i;
    } else if (source[i] === "}" && --depth === 0) {
      const head = source.slice(start, open).trim();
      const body = source.slice(open + 1, i);
      if (head === "@media (--pc-down)") out.push(...phoneRules(body));
      else if (!head.startsWith("@")) out.push([head.split(/,(?![^(]*\))/).map((s) => s.trim()), body]);
      start = i + 1;
    }
  }
  return out;
}

const rules = phoneRules(css);
const bodies = (test) => rules.filter(([sel]) => sel.some(test)).map(([, body]) => body).join(";");
const hidden = /display:\s*none/;
const search = (sel) => !sel.includes(".rlist--compact");

describe("la fuente de cada resultado en el movil", () => {
  it("la sigla ya no se ve en el movil, pero la duracion sigue en su linea", () => {
    const hidingSrc = rules.filter(
      ([sel, body]) => hidden.test(body) && sel.some((s) => search(s) && /(^|[.\s])\.res__src$/.test(s)),
    );
    expect(hidingSrc.length).toBeGreaterThan(0);
    const hidingNum = rules.filter(
      ([sel, body]) => hidden.test(body) && sel.some((s) => search(s) && /\.(num)$/.test(s)),
    );
    expect(hidingNum).toEqual([]);
  });

  it("la duracion no se repite en una columna aparte", () => {
    expect(bodies((s) => s === ".res__f")).toMatch(hidden);
  });

  it("solo se recorta el artista: la sigla y la duracion no encogen", () => {
    expect(bodies((s) => /\.res__s$/.test(s) && s.startsWith(".rsec "))).toMatch(/min-width:\s*0/);
    for (const part of [".src", ".num"]) {
      expect(bodies((s) => s.endsWith(`.res__m > ${part}`) && search(s)), part).toMatch(/flex:\s*none/);
    }
  });

  it("la linea lleva solo la duracion; el nombre accesible, todo", () => {
    const html = renderToString(
      <ResultRow
        t={{ source: "archive", title: "Malamente", artist: "ROSALÍA", duration_s: 221, extra: { size_mb: 34, format: "FLAC" } }}
        i={0}
        query="malamente"
        onMenu={() => {}}
      />,
    );
    expect(html).not.toContain('class="src"');
    expect(html).toContain("Internet Archive");
    expect(html).toContain('<span class="num">3:41</span>');
    expect(html).toContain("3:41 · 34 MB · FLAC");
  });

  it("sin duracion no deja un hueco en la linea", () => {
    const html = renderToString(
      <ResultRow t={{ source: "ytdlp", title: "x", artist: "y", extra: {} }} i={0} query="x" onMenu={() => {}} />,
    );
    expect(html).not.toContain('<span class="num">');
  });
});

describe("etiqueta de versión y descarga al final de la fila", () => {
  const row = (t, props = {}) =>
    renderToString(<ResultRow t={t} i={0} query="rosalia despecha" onMenu={() => {}} onDl={() => {}} {...props} />);

  it("una remezcla lleva «Remezcla» y una versión de otro, «Versión»", () => {
    expect(row({ source: "ytdlp", title: "DESPECHÁ (Jersey Club Remix)", artist: "nusar3000", extra: {} }))
      .toContain('<span class="vb">Remezcla</span>');
    expect(row({ source: "itunes", title: "Despechá", artist: "KIDZ BOP Kids", extra: {} }))
      .toContain('<span class="vb">Versión</span>');
    expect(row({ source: "itunes", title: "DESPECHÁ", artist: "ROSALÍA", extra: {} })).not.toContain('class="vb"');
  });

  it("la marca del backend (`extra.version`) cuenta aunque el texto no la diga", () => {
    const html = row({ source: "ytdlp", title: "Despechá (en vivo)", artist: "ROSALÍA", extra: { version: true } });
    expect(html).toContain('<span class="vb">Versión</span>');
  });

  it("el hueco final es Descargar, sin corazón en la fila", () => {
    const html = row({ source: "itunes", title: "DESPECHÁ", artist: "ROSALÍA", extra: {} });
    expect(html).toContain('aria-label="Descargar"');
    expect(html).not.toContain("Guardar «DESPECHÁ»");
    expect(html).not.toContain("en tu biblioteca\"");
  });

  it("lo descargado dice «En este dispositivo» y su hueco ya no es un botón", () => {
    const html = row(
      { source: "itunes", title: "DESPECHÁ", artist: "ROSALÍA", extra: {} },
      { downloaded: true }
    );
    expect(html).toContain("En este dispositivo");
    expect(html).toContain('aria-label="En este dispositivo"');
    expect(html).not.toContain('aria-label="Descargar"');
  });
});
