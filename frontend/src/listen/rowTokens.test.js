import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ROW_H_PC, ROW_H_PHONE } from "./VirtualList.jsx";

/* R70: la misma fila de cancion en toda la app. tokens.css define el alto
   (--row-h, 72 en el movil y 56 desde 960 px) y la caratula (--row-cover, 48);
   cada fila los lee en vez de poner su numero. La lista virtual coloca las
   filas sin medirlas: su alto en JS tiene que ser el del token. */

const read = (path) =>
  readFileSync(new URL(path, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

const tokens = read("../shared/tokens.css");

const value = (body, prop) => body.match(new RegExp(`(?:^|[\\s;{])${prop}\\s*:\\s*([^;]+);`))?.[1].trim();

/* Las reglas cuyo ultimo selector es justo `selector` (a principio de linea,
   solo o al final de una lista). `rule(...)` devuelve un objeto que, con
   decl(), da el valor de la PRIMERA de ellas que declara la propiedad. */
function rule(css, selector) {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const bodies = [...css.matchAll(new RegExp(`(?:^|\\n)[ \\t]*${esc} \\{([^}]*)\\}`, "g"))].map((m) => m[1]);
  if (!bodies.length) throw new Error(`sin regla ${selector}`);
  return bodies;
}
const decl = (bodies, prop) => bodies.map((b) => value(b, prop)).find((v) => v !== undefined);

describe("tokens de fila", () => {
  it("--row-h vale ROW_H_PHONE en el movil y ROW_H_PC desde 960 px", () => {
    expect(decl(rule(tokens, ":root"), "--row-h")).toBe(`${ROW_H_PHONE}px`);
    expect(decl(rule(tokens, ":root"), "--row-h-pc")).toBe(`${ROW_H_PC}px`);
    /* El cambio de PC vive en la hoja global (listen.css), no en tokens.css:
       ahi un @media se copiaria a todas las hojas. */
    expect(tokens).not.toMatch(/@media/);
    const listen = read("./listen.css");
    const pc = listen.slice(listen.indexOf("@media (--pc)"));
    expect(decl(rule(pc, ":root"), "--row-h")).toBe("var(--row-h-pc)");
  });

  it("--row-cover es 48 y --row-h-phone sigue en 64", () => {
    const root = rule(tokens, ":root");
    expect(decl(root, "--row-cover")).toBe("48px");
    expect(decl(root, "--row-h-phone")).toBe("64px");
    expect(decl(root, "--press-row")).toBe("0.98");
  });
});

describe("cada fila lee los tokens", () => {
  const listen = read("./listen.css");
  const tools = read("./libraryTools.css");
  const rows = read("../download/rows.css");
  const fy = read("../discover/foryou.css");

  it("biblioteca: .srow, .vrow, .lskel y .lrow", () => {
    expect(decl(rule(listen, ".srow"), "height")).toBe("var(--row-h)");
    expect(decl(rule(listen, ".vrow"), "height")).toBe("var(--row-h)");
    expect(decl(rule(listen, ".lskel"), "height")).toBe("var(--row-h)");
    expect(decl(rule(listen, ".art"), "width")).toBe("var(--row-cover)");
    expect(decl(rule(listen, ".art"), "height")).toBe("var(--row-cover)");
    /* Ninguna pantalla de la biblioteca fija otro alto: solo :root en PC. */
    expect(listen.match(/--row-h\s*:/g)).toHaveLength(1);
    expect(decl(rule(tools, ".lrow"), "min-height")).toBe("var(--row-h)");
    expect(tools).toMatch(/\.lrow__cv\s*\{[^}]*width:\s*var\(--row-cover\)/);
  });

  it("biblioteca en PC: la tabla (.srow--t) usa la misma caratula", () => {
    const home = read("./home.css");
    expect(decl(rule(home, ".srow--t .art"), "width")).toBe("var(--row-cover)");
    expect(decl(rule(home, ".srow--t .art"), "height")).toBe("var(--row-cover)");
  });

  it("Buscar: .res, su caratula y su esqueleto, en el movil y en PC", () => {
    expect(decl(rule(rows, ".res"), "min-height")).toBe("var(--row-h)");
    expect(decl(rule(rows, ".res"), "contain-intrinsic-size")).toBe("auto var(--row-h)");
    expect(decl(rule(rows, ".thumb"), "width")).toBe("var(--row-cover)");
    expect(decl(rule(rows, ".thumb"), "height")).toBe("var(--row-cover)");
    expect(decl(rule(rows, ".skel__a"), "width")).toBe("var(--row-cover)");
    const pc = rows.slice(rows.indexOf("@media (--pc)"));
    expect(decl(rule(pc, ".res"), "min-height")).toBe("var(--row-h)");
    expect(decl(rule(pc, ".thumb"), "width")).toBe("var(--row-cover)");
    /* Las filas presionan igual que las de la biblioteca. */
    expect(rows).not.toMatch(/scale\(0?\.985\)/);
    expect(rows).toMatch(/\.res__main:active[^{]*\{[^}]*scale\(var\(--press-row\)\)/);
  });

  it("Buscar: la miniatura de video es 16:9 a la altura de la caratula", () => {
    expect(decl(rule(rows, ".thumb--wide"), "width")).toBe("calc(var(--row-cover) * 16 / 9)");
  });

  it("«Para ti»: fila, avatar y presion", () => {
    expect(decl(rule(fy, ".fy-row__in"), "min-height")).toBe("var(--row-h)");
    expect(decl(rule(fy, ".fy-av"), "width")).toBe("var(--row-cover)");
    expect(fy).not.toMatch(/\.fy--side \.fy-av\s*\{/);
    expect(fy).toMatch(/\.fy-row__main:active[^{]*\{[^}]*scale\(var\(--press-row\)\)/);
  });
});
