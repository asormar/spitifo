import { describe, expect, it } from "vitest";
import { SEARCH_FAIL, SHELF_FAIL, shelfErrorText, typoHead } from "./searchNotices.js";

describe("searchNotices", () => {
  it("da texto a los estados que antes callaban", () => {
    expect(shelfErrorText()).toBe(SHELF_FAIL);
    expect(SEARCH_FAIL).toBe("No se pudo buscar. No es tu conexión: inténtalo de nuevo en un momento.");
    expect(typoHead("Mesmerzer")).toBe("No encontré nada para «Mesmerzer»");
  });
});
