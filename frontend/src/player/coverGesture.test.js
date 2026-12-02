import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../listen/ListenProvider.jsx", () => ({
  useListen: () => ({ model: { savedById: new Map(), byKey: new Map() }, ctx: {} }),
}));
vi.mock("../listen/SaveHeart.jsx", () => ({ default: () => null }));
vi.mock("../listen/QueueList.jsx", () => ({ default: () => null }));
vi.mock("./NowCards.jsx", () => ({ default: () => null, FichaCard: () => null }));
vi.mock("../lyrics/LyricsView.jsx", () => ({ default: () => null, LyricsCard: () => null }));
vi.mock("./controls.jsx", () => ({ Controls: () => null }));
vi.mock("./Scrub.jsx", () => ({ default: () => null }));

/* <audio> falso: lo que el motor usa. */
class FakeAudio extends EventTarget {
  constructor() {
    super();
    Object.assign(this, { paused: true, currentTime: 0, duration: NaN, volume: 1, muted: false, src: "" });
  }
  play() {
    this.paused = false;
    this.dispatchEvent(new Event("play"));
    this.dispatchEvent(new Event("playing"));
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
  }
}

/* Sin jsdom: lo minimo que Preact toca para montar de verdad la vista. */
class Node {
  constructor(nodeType, localName = "", data = "") {
    Object.assign(this, { nodeType, localName, data, childNodes: [], parentNode: null, attributes: [], attrs: {}, on: {} });
    this.style = { setProperty() {} };
    this.clientWidth = 300;
    this.clientHeight = 600;
  }
  get firstChild() { return this.childNodes[0] || null; }
  get nextSibling() {
    const list = this.parentNode?.childNodes;
    return list?.[list.indexOf(this) + 1] || null;
  }
  insertBefore(node, ref) {
    node.parentNode?.removeChild(node);
    const at = ref ? this.childNodes.indexOf(ref) : this.childNodes.length;
    this.childNodes.splice(at, 0, node);
    node.parentNode = this;
    return node;
  }
  appendChild(node) { return this.insertBefore(node, null); }
  removeChild(node) {
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
    return node;
  }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  removeAttribute(name) { delete this.attrs[name]; }
  addEventListener(type, fn) { this.on[type] = fn; }
  removeEventListener(type) { delete this.on[type]; }
  setPointerCapture() {}
  querySelector() { return null; }
  focus() {}
  find(test) {
    const own = test(this) ? [this] : [];
    return own.concat(...this.childNodes.map((n) => n.find(test)));
  }
}

const track = (key) => ({
  key,
  src: `/audio/${key}`,
  title: `Title ${key}`,
  meta: `${key} artist`,
  duration: 180,
  artwork: `/art/${key}.jpg`,
  kind: "library",
  label: key,
});
const [A, B, C] = ["a", "b", "c"].map(track);

let createElement;
let render;
let act;
let engine;
let panel;
let NowPlaying;
let root;
let reduced;

const cls = (n) => String(n.attrs.class ?? n.className ?? "").split(" ");
const byClass = (name, from = root) => from.find((n) => cls(n).includes(name));
const strip = () => byClass("np__cover-track")[0];
/* La portada que asoma por un lado: su imagen, o null si es la ficha. */
const peek = (side) => byClass(`np__cover-item--${side}`)[0].find((n) => n.localName === "img")[0] ?? null;
const src = (img) => img?.attrs.src ?? img?.src ?? null;

const fire = (node, name, props) => {
  const type = Object.keys(node.on).find((t) => t.toLowerCase() === name);
  const e = { type, target: node, currentTarget: node, preventDefault() {}, stopPropagation() {}, ...props };
  return act(() => {
    node.on[type].call(node, e);
  });
};

/* Un dedo que arrastra la portada `dx` px en 200 ms y suelta. */
let clock = 0;
const swipe = async (dx) => {
  const at = { pointerId: 1, pointerType: "touch", isPrimary: true, clientY: 100 };
  const el = strip();
  clock += 1000;
  await fire(el, "pointerdown", { ...at, clientX: 150, timeStamp: clock });
  await fire(el, "pointermove", { ...at, clientX: 150 + dx, timeStamp: clock + 100 });
  await fire(el, "pointerup", { ...at, clientX: 150 + dx, timeStamp: clock + 200 });
};
const back = () => swipe(200);
const forward = () => swipe(-200);
const settle = () => act(() => vi.advanceTimersByTimeAsync(400));

