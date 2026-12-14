import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeAdding, nextListName, openNewList, wantsAdding } from "./newList.js";
import { playlists } from "./playlists.js";

describe("«Mi lista n.º N»", () => {
  it("la primera es la 1", () => {
    expect(nextListName([])).toBe("Mi lista n.º 1");
    expect(nextListName(["Verano", "Gym"])).toBe("Mi lista n.º 1");
  });

  it("sigue a la última cuando no hay huecos", () => {
    expect(nextListName(["Mi lista n.º 1", "Mi lista n.º 2"])).toBe("Mi lista n.º 3");
  });

  it("usa el primer hueco libre, no el siguiente al mayor", () => {
    expect(nextListName(["Mi lista n.º 1", "Mi lista n.º 3"])).toBe("Mi lista n.º 2");
    expect(nextListName(["Mi lista n.º 2", "Mi lista n.º 3"])).toBe("Mi lista n.º 1");
  });

  it("solo cuentan los nombres que son exactamente ese", () => {
    const names = ["Mi lista n.º 1 (copia)", "Mi lista", "Mi lista n.º", "Otra mi lista n.º 1", null];
    expect(nextListName(names)).toBe("Mi lista n.º 1");
  });

  it("no distingue mayúsculas ni espacios de los extremos", () => {
    expect(nextListName(["  mi lista n.º 1 ", "MI LISTA N.º 2"])).toBe("Mi lista n.º 3");
  });
});

describe("«adding» dura hasta cerrar el buscador", () => {
  it("se sigue pidiendo aunque la pagina se monte otra vez con la misma vista", () => {
    const view = { type: "list", id: "a", adding: true };
    expect(wantsAdding(view)).toBe(true);
    expect(wantsAdding(view)).toBe(true);
  });

  it("tras cerrarlo no vuelve, pero una vista nueva sí lo pide", () => {
    const view = { type: "list", id: "a", adding: true };
    closeAdding(view);
    expect(wantsAdding(view)).toBe(false);
    expect(wantsAdding({ ...view })).toBe(true);
    expect(wantsAdding({ type: "list", id: "a" })).toBe(false);
  });
});

describe("una sola accion para nueva lista", () => {
  let puts;
  const stub = (lists, ok = true) => {
    puts = [];
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      if (!ok) return { ok: false, status: 500, json: async () => ({}) };
      if (!init) return { ok: true, status: 200, json: async () => ({ playlists: structuredClone(lists) }) };
      puts.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => JSON.parse(init.body) };
    }));
    return playlists.load(true);
  };
  const named = (name, id = name) => ({ id, name, keys: [] });

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("con ctx crea la lista al momento y la abre en la pila con el buscador pedido", async () => {
    await stub([named("Mi lista n.º 1"), named("Mi lista n.º 3"), named("Verano")]);
    const ctx = { open: vi.fn(), show: vi.fn() };
    const nav = { goTo: vi.fn() };
    const id = await openNewList(nav, ctx);
    const made = playlists.getState().list.find((p) => p.id === id);
    expect(made).toMatchObject({ name: "Mi lista n.º 2", keys: [] });
    expect(ctx.open).toHaveBeenCalledWith({ type: "list", id, adding: true });
    expect(nav.goTo).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(puts.map((p) => p.name)).toEqual(["Mi lista n.º 2"]);
  });

  it("desde el riel, sin ctx, salta a la biblioteca con la lista nueva", async () => {
    await stub([]);
    const nav = { tab: "search", goTo: vi.fn() };
    const id = await openNewList(nav, null);
    /* `back`: adonde se vuelve si el servidor no la crea. */
    expect(nav.goTo).toHaveBeenCalledWith("library", { type: "list", id, adding: true, back: "search" });
    expect(playlists.getState().list.find((p) => p.id === id).name).toBe("Mi lista n.º 1");
  });

  it("cada pedido lleva una vista nueva y el nombre siguiente", async () => {
    await stub([]);
    const ctx = { open: vi.fn() };
    await openNewList(null, ctx);
    await openNewList(null, ctx);
    const [a, b] = ctx.open.mock.calls.map(([v]) => v);
    expect(a).not.toBe(b);
    const names = playlists.getState().list.map((p) => p.name);
    expect(names).toEqual(expect.arrayContaining(["Mi lista n.º 1", "Mi lista n.º 2"]));
  });

  it("sin poder cargar las listas no crea nada, avisa y no abre", async () => {
    await stub([], false);
    const ctx = { open: vi.fn(), show: vi.fn() };
    expect(await openNewList(null, ctx)).toBeNull();
    expect(ctx.open).not.toHaveBeenCalled();
    expect(ctx.show).toHaveBeenCalledWith(expect.stringContaining("No se pudieron cargar las listas"));
  });
});
