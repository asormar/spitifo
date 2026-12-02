import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { COMPACT_FIELDS, cachedLibrary, compactLibraryRows } from "./libraryCompact.js";

/* Sin lista (`lib === null`) se pinta el esqueleto; una lista vacia pinta la
   biblioteca vacia. Antes de que responda el servidor no puede salir la
   segunda. */
describe("el espejo de la biblioteca", () => {
  it("con canciones se pinta", () => {
    const rows = compactLibraryRows([{ key: "A/a.mp3", bytes: 8 }]);
    expect(cachedLibrary({ fields: COMPACT_FIELDS, rows })).toMatchObject([{ key: "A/a.mp3" }]);
  });

  it.each([
    ["vacio", { fields: COMPACT_FIELDS, rows: [] }],
    ["ausente", null],
    ["con otra forma", [{ key: "A/a.mp3" }]],
  ])("%s no cuenta", (_, raw) => {
    expect(cachedLibrary(raw)).toBeNull();
  });
});

/* App no se monta sin DOM: se mira su codigo, como en searchRoot.test.js. */
describe("al cambiar de almacenamiento", () => {
  const read = (file) => readFileSync(join(fileURLToPath(new URL("../", import.meta.url)), file), "utf8");
  const app = read("app/App.jsx");
  const body = app.match(/const onStorageChanged = useCallback\(([\s\S]*?)\n  \}, \[/)?.[1] ?? "";

  it("App lee el espejo con cachedLibrary", () => {
    expect(app).toMatch(/cachedLibrary\(JSON\.parse\(localStorage\.getItem\(LIB_CACHE\)\)\)/);
  });

  it("suelta la lista anterior y su error antes de pedir la nueva", () => {
    const load = body.indexOf("loadLib()");
    expect(load).toBeGreaterThan(-1);
    for (const step of ["libRef.current = null", "setLib(null)", "setLibErr(false)", "setLibErrCode(null)"]) {
      expect(body.slice(0, load)).toContain(step);
    }
  });

  it("solo al cambiar de storage corta las cargas anteriores y su aviso", () => {
    const branch = body.match(/if \(!opts\?\.sameStorage\) \{([\s\S]*?)\n    \}/)?.[1] ?? "";
    expect(branch).toContain("loader.reset()");
    expect(branch).toContain("setLibPending(false)");
    expect(branch).toContain("setLibStalled(false)");
    expect(body.split("loader.")).toHaveLength(2);
  });

  /* `loader.reset()` solo corta las respuestas en vuelo: la lista que ya
     respondio y espera en `pendingCache` para escribirse al ocio (o en
     `pagehide`) es de la anterior. Si se escribe, el proximo arranque pinta una
     biblioteca que no es la que se sirve hasta que llegue la real (X56). */
  it("tira el espejo pendiente de la anterior, y solo si cambia de storage", () => {
    const branch = body.match(/if \(!opts\?\.sameStorage\) \{([\s\S]*?)\n    \}/)?.[1] ?? "";
    expect(branch).toContain("pendingCache.current = null");
    expect(body.indexOf("pendingCache.current = null")).toBeLessThan(body.indexOf("loadLib()"));
    /* Solo `pendingCache` guarda la lista de la que escribe flushLibCache. */
    expect(app.match(/pendingCache\.current = (?!null)/g)).toHaveLength(1);
  });

  it("guardar portadas recarga sin soltar la lista", () => {
    expect(body).toContain("sameStorage");
    expect(read("settings/SettingsView.jsx")).toContain("onChanged?.({ sameStorage: true })");
  });

  it("desconectar Drive con el disco local activo no suelta la lista", () => {
    const src = read("settings/StorageSettings.jsx");
    const disconnect = src.slice(src.indexOf("const disconnect"), src.indexOf("const connectErr"));
    expect(disconnect).toContain('const sameStorage = activeProvider !== "google"');
    expect(disconnect).toContain("onChanged({ sameStorage })");
  });
});