const start = async (queue, index, { at = 0, repeat = "off", shuffle = false, endless = false } = {}) => {
  engine.setRepeat(repeat);
  engine.play(queue[index], { queue, index, endless });
  if (shuffle) engine.setShuffle(true);
  if (at) engine.seek(at);
  await act(() => render(createElement(NowPlaying, { mode: "full", onClose: () => {} }), root));
};

const now = () => engine.getState();

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  reduced = false;
  vi.stubGlobal("Audio", FakeAudio);
  vi.stubGlobal("matchMedia", () => ({ matches: reduced, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("window", { matchMedia: globalThis.matchMedia, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal("document", {
    createElementNS: (_, name) => new Node(1, name),
    createElement: (name) => new Node(1, name),
    createTextNode: (data) => new Node(3, "", data),
    documentElement: { getAttribute: () => null, setAttribute() {}, dataset: {} },
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal("fetch", () => Promise.resolve({ ok: false, json: () => Promise.resolve({}) }));
  ({ createElement, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  ({ engine } = await import("./engine.js"));
  ({ panel } = await import("./panel.js"));
  NowPlaying = (await import("./NowPlaying.jsx")).default;
  panel.show(0);
  root = new Node(1, "div");
});

afterEach(async () => {
  await act(() => render(null, root));
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("deslizar la portada hacia atras", () => {
  it("a los 10 s va a la anterior, que es la que se vio entrar", async () => {
    await start([A, B, C], 1, { at: 10 });
    expect(src(peek("prev"))).toBe(A.artwork);
    await back();
    await settle();
    expect(now().track.key).toBe("a");
    expect(strip().style.transform).toBe("translateX(0px)");
  });

  it("antes de los 3 s hace lo mismo", async () => {
    await start([A, B, C], 1, { at: 1 });
    await back();
    await settle();
    expect(now().track.key).toBe("a");
  });

  it("con repetir una tambien va a la anterior", async () => {
    await start([A, B, C], 2, { at: 10, repeat: "one" });
    await back();
    await settle();
    expect(now().track.key).toBe("b");
  });

  it("en aleatorio va a la que asoma, en el orden barajado", async () => {
    await start([A, B, C], 0, { shuffle: true });
    await act(() => {
      engine.next();
      engine.seek(10);
    });
    const shown = src(peek("prev"));
    await back();
    await settle();
    expect(now().index).toBe(0);
    expect(now().track.artwork).toBe(shown);
  });

  it.each(["off", "all", "one"])("al principio de la cola (repeat %s) vuelve al centro y no reinicia", async (repeat) => {
    await start([A, B, C], 0, { at: 10, repeat });
    expect(peek("prev")).toBeNull();
    await back();
    await settle();
    expect(now()).toMatchObject({ index: 0, time: 10 });
    expect(strip().style.transform).toBe("translateX(0px)");
  });

  it("con movimiento reducido cambia en el acto", async () => {
    reduced = true;
    await start([A, B, C], 1, { at: 10 });
    await back();
    expect(now().track.key).toBe("a");
    expect(strip().style.transform).toBe("translateX(0px)");
    expect(strip().style.transition).toBe("none");
  });
});

describe("deslizar la portada hacia delante", () => {
  it("con repetir una avanza", async () => {
    await start([A, B, C], 0, { repeat: "one" });
    await forward();
    await settle();
    expect(now().track.key).toBe("b");
  });

  it("al final sin repetir vuelve al centro", async () => {
    await start([A, B], 1);
    expect(peek("next")).toBeNull();
    await forward();
    await settle();
    expect(now().track.key).toBe("b");
    expect(strip().style.transform).toBe("translateX(0px)");
  });

  it("al final de una cola sin fin da la vuelta, como el motor", async () => {
    await start([A, B], 1, { endless: true });
    expect(src(peek("next"))).toBe(A.artwork);
    await forward();
    await settle();
    expect(now().track.key).toBe("a");
  });

  it("al dar la vuelta en aleatorio no ensena una portada que puede no sonar", async () => {
    await start([A, B, C], 0, { shuffle: true, repeat: "all" });
    await act(() => {
      engine.next();
      engine.next();
    });
    expect(peek("next")).toBeNull();
    expect(byClass("np__art--ph", byClass("np__cover-item--next")[0])).toHaveLength(1);
    const last = now().track.key;
    await forward();
    await settle();
    expect(now().index).toBe(0);
    expect(now().track.key).not.toBe(last);
  });

  it("con una sola pista en repetir todo el carrusel vuelve al centro", async () => {
    await start([A], 0, { at: 10, repeat: "all" });
    await forward();
    await settle();
    expect(now()).toMatchObject({ index: 0, time: 0 });
    expect(strip().style.transform).toBe("translateX(0px)");
  });

  it("si la cancion acaba sola durante la animacion, no salta dos", async () => {
    await start([A, B, C], 0);
    await forward();
    await act(() => {
      engine.next("end");
    });
    await settle();
    expect(now().track.key).toBe("b");
  });

  it("un segundo gesto antes de que acabe el primero no se lo come", async () => {
    await start([A, B, C], 0);
    await forward();
    await forward();
    await settle();
    expect(now().track.key).toBe("c");
  });

  it("cambiar la cola durante el gesto atras sigue sonando la que se vio", async () => {
    await start([A, B, C], 2);
    await back();
    await act(() => {
      engine.removeAt(0);
    });
    await settle();
    expect(now().track.key).toBe("b");
  });
});

describe("transicion con la portada actual", () => {
  it("solo la portada actual lleva la clase propia", async () => {
    await start([A, B, C], 1);
    const marked = byClass("np__art--now");
    expect(marked).toHaveLength(1);
    expect(src(marked[0])).toBe(B.artwork);
  });

  it("vt-np-art nombra solo esa clase", () => {
    const css = readFileSync(new URL("./nowplaying.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const rule = css.match(/([^{}]+)\{\s*view-transition-name:\s*vt-np-art;/)[1];
    expect(rule).toContain("img.np__art--now");
    expect(rule).not.toMatch(/\.np__art(?![\w-])/);
  });

  it("sin View Transitions, el FLIP arranca en el rectangulo de la mini", async () => {
    const mini = { left: 16, top: 700, width: 44, height: 44 };
    const art = { left: 80, top: 120, width: 220, height: 220 };
    const box = (rect) => ({ getBoundingClientRect: () => rect, animate: vi.fn() });
    const current = box(art);
    /* La vecina anterior va primero en el documento, fuera por la izquierda. */
    const neighbor = box({ ...art, left: art.left - art.width });
    const found = {
      ".mini__art": box(mini),
      ".np": box(art),
      ".np__art": neighbor,
      ".np__art--now": current,
    };
    vi.stubGlobal("document", { querySelector: (sel) => found[sel] ?? null });
    const { swapNowPlaying } = await import("../app/screenSwap.js");
    swapNowPlaying(() => {}, true);
    expect(neighbor.animate).not.toHaveBeenCalled();
    const [[first]] = current.animate.mock.calls;
    expect(first[0].transformOrigin).toBe("top left");
    expect(first[1].transformOrigin).toBe("top left");
    const [dx, dy, sx, sy] = first[0].transform.match(/-?[\d.]+/g).map(Number);
    expect([art.left + dx, art.top + dy, art.width * sx, art.height * sy]).toEqual([16, 700, 44, 44]);
  });
});

describe("el disco Giro tras la portada (R72)", () => {
  it("sale en el telefono, fuera de la pista que se desliza", async () => {
    await start([A, B, C], 1);
    const rec = byClass("np__rec");
    expect(rec).toHaveLength(1);
    expect(rec[0].attrs["aria-hidden"]).toBe("true");
    expect(byClass("np__rec-spin", rec[0])).toHaveLength(1);
    expect(byClass("np__rec", strip())).toHaveLength(0);
    expect(byClass("np__rec", byClass("np__cover")[0])).toHaveLength(1);
  });

  it("no sale en la columna de PC", async () => {
    engine.play(A, { queue: [A], index: 0 });
    await act(() => render(createElement(NowPlaying, { mode: "docked", onClose: () => {} }), root));
    expect(byClass("np__rec")).toHaveLength(0);
  });
});

describe("cerrar Ahora suena arrastrando (R73)", () => {
  const card = () => root.find((n) => cls(n).includes("np"))[0];
  const head = () => byClass("np__head")[0];
  const scrim = () => byClass("np__scrim")[0];
  const at = { pointerId: 7, pointerType: "touch", isPrimary: true, clientX: 150 };
  let onClose;
  const open = async () => {
    onClose = vi.fn();
    engine.play(A, { queue: [A, B], index: 0 });
    await act(() => render(createElement(NowPlaying, { mode: "full", onClose }), root));
  };
  const drag = async (y0, y1, { up = true, dt = 300 } = {}) => {
    clock += 1000;
    await fire(head(), "pointerdown", { ...at, clientY: y0, timeStamp: clock });
    await fire(head(), "pointermove", { ...at, clientY: y1, timeStamp: clock + dt });
    if (up) await fire(head(), "pointerup", { ...at, clientY: y1, timeStamp: clock + dt });
  };

  beforeEach(() => {
    vi.stubGlobal("getComputedStyle", (n) => n.computed ?? { transform: "none", borderTopLeftRadius: "0px", opacity: "1" });
    vi.stubGlobal(
      "DOMMatrix",
      class {
        constructor(t) {
          const [a = 1, , , , , f = 0] = (String(t).match(/-?[\d.]+/g) ?? []).map(Number);
          Object.assign(this, { a, m42: f });
        }
      }
    );
  });

  it("al arrastrar, la tarjeta sigue al dedo, se encoge y redondea", async () => {
    await open();
    /* 600 px de alto: el 35 % son 210 px; 105 px es la mitad del recorrido. */
    await drag(100, 205, { up: false });
    expect(card().style.transform).toBe("translateY(105px) scale(0.97)");
    expect(parseFloat(card().style.borderRadius)).toBeCloseTo(15, 5);
  });

  it("al soltar pasado el umbral cierra con la curva de las hojas, encogida y redondeada", async () => {
    await open();
    await drag(100, 400);
    expect(card().style.transform).toBe("translateY(100%) scale(0.94)");
    expect(card().style.borderRadius).toBe("var(--r-panel)");
    expect(card().style.transition).toBe("transform var(--t-move) var(--drawer), border-radius var(--t-move) var(--drawer)");
    expect(scrim().style.transition).toBe("opacity var(--t-move) var(--drawer)");
    await act(() => vi.advanceTimersByTimeAsync(600));
    expect(onClose).toHaveBeenCalledWith(false);
  });

  it("al soltar antes del umbral vuelve sin rebote", async () => {
    await open();
    await drag(100, 160);
    expect(card().style.transform).toBe("");
    expect(card().style.borderRadius).toBe("");
    expect(card().style.transition).not.toContain("spring");
    expect(card().style.transition).toContain("var(--drawer)");
  });

  it("agarrarlo mientras cierra lo congela donde esta, cancela el cierre y deja subirlo", async () => {
    await open();
    await drag(100, 400);
    /* A medio camino: 300 px abajo, ya pasado el umbral, escala 0,95. */
    card().computed = { transform: "matrix(0.95, 0, 0, 0.95, 0, 300)", borderTopLeftRadius: "28px" };
    scrim().computed = { opacity: "0.3" };
    clock += 1000;
    await fire(head(), "pointerdown", { ...at, clientY: 100, timeStamp: clock });
    expect(card().style.transition).toBe("none");
    expect(card().style.transform).toBe("translateY(300px) scale(0.95)");
    expect(card().style.borderRadius).toBe("28px");
    expect(scrim().style.opacity).toBe("0.3");
    await act(() => vi.advanceTimersByTimeAsync(600));
    expect(onClose).not.toHaveBeenCalled();
    /* Sin salto: el primer movimiento sigue desde los 300 px, y hacia arriba vale. */
    await fire(head(), "pointermove", { ...at, clientY: 90, timeStamp: clock + 50 });
    expect(card().style.transform).toMatch(/^translateY\(29\d\.\d+px\)|^translateY\(29\dpx\)/);
    /* Un tiron hacia arriba lo devuelve aunque siga pasado el 35 %. */
    await fire(head(), "pointermove", { ...at, clientY: -50, timeStamp: clock + 150 });
    await fire(head(), "pointerup", { ...at, clientY: -50, timeStamp: clock + 150 });
    expect(card().style.transform).toBe("");
    await act(() => vi.advanceTimersByTimeAsync(600));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("un toque sobre la tarjeta en vuelo la deja terminar desde donde estaba", async () => {
    await open();
    await drag(100, 400);
    card().computed = { transform: "matrix(0.95, 0, 0, 0.95, 0, 300)", borderTopLeftRadius: "28px" };
    clock += 1000;
    await fire(head(), "pointerdown", { ...at, clientY: 100, timeStamp: clock });
    await fire(head(), "pointerup", { ...at, clientY: 100, timeStamp: clock + 50 });
    expect(card().style.transform).toBe("translateY(100%) scale(0.94)");
    await act(() => vi.advanceTimersByTimeAsync(600));
    expect(onClose).toHaveBeenCalledWith(false);
  });

  it("con movimiento reducido no se encoge ni se redondea", async () => {
    reduced = true;
    await open();
    await drag(100, 205, { up: false });
    expect(card().style.transform).toBe("translateY(105px) scale(1)");
    await fire(head(), "pointerup", { ...at, clientY: 400, timeStamp: clock + 300 });
  });
});
