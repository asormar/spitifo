import { afterEach, describe, expect, it, vi } from "vitest";
import { nudge } from "./nudge.js";

describe("meneo compartido", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("replica la clase: quita, fuerza reflow y vuelve a poner", () => {
    const events = [];
    const el = {
      classList: {
        add: (c) => events.push(`add:${c}`),
        remove: (c) => events.push(`remove:${c}`),
      },
      get offsetWidth() {
        events.push("reflow");
        return 10;
      },
    };
    nudge(el);
    expect(events).toEqual(["remove:nudge", "reflow", "add:nudge"]);
    nudge(el);
    expect(events).toEqual([
      "remove:nudge",
      "reflow",
      "add:nudge",
      "remove:nudge",
      "reflow",
      "add:nudge",
    ]);
  });

  it("con movimiento reducido no toca el elemento", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const events = [];
    const el = {
      classList: {
        add: (c) => events.push(`add:${c}`),
        remove: (c) => events.push(`remove:${c}`),
      },
      get offsetWidth() {
        events.push("reflow");
        return 10;
      },
    };
    nudge(el);
    expect(events).toEqual([]);
  });
});
