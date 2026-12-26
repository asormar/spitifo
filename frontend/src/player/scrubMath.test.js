import { describe, expect, it } from "vitest";
import { pctFromPointer } from "./scrubMath.js";

describe("pctFromPointer", () => {
  it("reads the fraction of the rail under the pointer", () => {
    expect(pctFromPointer(50, 0, 200)).toBe(0.25);
    expect(pctFromPointer(0, 0, 200)).toBe(0);
    expect(pctFromPointer(200, 0, 200)).toBe(1);
  });

  it("accounts for the rail's own offset", () => {
    expect(pctFromPointer(150, 100, 200)).toBe(0.25);
  });

  it("clamps outside the rail", () => {
    expect(pctFromPointer(-50, 0, 200)).toBe(0);
    expect(pctFromPointer(250, 0, 200)).toBe(1);
  });

  it("never divides by zero on an unmeasured rail", () => {
    expect(pctFromPointer(50, 0, 0)).toBe(0);
  });
});
