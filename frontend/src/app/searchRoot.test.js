import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/* Quien lanza una busqueda lleva a Buscar en su raiz: con su pila guardada, la
   pagina de arriba taparia los resultados. */
const SRC = fileURLToPath(new URL("../", import.meta.url));
const read = (file) => readFileSync(join(SRC, file), "utf8");
const ROOT = 'goTab("search", { root: true })';
/* Como llega a Buscar cada llamador que no nombra goTab junto al pedido. */
const THROUGH = {
  "app/TopBar.jsx": "showResults()",
  "discover/DiscoverView.jsx": "onOpenDownload?.()",
};

const callers = readdirSync(SRC, { recursive: true })
  .map((file) => file.split(sep).join("/"))
  .filter((file) => /\.jsx?$/.test(file) && !/\.test\./.test(file))
  .filter((file) => file !== "download/searchRequest.js" && /\brequestSearch\(/.test(read(file)));

describe("las busquedas abren Buscar en su raiz", () => {
  it.each(callers)("%s", (file) => {
    const after = read(file).split(/\brequestSearch\(.*\);/).slice(1);
    expect(after.length).toBeGreaterThan(0);
    for (const rest of after) {
      const next = rest.split(/\r?\n/).slice(0, 3).join("\n");
      expect(next).toContain(THROUGH[file] ?? ROOT);
    }
  });

  it("la barra de PC y Descubrir pasan por la raiz", () => {
    expect(read("app/TopBar.jsx")).toContain(`const showResults = () => nav.${ROOT};`);
    expect(read("app/App.jsx")).toContain(`onOpenDownload={() => nav.${ROOT}}`);
  });

  /* «Ir a Buscar» promete el buscador: abre el campo, no la ficha que quedo
     abierta en Buscar (decision del dueño, 2026-11-29). */
  it("«Ir a Buscar» del Inicio vacio, de la guia y «Buscar música» de la biblioteca vacia abren Buscar limpio", () => {
    expect(read("listen/HomeScreen.jsx")).toContain(`onClick={() => nav.${ROOT}}`);
    expect(read("onboarding/FirstRunCard.jsx")).toContain(`run: () => nav.${ROOT},`);
    expect(read("listen/LibraryGate.jsx")).toContain(`onClick={() => nav.${ROOT}}`);
    for (const file of ["listen/HomeScreen.jsx", "onboarding/FirstRunCard.jsx", "listen/LibraryGate.jsx"]) {
      expect(read(file)).not.toContain('goTab("search")');
    }
  });
});
