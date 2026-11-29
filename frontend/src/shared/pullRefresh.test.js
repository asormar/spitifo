import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PULL_THRESHOLD, pullOffset, shouldRefresh, usePullRefresh } from "./pullRefresh.js";

/* No hay DOM: el efecto del hook corre al momento sobre un contenedor falso. */
const runtime = vi.hoisted(() => ({ cleanups: [] }));

vi.mock("react", () => ({
  useRef: (current) => ({ current }),
  useEffect: (fn) => {
    const cleanup = fn();
    if (cleanup) runtime.cleanups.push(cleanup);
  },
}));
vi.mock("./haptics.js", () => ({ HAPTIC: { DETENT: 1 }, haptic: () => {} }));
vi.mock("./motion.js", () => ({ motionAfter: (fn) => fn() }));

describe("pullOffset", () => {
  it("ignores an upward or zero pull", () => {
    expect(pullOffset(-20)).toBe(0);
    expect(pullOffset(0)).toBe(0);
  });

  it("resists the pull before the threshold", () => {
    expect(pullOffset(40)).toBe(20);
    expect(pullOffset(PULL_THRESHOLD)).toBe(PULL_THRESHOLD);
  });

  it("resists harder past the threshold", () => {
    expect(pullOffset(PULL_THRESHOLD + 40)).toBe(PULL_THRESHOLD + 10);
  });
});

describe("shouldRefresh", () => {
  it("arms only past the threshold", () => {
    expect(shouldRefresh(PULL_THRESHOLD - 1)).toBe(false);
    expect(shouldRefresh(PULL_THRESHOLD)).toBe(true);
  });
});

/* Un elemento falso: `closest` entiende etiqueta, .clase, [atributo] y
   [atributo='valor'], que es todo lo que usa la lista de zonas excluidas. */
function node({ tag = "div", cls = [], attrs = {} } = {}, parent = null) {
  const matches = (sel) => {
    if (sel.startsWith(".")) return cls.includes(sel.slice(1));
    const attr = sel.match(/^\[([\w-]+)(?:='([^']*)')?\]$/);
    if (!attr) return sel === tag;
    return attr[1] in attrs && (attr[2] === undefined || attrs[attr[1]] === attr[2]);
  };
  const self = {
    closest: (list) =>
      list.split(",").some((sel) => matches(sel.trim())) ? self : (parent?.closest(list) ?? null),
  };
  return self;
}

describe("usePullRefresh", () => {
  let handlers;
  let el;
  let onRefresh;

  beforeEach(() => {
    handlers = {};
    onRefresh = vi.fn();
    el = {
      scrollHeight: 100,
      clientHeight: 100,
      dataset: {},
      style: { setProperty() {}, removeProperty() {} },
      addEventListener: (type, fn) => (handlers[type] = fn),
      removeEventListener: () => {},
    };
    vi.stubGlobal("window", { scrollY: 0 });
    vi.stubGlobal("document", {
      createElement: () => ({
        classList: { add() {}, remove() {}, toggle() {} },
        style: {},
        setAttribute() {},
        remove() {},
      }),
      body: { appendChild() {} },
    });
    usePullRefresh(onRefresh, true, { current: el });
  });

  afterEach(() => {
    runtime.cleanups.splice(0).forEach((fn) => fn());
    vi.unstubAllGlobals();
  });

  /* Un dedo que baja de sobra (o hacia donde diga `moves`) y se suelta. */
  function drag(target, moves = [[0, 100], [0, 300]]) {
    const at = (x, y) => [{ clientX: 100 + x, clientY: 100 + y }];
    const preventDefault = vi.fn();
    handlers.touchstart({ target, touches: at(0, 0) });
    for (const [x, y] of moves) handlers.touchmove({ target, touches: at(x, y), preventDefault });
    const armed = el.dataset.pull;
    handlers.touchend({ target, touches: [] });
    return { armed, preventDefault };
  }

  const inside = (zone) => node({}, node(zone, node({ cls: ["screens"] })));

  it("refreshes after a pull on plain content", () => {
    const { armed, preventDefault } = drag(inside({ cls: ["home"] }));
    expect(armed).toBe("ready");
    expect(preventDefault).toHaveBeenCalled();
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the genre map", { cls: ["gmap"], attrs: { "data-no-swipe": "" } }],
    ["a sheet or popover", { cls: ["sh"], attrs: { "data-no-swipe": "" } }],
    ["a reorder grip", { tag: "button", cls: ["qrow__grip"], attrs: { "data-no-swipe": "" } }],
    ["Ahora suena", { cls: ["np"] }],
    ["the mini player", { cls: ["mini"] }],
    ["the video", { cls: ["vhost"] }],
    ["the results menu", { cls: ["resmenu"] }],
    ["a slider", { attrs: { role: "slider" } }],
    ["a text field", { tag: "input" }],
  ])("ignores a touch that starts in %s", (_, zone) => {
    const { armed, preventDefault } = drag(inside(zone));
    expect(armed).toBeUndefined();
    expect(preventDefault).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it("leaves a mostly horizontal drag to the row or carousel under it", () => {
    const { armed, preventDefault } = drag(inside({ cls: ["shelf"] }), [[40, 10], [60, 300]]);
    expect(armed).toBeUndefined();
    expect(preventDefault).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
  });

  it("a few px of sideways jitter at the start do not cancel a straight pull", () => {
    drag(inside({ cls: ["home"] }), [[3, 1], [5, 200]]);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("keeps a pull that drifts sideways after it started downwards", () => {
    drag(inside({ cls: ["home"] }), [[0, 40], [200, 160]]);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});
