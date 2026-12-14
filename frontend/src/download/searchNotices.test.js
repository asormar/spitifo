import { describe, expect, it } from "vitest";
import { DOWN, OFFLINE, SEARCH_FAIL, SHELF_FAIL, YT_OFF, YT_OFF_SHEET, shelfErrorText, typoHead } from "./searchNotices.js";

describe("searchNotices", () => {
  it("guarda los textos de red y de YouTube en un solo sitio", () => {
    expect(OFFLINE).toBe("Sin conexión. Puedes escuchar lo descargado.");
    expect(DOWN).toBe("spitifo no responde. Vuelve a intentarlo.");
    expect(YT_OFF).toBe("YouTube no está disponible aquí.");
    expect(YT_OFF_SHEET).toBe("Para descargar hace falta YouTube, y no está disponible aquí.");
  });

  it("da texto a los estados que antes callaban", () => {
    expect(shelfErrorText()).toBe(SHELF_FAIL);
    expect(SEARCH_FAIL).toBe("No se pudo buscar. No es tu conexión: inténtalo de nuevo en un momento.");
    expect(typoHead("Mesmerzer")).toBe("No encontré nada para «Mesmerzer»");
  });
});
