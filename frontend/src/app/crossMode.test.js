import { describe, expect, it, vi } from "vitest";
import { backLabel, backToLabel, crossGo, crossTarget, destinationLabel } from "./crossMode.js";

describe("saltos de entidad sin perder el camino de vuelta", () => {
  const origin = { tab: "library", label: "Motomami" };

  it("el contenido local se abre en la pila actual", () => {
    const nav = { open: vi.fn(), goTo: vi.fn() };
    const view = { type: "artist", id: "r1" };
    expect(crossTarget(view, origin)).toEqual({ kind: "open", view });
    expect(crossGo(nav, view, origin)).toBe(true);
    expect(nav.open).toHaveBeenCalledWith(view);
    expect(nav.goTo).not.toHaveBeenCalled();
  });

  it("el catalogo salta a Buscar con el origen pegado a la pagina", () => {
    const nav = { open: vi.fn(), goTo: vi.fn() };
    const view = { type: "itunesartist", id: "77", name: "ROSALÍA" };
    expect(crossGo(nav, view, origin)).toBe(true);
    expect(nav.open).not.toHaveBeenCalled();
    expect(nav.goTo).toHaveBeenCalledWith("search", { ...view, origin });
  });

  it("desde Buscar el catalogo se apila sin sustituir la pila", () => {
    const nav = { tab: "search", open: vi.fn(), goTo: vi.fn() };
    const view = { type: "itunesartist", id: "77" };
    expect(crossGo(nav, view, origin)).toBe(true);
    expect(nav.open).toHaveBeenCalledWith({ ...view, origin });
    expect(nav.goTo).not.toHaveBeenCalled();
  });

  it("una vista sin tipo no navega", () => {
    const nav = { open: vi.fn(), goTo: vi.fn() };
    expect(crossGo(nav, null, origin)).toBe(false);
    expect(nav.open).not.toHaveBeenCalled();
    expect(nav.goTo).not.toHaveBeenCalled();
  });

  it("la migaja nombra el destino", () => {
    expect(backLabel("Mezcla del viernes")).toBe("Volver a Mezcla del viernes");
    expect(backLabel("")).toBe("Volver");
  });
});

describe("los botones de Volver dicen adonde van", () => {
  it("Ajustes vuelve a la pestana que estaba debajo", () => {
    expect(destinationLabel({ tab: "discover", stack: [{ type: "settings" }] })).toBe("Descubrir");
  });

  it("desde una pagina «Ver todo» se vuelve a la pestana", () => {
    expect(backToLabel({ tab: "library", stack: [{ type: "all", what: "lists" }] })).toBe("Volver a Tu biblioteca");
  });

  it("desde la unica pagina se vuelve a la pestana", () => {
    for (const [tab, label] of [["home", "Inicio"], ["library", "Tu biblioteca"], ["discover", "Descubrir"], ["search", "Buscar"]]) {
      expect(backToLabel({ tab, stack: [{ type: "album", id: "168" }] })).toBe(`Volver a ${label}`);
    }
  });

  it("con dos paginas nombra la de debajo, no la actual", () => {
    const below = { type: "artist", id: "r1", name: "ROSALÍA" };
    const album = { type: "album", id: "168", name: "MOTOMAMI" };
    expect(backToLabel({ tab: "library", stack: [below, album] })).toBe("Volver a ROSALÍA");
  });

  it("la pagina de debajo sin nombre usa su tipo o su seccion", () => {
    const top = { type: "album", id: "1" };
    expect(destinationLabel({ tab: "home", stack: [{ type: "artist", id: "r1" }, top] })).toBe("Artista");
    expect(destinationLabel({ tab: "library", stack: [{ type: "all", what: "albums" }, top] })).toBe("Álbumes");
  });

  it("Ajustes sobre una pagina vuelve a esa pagina", () => {
    const list = { type: "list", id: "l", name: "Mezcla del viernes" };
    expect(destinationLabel({ tab: "home", stack: [list, { type: "settings" }] })).toBe("Mezcla del viernes");
  });

  it("una hoja sobre Ajustes tampoco cambia el destino", () => {
    const list = { type: "list", id: "l", name: "Mezcla del viernes" };
    expect(destinationLabel({ tab: "home", stack: [list, { type: "settings" }, { type: "delsong", key: "k" }] })).toBe("Mezcla del viernes");
    expect(destinationLabel({ tab: "home", stack: [list, { type: "settings" }, { type: "rlmenu", key: "l" }] })).toBe("Mezcla del viernes");
    expect(destinationLabel({ tab: "home", stack: [list, { type: "settings" }, { type: "guide" }] })).toBe("Mezcla del viernes");
  });

  it("una hoja encima no cambia el destino de la pagina", () => {
    const list = { type: "list", id: "l", name: "Verano" };
    const album = { type: "album", id: "1" };
    expect(destinationLabel({ tab: "home", stack: [list, album, { type: "menu", key: "k" }] })).toBe("Verano");
    expect(destinationLabel({ tab: "home", stack: [album, { type: "menu", key: "k" }] })).toBe("Inicio");
    expect(destinationLabel({ tab: "home", stack: [{ type: "menu", key: "k" }] })).toBeNull();
  });

  it("en la raiz no hay destino que nombrar", () => {
    expect(destinationLabel({ tab: "home", stack: [] })).toBeNull();
    expect(backToLabel({ tab: "home", stack: [] })).toBe("Volver");
  });
});
