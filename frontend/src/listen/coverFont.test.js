import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * LA LETRA DE UNA PORTADA SE MIDE SOBRE SU PROPIA CAJA
 *
 * Las unidades cq* miden el contenedor ANTECESOR, nunca el elemento que se
 * declara contenedor: puestas en el propio .cv, o sin contenedor por encima,
 * miden la ventana y salian letras de 101-120 px en portadas de 40 px. Sin
 * jsdom no hay layout: aqui se miran las hojas y el JSX; las medidas reales se
 * comprueban en un navegador.
 */

const SRC = fileURLToPath(new URL("../", import.meta.url));

const files = (ext, dir = SRC) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return files(ext, path);
    return e.name.endsWith(ext) && !e.name.includes(".test.") ? [path] : [];
  });

/* Una regla por selector; las de dentro de un @media tambien. */
const parse = (css, file = "") =>
  [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap((m) => {
    const decls = Object.fromEntries(
      m[2].split(";").filter((d) => d.includes(":")).map((d) => {
        const at = d.indexOf(":");
        return [d.slice(0, at).trim(), d.slice(at + 1).replace(/\s+/g, " ").trim()];
      })
    );
    return m[1].split(";").pop().trim().split(/\s*,\s*(?![^(]*\))/)
      .map((selector) => ({ file, selector: selector.replace(/\s+/g, " "), body: m[2], decls }));
  });

const all = files(".css").flatMap((path) =>
  parse(readFileSync(path, "utf8"), relative(SRC, path).split(sep).join("/"))
);

/* Las clases que el JSX pone sobre una .cv: .cv.acv o .lcd__art son el mismo
   elemento que .cv. `mos` se queda fuera: tambien se usa sin .cv. */
const aliases = new Set(["cv"]);
for (const path of files(".jsx")) {
  const code = readFileSync(path, "utf8");
  const found = [
    ...code.matchAll(/<(?:Cover|DockArt)\b[^<]*?className="([^"]+)"/g),
    ...code.matchAll(/className="((?:[^"]* )?cv(?: [^"]*)?)"/g),
    ...code.matchAll(/cx\(\s*((?:"[\w -]+",\s*)*"cv"(?:,\s*"[\w -]+")*)/g),
  ];
  for (const [, list] of found) {
    for (const name of list.match(/[\w-]+/g)) if (name !== "mos") aliases.add(name);
  }
}

/* "a > .b.c d" -> [{compound:"a"}, {compound:".b.c", join:">"}, ...]. */
const compounds = (selector) => {
  const parts = selector.replace(/\s*([>+~])\s*/g, "$1").split(/([ >+~])(?![^(]*\))/);
  return parts.flatMap((p, i) => (i % 2 ? [] : [{ compound: p, join: parts[i - 1] }]));
};
const classes = (compound) => [...compound.replace(/:not\([^)]*\)/g, "").matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
const subject = (selector) => compounds(selector).at(-1).compound;

const CQ = /\d(?:cqw|cqh|cqi|cqb|cqmin|cqmax)\b/;

/* Selectores con unidades cq que no apuntan a un descendiente de un contenedor,
   o que apuntan al propio contenedor. */
function strayCq(sheet, covers = aliases) {
  const containers = new Set(covers);
  for (const r of sheet) {
    if (r.decls["container-type"] || r.decls.container) classes(subject(r.selector)).forEach((c) => containers.add(c));
  }
  const isBox = (compound) => classes(compound).some((c) => containers.has(c));
  return sheet
    .filter((r) => CQ.test(r.body))
    .filter(({ selector }) => {
      const chain = compounds(selector);
      /* El compuesto i es antecesor del sujeto si le sigue " " o ">". */
      const under = chain.some((c, i) => isBox(c.compound) && [" ", ">"].includes(chain[i + 1]?.join));
      return isBox(chain.at(-1).compound) || !under;
    })
    .map((r) => r.selector);
}

/* Reglas que cambian el display de una .cv (grid centra la inicial). Las que
   solo alcanzan a la imagen (img.x) no cuentan. */
const brokenGrid = (sheet, covers = aliases) =>
  sheet
    .filter((r) => r.decls.display && !/^(grid|none)\b/.test(r.decls.display))
    .filter((r) => {
      const last = subject(r.selector);
      return !/^(?!span\b)[a-z]/.test(last) && !last.includes("::") && classes(last).some((c) => covers.has(c));
    })
    .map((r) => `${r.file} ${r.selector}`);

const rule = (file, selector) => {
  const found = all.filter((r) => r.file === file && r.selector === selector);
  return Object.assign({}, ...found.map((r) => r.decls));
};

describe("guardas de las portadas generadas", () => {
  it("encuentra en el JSX las clases que comparten elemento con .cv", () => {
    expect([...aliases]).toEqual(expect.arrayContaining(
      ["acv", "apcard__cv", "dcrow__cv", "bestc__cv", "alcard__cv", "try__av", "lcd__art", "mini__art"]
    ));
  });

  it.each([
    ".cv { font-size: 30cqw }",
    ".cv.cv--round { font-size: 30cqw }",
    ".cv.acv { font-size: 30cqw }",
    ".cv.bestc__cv { font-size: 30cqw }",
    ".bestc__cv { font-size: 30cqw }",
    ".dhero__art > .cv { font-size: 30cqw }",
    "@media (--pc) { .dhero__art > .cv { font-size: clamp(11px, 30cqi, 120px) } }",
    ".suelto span { font-size: 30cqw }",
    ".suelto { width: 10cqmin }",
    ".cv + span { font-size: 30cqw }",
  ])("detecta unidades cq mal puestas: %s", (css) => {
    expect(strayCq(parse(css))).toHaveLength(1);
  });

  it.each([
    ".cv > span:first-child { font-size: 28cqw }",
    ".shelf .bestc__cv span { font-size: 28cqw }",
    ".caja { container-type: inline-size } @media (--pc) { .caja .letra { font-size: 28cqw } }",
  ])("admite unidades cq bajo un contenedor: %s", (css) => {
    expect(strayCq(parse(css))).toEqual([]);
  });

  it("ninguna hoja usa unidades cq fuera de un descendiente de contenedor", () => {
    expect(strayCq(all)).toEqual([]);
  });

  it("ninguna regla quita el grid a una portada generada", () => {
    expect(brokenGrid(all)).toEqual([]);
  });

  it("en la barra de escritorio el display: block es solo para la imagen", () => {
    expect(rule("player/player.css", ".lcd img.lcd__art").display).toBe("block");
    expect(rule("player/player.css", ".lcd .lcd__art")).toMatchObject({ width: "40px", height: "40px" });
  });
});

describe("letra de las portadas generadas", () => {
  const MAX = "var(--cover-initial-max)";

  it("el techo es un token, no un clamp que siempre vale lo mismo", () => {
    expect(readFileSync(join(SRC, "shared/tokens.css"), "utf8")).toMatch(/--cover-initial-max:\s*120px/);
    expect(rule("listen/listen.css", ".cv").font).toBe(`800 ${MAX} / 1 var(--font-display)`);
    expect(all.filter((r) => /\d(?:vmax|vmin)\b/.test(r.body)).map((r) => r.selector)).toEqual([]);
  });

  it("la inicial escala con la portada, sin pasar del tamano que fije el contexto", () => {
    expect(rule("listen/listen.css", ".cv")["container-type"]).toBe("inline-size");
    expect(rule("listen/listen.css", ".cv > span:first-child")["font-size"])
      .toBe(`clamp(11px, 28cqw, min(1em, ${MAX}))`);
  });

  it("en una portada redonda crece en proporcion", () => {
    expect(rule("listen/listen.css", ".cv--round > span:first-child")["font-size"])
      .toBe(`clamp(11px, 32cqw, min(1.15em, calc(${MAX} * 1.15)))`);
  });

  it("el espaciado negativo es relativo y no se hereda del techo de .cv", () => {
    const negative = all
      .filter((r) => r.file === "listen/listen.css" && r.decls["letter-spacing"] === "-0.05em")
      .map((r) => r.selector);
    expect(negative.sort()).toEqual([".art", ".cv > span:first-child"]);
    expect(rule("listen/listen.css", ".cv")["letter-spacing"]).toBeUndefined();
  });
});

describe("inicial de Ahora suena", () => {
  const SHEET = "player/nowplaying.css";

  it("se mide por la portada, que es su contenedor", () => {
    expect(rule(SHEET, ".np__cover")["container-type"]).toBe("inline-size");
    expect(rule(SHEET, ".np__cover .np__art--ph")["font-size"])
      .toBe("clamp(11px, 28cqw, var(--cover-initial-max))");
  });

  it("la miniatura de la Ficha tiene su tamano, despues de la regla general", () => {
    expect(rule(SHEET, ".np__cover--s .np__art--ph")["font-size"]).toBe("var(--fs-headline)");
    const order = all.filter((r) => r.file === SHEET).map((r) => r.selector);
    expect(order.indexOf(".np__cover .np__art--ph")).toBeLessThan(order.indexOf(".np__cover--s .np__art--ph"));
  });

  it("su tamano vive solo en nowplaying.css y no hay otro que no se aplique", () => {
    const sized = all
      .filter((r) => classes(subject(r.selector)).includes("np__art--ph") && (r.decls.font || r.decls["font-size"]))
      .map((r) => `${r.file} ${r.selector}`);
    expect(sized).toEqual([`${SHEET} .np__cover .np__art--ph`, `${SHEET} .np__cover--s .np__art--ph`]);
  });
});
