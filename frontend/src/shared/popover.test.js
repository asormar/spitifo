import { describe, expect, it } from "vitest";
import { placePop } from "./Sheet.jsx";

const rect = (top, bottom, right) => ({ top, bottom, right });

describe("placePop", () => {
  it("opens below the button, aligned to its right edge", () => {
    const p = placePop({ anchor: rect(100, 140, 900), vw: 1280, vh: 800, natural: 240, width: 300 });
    expect(p).toMatchObject({ top: 146, left: 600, width: 300, up: false });
    expect(p.maxH).toBe(800 - 146 - 8);
  });

  it("flips up when it does not fit below and there is more room above", () => {
    const p = placePop({ anchor: rect(700, 740, 900), vw: 1280, vh: 800, natural: 240, width: 300 });
    expect(p.up).toBe(true);
    expect(p.top).toBe(700 - 6 - 240);
    expect(p.maxH).toBe(700 - 6 - 8);
  });

  /* M7: a media pantalla un menu largo no cabe ni debajo ni encima. */
  it("goes beside the button, whole, when it fits the window but neither side", () => {
    const at = (left, right) =>
      placePop({ anchor: { ...rect(340, 380, right), left }, vw: 1280, vh: 720, natural: 500, width: 300 });
    expect(at(860, 900)).toMatchObject({ top: 720 - 8 - 500, left: 860 - 6 - 300, maxH: 704, up: false });
    expect(at(20, 60).left).toBe(66);
  });

  it("at the pointer it only moves up what it needs", () => {
    const point = { top: 600, bottom: 600, left: 400, right: 700 };
    const p = placePop({ anchor: point, vw: 1280, vh: 720, natural: 500, width: 300, point: true });
    expect(p).toMatchObject({ top: 212, left: 400, maxH: 704 });
  });

  it("keeps the box inside the window on the left and on narrow windows", () => {
    expect(placePop({ anchor: rect(10, 50, 120), vw: 1280, vh: 800, natural: 100, width: 272 }).left).toBe(8);
    const narrow = placePop({ anchor: rect(10, 50, 290), vw: 300, vh: 800, natural: 100, width: 300 });
    expect(narrow.width).toBe(284);
    expect(narrow.left).toBe(8);
  });

  it("taller than the window, it takes all of it and scrolls", () => {
    const p = placePop({ anchor: { ...rect(40, 80, 900), left: 860 }, vw: 1280, vh: 400, natural: 900, width: 300 });
    expect(p).toMatchObject({ top: 8, maxH: 384 });
  });
});
