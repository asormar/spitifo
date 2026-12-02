import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  initialSnap,
  PANEL_MIN_MAP,
  PANEL_ROOM,
  PANEL_W,
  PEEK,
  rememberSnap,
  startingObstacle,
  startsCollapsed,
} from "./frame.js";

describe("startsCollapsed", () => {
  it("only collapses the side panel on a narrow, non-phone map", () => {
    expect(startsCollapsed(PANEL_MIN_MAP - 1, false)).toBe(true);
    expect(startsCollapsed(PANEL_MIN_MAP, false)).toBe(false);
    expect(startsCollapsed(1400, false)).toBe(false);
    /* El telefono usa la hoja, no la pestana. */
    expect(startsCollapsed(400, true)).toBe(false);
  });
});

describe("initialSnap", () => {
  it("opens at half on the first visit and remembers the last snap", () => {
    rememberSnap(null);
    expect(initialSnap()).toBe("half");
    rememberSnap("full");
    expect(initialSnap()).toBe("full");
    rememberSnap(null);
  });
});

describe("startingObstacle", () => {
  it("leaves room for the half sheet on the first phone visit", () => {
    rememberSnap(null);
    const { bottom } = startingObstacle({ w: 390, h: 600, narrow: true });
    expect(bottom).toBeGreaterThan(PEEK + 8);
    expect(bottom).toBeLessThan(600);
  });

  it("uses the remembered snap on later visits", () => {
    rememberSnap("peek");
    expect(startingObstacle({ w: 390, h: 600, narrow: true })).toEqual({ bottom: PEEK + 8 });
    rememberSnap(null);
  });

  it("is the panel's room on a wide map and nothing when it starts collapsed", () => {
    expect(startingObstacle({ w: 1200, h: 600, narrow: false })).toEqual({ right: PANEL_ROOM });
    expect(startingObstacle({ w: 699, h: 600, narrow: false })).toEqual({ right: 0 });
  });
});

/* R77: panel de 300 px que nace abierto desde 700 px de mapa. */
describe("medidas del panel lateral", () => {
  it("mide 300 px y quita 312 al mapa", () => {
    expect(PANEL_W).toBe(300);
    expect(PANEL_ROOM).toBe(312);
  });

  it("nace recogido con 699 px de mapa y abierto con 700", () => {
    expect(PANEL_MIN_MAP).toBe(700);
    expect(startsCollapsed(699, false)).toBe(true);
    expect(startsCollapsed(700, false)).toBe(false);
    expect(startingObstacle({ w: 699, h: 600, narrow: false })).toEqual({ right: 0 });
    expect(startingObstacle({ w: 700, h: 600, narrow: false })).toEqual({ right: 312 });
  });

  it("el CSS mide lo mismo que PANEL_W: lo escribe ForYou.jsx en --fy-w", () => {
    const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "");
    const css = strip(readFileSync(new URL("./discover.css", import.meta.url), "utf8"));
    const side = css.match(/\n\.fy--side \{([^}]*)\}/)[1];
    expect(side).toMatch(/(?:^|\s)width:\s*var\(--fy-w\);/);
    /* El marco estatico (ForYouSlot) llega antes que ForYou.jsx: lleva el
       mismo numero en el CSS. */
    expect(side).toMatch(new RegExp(`--fy-w:\\s*${PANEL_W}px;`));
    const jsx = readFileSync(new URL("./ForYou.jsx", import.meta.url), "utf8");
    expect(jsx).toMatch(/"--fy-w": `\$\{PANEL_W\}px`/);
    expect(strip(jsx)).not.toMatch(/360/);
  });
});

describe("filas del panel a 300 px", () => {
  const css = readFileSync(new URL("./foryou.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const body = (sel) => css.match(new RegExp(`\n${sel.replace(/[.]/g, "\.")} \{([^}]*)\}`))?.[1] ?? "";

  it("la fila no crece con un nombre o un chip largo", () => {
    expect(body(".fy-row")).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\);/);
  });

  it("el motivo ocupa una linea y los chips acaban en puntos suspensivos", () => {
    expect(body(".fy--side .fy-row__why")).toMatch(/-webkit-line-clamp:\s*1;/);
    expect(body(".fy-chips .fy-chip")).toMatch(/text-overflow:\s*ellipsis;/);
    expect(body(".fy-chips .fy-chip")).toMatch(/max-width:\s*100%;/);
  });
});
