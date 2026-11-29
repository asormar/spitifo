import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/*
 * LA LETRA DE UNA PORTADA SE MIDE SOBRE SU PROPIA CAJA
 *
 * Las unidades cq* miden el contenedor ANTECESOR, nunca el elemento que se
 * declara contenedor: puestas en el propio .cv median la ventana y salian
 * letras de 101-120 px en portadas de 40 px. Sin jsdom no hay layout: aqui se
 * mira la hoja; las medidas reales se comprueban en un navegador.
 */

const SRC = fileURLToPath(new URL("../", import.meta.url));

const sheets = (dir = SRC) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return sheets(path);
    return e.name.endsWith(".css") ? [path] : [];
  });

/* Reglas sueltas { selector, body }; las de dentro de un @media tambien. */
const rules = (path) =>
  [...readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(
    (m) => ({ selectors: m[1].trim().split(/\s*,\s*(?![^(]*\))/), body: m[2] })
  );

const listen = rules(join(SRC, "listen/listen.css"));
const bodyOf = (selector) =>
  listen.filter((r) => r.selectors.includes(selector)).map((r) => r.body).join(";");
const fontSize = (selector) => /(?<![\w-])font-size\s*:\s*([^;]+)/.exec(bodyOf(selector))?.[1].trim();

const CQ = /\d(?:cqw|cqh|cqi|cqb|cqmin|cqmax)\b/;

describe("letra de las portadas generadas", () => {
  it("ninguna regla usa unidades cq en el mismo elemento que declara contenedor", () => {
    const all = sheets().flatMap(rules);
    const containers = new Set(
      all.filter((r) => /(?<![\w-])container(-type)?\s*:/.test(r.body)).flatMap((r) => r.selectors)
    );
    const self = all
      .filter((r) => CQ.test(r.body))
      .flatMap((r) => r.selectors)
      .filter((s) => containers.has(s));
    expect(self).toEqual([]);
  });

  it("la inicial escala con la portada, sin pasar del tamano que fije el contexto", () => {
    expect(bodyOf(".cv")).toMatch(/container-type\s*:\s*inline-size/);
    expect(fontSize(".cv > span:first-child")).toBe("clamp(11px, 28cqw, min(1em, 120px))");
  });

  it("en una portada redonda crece en proporcion", () => {
    expect(fontSize(".cv--round > span:first-child")).toBe("clamp(11px, 32cqw, min(1.15em, 138px))");
  });

  it("el espaciado negativo se calcula sobre la letra, no sobre el techo de .cv", () => {
    expect(bodyOf(".cv > span:first-child")).toMatch(/letter-spacing\s*:\s*-0\.05em/);
  });

  it("en Ahora suena la inicial tambien se limita por el alto (movil apaisado)", () => {
    expect(fontSize(".np__cover .np__art--ph")).toBe("clamp(11px, min(22vw, 17dvh), 140px)");
    const css = readFileSync(join(SRC, "listen/listen.css"), "utf8");
    expect(css.indexOf(".np__cover .np__art--ph")).toBeLessThan(css.indexOf(".np__cover--s .np__art--ph"));
  });

  it("la miniatura de la Ficha en Ahora suena no usa la letra de la portada grande", () => {
    expect(fontSize(".np__cover--s .np__art--ph")).toBe("var(--fs-headline)");
  });
});
