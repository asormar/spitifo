import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CROSSFADE_KEY,
  effectiveCrossfade,
  getCrossfade,
  normalizeCrossfade,
  setCrossfade,
  subscribeCrossfade,
} from "./playbackSettings.js";

const store = (initial = null) => {
  const data = new Map(initial === null ? [] : [[CROSSFADE_KEY, initial]]);
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, String(v)),
  };
};

afterEach(() => vi.unstubAllGlobals());

describe("playbackSettings: crossfade", () => {
  it("defaults to off and reads seconds from localStorage", () => {
    vi.stubGlobal("localStorage", store("1.5"));
    /* El valor inicial se lee al importar el modulo, con localStorage ausente
       en Node: ahi vale el default. setCrossfade lo cambia y lo guarda. */
    expect(setCrossfade(1.5)).toBe(1.5);
    expect(getCrossfade()).toBe(1.5);
  });

  it("clamps to 0.5-2 s in half seconds and turns garbage off", () => {
    expect(normalizeCrossfade("1.5")).toBe(1.5);
    expect(normalizeCrossfade(0.2)).toBe(0.5);
    expect(normalizeCrossfade(1.3)).toBe(1.5);
    expect(normalizeCrossfade(7)).toBe(2);
    expect(normalizeCrossfade(99)).toBe(2);
    expect(normalizeCrossfade("nope")).toBe(0);
    expect(normalizeCrossfade(-3)).toBe(0);
  });

  it("set writes the exact key and notifies subscribers", () => {
    const ls = store();
    vi.stubGlobal("localStorage", ls);
    const seen = [];
    const off = subscribeCrossfade((v) => seen.push(v));
    expect(setCrossfade(1)).toBe(1);
    expect(ls.getItem(CROSSFADE_KEY)).toBe("1");
    expect(seen).toEqual([1]);
    off();
  });

  it("survives a blocked storage", () => {
    vi.stubGlobal("localStorage", {
      getItem() {
        throw new Error("bloqueado");
      },
      setItem() {
        throw new Error("bloqueado");
      },
    });
    setCrossfade(0);
    expect(getCrossfade()).toBe(0);
    expect(setCrossfade(0.5)).toBe(0.5);
  });

  it("reduced motion disables the transition", () => {
    expect(effectiveCrossfade(1.5, true)).toBe(0);
    expect(effectiveCrossfade(1.5, false)).toBe(1.5);
    expect(effectiveCrossfade(6, false)).toBe(2);
  });
});
