import { beforeEach, describe, expect, it, vi } from "vitest";
import { escapeSelection, rangeKeys, selection, selectionKey } from "./selection.js";

describe("rangeKeys", () => {
  const keys = ["a", "b", "c", "d", "e"];

  it("toma el rango en los dos sentidos", () => {
    expect(rangeKeys(keys, "b", "d")).toEqual(["b", "c", "d"]);
    expect(rangeKeys(keys, "d", "b")).toEqual(["b", "c", "d"]);
  });

  it("una sola fila cuando el extremo es el mismo", () => {
    expect(rangeKeys(keys, "c", "c")).toEqual(["c"]);
  });

  it("no inventa filas si alguna clave no esta", () => {
    expect(rangeKeys(keys, "a", "z")).toEqual([]);
    expect(rangeKeys(keys, undefined, "c")).toEqual([]);
  });
});

/* M2 y M3: una sola seleccion, con su modo y sus teclas. */
describe("modo y teclas", () => {
  const rows = ["a", "b", "c"].map((key) => ({ key }));
  const press = (key, { field, stack = [], ...more } = {}) => {
    const e = {
      key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
      target: { closest: () => field ?? null }, preventDefault: vi.fn(), ...more,
    };
    selectionKey(e, stack);
    return e.preventDefault.mock.calls.length > 0;
  };
  const keys = () => selection.get().map((e) => e.key);

  beforeEach(() => {
    selection.clear();
    selection.scope = null;
  });

  it("Escape apaga el modo aunque no haya nada elegido", () => {
    selection.start();
    expect(escapeSelection({}, [])).toBe(true);
    expect(selection.selecting()).toBe(false);
    expect(escapeSelection({}, [])).toBe(false);
  });

  it("Ctrl+A elige las canciones de la página; en un campo, en otra página o con un menú encima, no", () => {
    expect(press("a", { ctrlKey: true })).toBe(false);
    selection.scope = { rows };
    expect(press("a", { ctrlKey: true, field: {} })).toBe(false);
    expect(press("a", { ctrlKey: true, stack: [{ type: "rlmenu", key: "p" }] })).toBe(false);
    expect(keys()).toEqual([]);
    expect(press("a", { ctrlKey: true })).toBe(true);
    expect(keys()).toEqual(["a", "b", "c"]);
  });

  it("Supr quita las elegidas solo donde la página sabe quitarlas", () => {
    const remove = vi.fn();
    selection.scope = { rows };
    selection.toggle(rows[1]);
    expect(press("Delete")).toBe(false);
    selection.scope = { rows, remove };
    expect(press("Delete", { field: {} })).toBe(false);
    expect(press("Delete")).toBe(true);
    expect(remove).toHaveBeenCalledTimes(1);
    selection.clear();
    expect(press("Delete")).toBe(false);
  });

  it("lo elegido sale en el orden de la lista, no en el de los clics", () => {
    [2, 0].forEach((i) => selection.toggle(rows[i]));
    expect(selection.inOrder(rows).map((e) => e.key)).toEqual(["a", "c"]);
  });
});
