import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import { observeNavHeight } from "./Nav.jsx";

/* El alto de la barra inferior lo manda el texto del sistema: shell.css da un
   minimo y las etiquetas envuelven. Lo que cuelga de --nav-h (mini, avisos,
   aire al final) tiene que seguir al alto real, que publica este observador. */

const fakeTarget = () => {
  const props = new Map();
  return {
    props,
    style: {
      setProperty: vi.fn((k, v) => props.set(k, v)),
      removeProperty: vi.fn((k) => props.delete(k)),
      getPropertyValue: (k) => props.get(k) ?? "",
    },
  };
};

const fakeRO = () => {
  const state = { callback: null, observed: null, disconnect: vi.fn() };
  state.RO = class {
    constructor(callback) { state.callback = callback; }
    observe(el) { state.observed = el; }
    disconnect() { state.disconnect(); }
  };
  return state;
};

describe("observeNavHeight", () => {
  it("publica el alto medido (redondeado hacia arriba) y lo sigue al redimensionar", () => {
    let height = 61.2;
    const el = { getBoundingClientRect: () => ({ height }) };
    const target = fakeTarget();
    const state = fakeRO();
    const stop = observeNavHeight(el, target, state.RO);
    expect(state.observed).toBe(el);
    expect(target.props.get("--nav-h")).toBe("62px");

    height = 86;
    state.callback();
    expect(target.props.get("--nav-h")).toBe("86px");
    stop();
  });

  it("no reescribe la propiedad si el alto no cambia", () => {
    const el = { getBoundingClientRect: () => ({ height: 64 }) };
    const target = fakeTarget();
    const state = fakeRO();
    const stop = observeNavHeight(el, target, state.RO);
    state.callback();
    state.callback();
    expect(target.style.setProperty).toHaveBeenCalledTimes(1);
    stop();
  });

  it("al dejar de observar desconecta y retira --nav-h (vuelve el calc de la hoja)", () => {
    const el = { getBoundingClientRect: () => ({ height: 64 }) };
    const target = fakeTarget();
    const state = fakeRO();
    const stop = observeNavHeight(el, target, state.RO);
    stop();
    expect(state.disconnect).toHaveBeenCalledTimes(1);
    expect(target.style.removeProperty).toHaveBeenCalledWith("--nav-h");
    expect(target.props.has("--nav-h")).toBe(false);
  });

  it("con la barra oculta (alto 0) no publica nada", () => {
    let height = 0;
    const el = { getBoundingClientRect: () => ({ height }) };
    const target = fakeTarget();
    const state = fakeRO();
    const stop = observeNavHeight(el, target, state.RO);
    expect(target.style.setProperty).not.toHaveBeenCalled();
    height = 70;
    state.callback();
    expect(target.props.get("--nav-h")).toBe("70px");
    height = 0;
    state.callback();
    expect(target.props.has("--nav-h")).toBe(false);
    stop();
  });
});

describe("shell.css: las barras crecen con el texto", () => {
  const css = fs.readFileSync(new URL("./shell.css", import.meta.url), "utf8");
  const block = (selector) => {
    const start = typeof selector === "string" ? css.indexOf(selector) : css.search(selector);
    const end = css.indexOf("}", start);
    expect(start, `${selector} no encontrado`).toBeGreaterThan(-1);
    return css.slice(start, end);
  };

  it("tabbar y dots usan min-height con su token, sin alto fijo", () => {
    // Hay otras .tabbar/.dots (view transitions): la de la barra es la que
    // abre con su plantilla/disposicion.
    const tabbar = block(/\.tabbar \{\s*grid-template-columns/);
    const dots = block(/\.dots \{\s*\/\* Arriba/);
    expect(tabbar).toContain("min-height: calc(var(--app-nav-h)");
    expect(tabbar).not.toContain("\n  height:");
    expect(dots).toContain("min-height: calc(var(--app-nav-h-swipe)");
    expect(dots).not.toContain("\n  height:");
  });

  it("las etiquetas envuelven en vez de recortarse con ellipsis", () => {
    for (const sel of [".tabbar__btn span", ".dots__name"]) {
      const b = block(sel + " {");
      expect(b, sel).toContain("text-wrap: balance");
      expect(b, sel).not.toContain("nowrap");
      expect(b, sel).not.toContain("ellipsis");
    }
  });
});
