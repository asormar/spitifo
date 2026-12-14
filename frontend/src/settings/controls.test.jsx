import { describe, expect, it, vi } from "vitest";
import { radioKeys } from "./controls.jsx";

/* Un grupo con tres opciones y el foco en la segunda. */
const setup = (key, more = {}) => {
  const radios = ["a", "b", "c"].map((id) => ({ id, focus: vi.fn(), click: vi.fn() }));
  const e = {
    key,
    target: radios[1],
    currentTarget: { querySelectorAll: () => radios },
    preventDefault: vi.fn(),
    ...more,
  };
  return { radios, e, moved: () => radios.find((r) => r.focus.mock.calls.length)?.id };
};

describe("radioKeys", () => {
  it.each([
    ["ArrowRight", "c"], ["ArrowDown", "c"], ["ArrowLeft", "a"], ["ArrowUp", "a"], ["Home", "a"], ["End", "c"],
  ])("%s mueve y elige %s", (key, to) => {
    const { radios, e, moved } = setup(key);
    radioKeys(e);
    expect(moved()).toBe(to);
    expect(radios.find((r) => r.id === to).click).toHaveBeenCalledTimes(1);
    expect(e.preventDefault).toHaveBeenCalled();
  });

  it("da la vuelta en los extremos", () => {
    const { radios, e, moved } = setup("ArrowRight");
    radioKeys({ ...e, target: radios[2] });
    expect(moved()).toBe("a");
  });

  it("sin `pick` solo mueve (Almacenamiento: elegir abre Google)", () => {
    const { radios, e, moved } = setup("ArrowRight");
    radioKeys(e, false);
    expect(moved()).toBe("c");
    expect(radios[2].click).not.toHaveBeenCalled();
  });

  it("otra tecla o un atajo con Ctrl pasan de largo", () => {
    for (const [key, more] of [["Enter"], ["ArrowRight", { ctrlKey: true }]]) {
      const { e, moved } = setup(key, more);
      radioKeys(e);
      expect(moved()).toBeUndefined();
      expect(e.preventDefault).not.toHaveBeenCalled();
    }
  });
});
