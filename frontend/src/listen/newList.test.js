import { describe, expect, it, vi } from "vitest";
import { NEW_LIST_VIEW, openNewList } from "./newList.js";

describe("una sola accion para nueva lista", () => {
  it("desde el riel o una pagina sin ctx salta a la pagina de listas", () => {
    const nav = { goTo: vi.fn() };
    openNewList(nav, null);
    expect(nav.goTo).toHaveBeenCalledWith("library", NEW_LIST_VIEW);
  });

  it("desde una pantalla con ctx reutiliza la pagina abierta", () => {
    const nav = { goTo: vi.fn() };
    const ctx = { goTo: vi.fn() };
    openNewList(nav, ctx);
    expect(ctx.goTo).toHaveBeenCalledWith(NEW_LIST_VIEW);
    expect(nav.goTo).not.toHaveBeenCalled();
  });

  it("cada pedido lleva una vista nueva, tambien tras cancelar", () => {
    const ctx = { goTo: vi.fn() };
    const nav = { goTo: vi.fn() };
    openNewList(null, ctx);
    openNewList(null, ctx);
    openNewList(nav, null);
    const views = [...ctx.goTo.mock.calls.map(([v]) => v), nav.goTo.mock.calls[0][1]];
    expect(new Set(views).size).toBe(3);
    for (const view of views) expect(view).toEqual(NEW_LIST_VIEW);
  });

  it("el destino es siempre el mismo", () => {
    expect(NEW_LIST_VIEW).toEqual({ type: "all", what: "lists", naming: true });
  });
});
