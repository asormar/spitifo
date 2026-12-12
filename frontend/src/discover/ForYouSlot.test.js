import { describe, expect, it } from "vitest";
import { panelHead } from "./ForYouSlot.jsx";

/* T92.6: el título de la hoja es siempre «Para ti» (con el conteo si lo hay);
   el progreso de «Conociendo tus artistas…» va en la tarjeta, no aquí. */
const rec = (artists, running = false) => ({
  artists: artists.map((name) => ({ name })),
  hidden: [],
  status: { running },
});

describe("título del panel «Para ti»", () => {
  it("sin artistas y buscando: solo «Para ti», sin puntos suspensivos", () => {
    expect(panelHead(rec([], true))).toBe("Para ti");
  });

  it("sin artistas y parado: «Para ti»", () => {
    expect(panelHead(rec([]))).toBe("Para ti");
  });

  it("con artistas: «Para ti» y el conteo en singular y plural", () => {
    expect(panelHead(rec(["ROSALÍA"], true))).toBe("Para ti · 1 artista");
    expect(panelHead(rec(["ROSALÍA", "Bad Bunny"]))).toBe("Para ti · 2 artistas");
  });

  it("los ocultados no cuentan", () => {
    const r = rec(["ROSALÍA", "Bad Bunny"]);
    r.hidden = ["ROSALÍA"];
    expect(panelHead(r)).toBe("Para ti · 1 artista");
  });
});
