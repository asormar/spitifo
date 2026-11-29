import { render } from "preact";
import { renderToStringAsync } from "react-dom/server";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* Sin jsdom: la tarjeta se monta en un DOM minimo para poder tocar el boton. */
class Node {
  constructor(nodeType, localName = "", data = "") {
    Object.assign(this, { nodeType, localName, data, childNodes: [], parentNode: null, attrs: {}, listeners: {} });
    this.style = { setProperty(name, value) { this[name] = value; } };
    this.classList = { add() {}, remove() {}, toggle() {} };
    this.scrollTo = () => {};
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
    const at = this.childNodes.indexOf(node);
    if (at >= 0) this.childNodes.splice(at, 1);
    node.parentNode = null;
    return node;
  }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  removeAttribute(name) { delete this.attrs[name]; }
  addEventListener(type, fn) { this.listeners[type.toLowerCase()] = { type, fn }; }
  removeEventListener() {}
  focus() {}
  get textContent() {
    return this.nodeType === 3 ? this.data : this.childNodes.map((n) => n.textContent).join("");
  }
  all(cls) {
    const own = (this.attrs.class || this.className || "").split(" ").includes(cls) ? [this] : [];
    return own.concat(...this.childNodes.map((n) => n.all(cls)));
  }
  nodes(name) {
    return (this.localName === name ? [this] : []).concat(
      ...this.childNodes.map((n) => n.nodes(name))
    );
  }
  buttons() { return this.nodes("button"); }
  byText(text) {
    return this.buttons().find((b) => b.textContent.includes(text));
  }
}

const state = {
  track: null, queue: [], index: -1, playing: false, time: 0, duration: 0,
};
const subs = new Set();
const timeSubs = new Set();
const show = vi.fn();
let flag = "dismissed";

vi.mock("../app/useNav.js", () => ({
  useNav: () => ({ pageOf: () => null, goTab: vi.fn(), openSettings: vi.fn() }),
}));
vi.mock("../app/BrandLogo.jsx", () => ({ default: () => null }));
vi.mock("../app/ChromeButtons.jsx", () => ({ default: () => null }));
vi.mock("../onboarding/firstRun.js", async (importOriginal) => ({
  ...await importOriginal(),
  useFirstRunFlag: () => flag,
}));
vi.mock("../onboarding/firstRunChunk.js", () => ({
  loadFirstRunChunk: () => Promise.resolve({
    default: () => (
      <section className="fr">
        Así funciona spitifo
        <button type="button">Ir a Buscar</button>
      </section>
    ),
  }),
}));
vi.mock("./ListenProvider.jsx", () => ({
  useListen: () => ({
    ctx: { show },
    model: { entries: [], savedById: new Map(), lists: [] },
  }),
}));
vi.mock("../player/engine.js", () => ({
  engine: {
    subscribeState: (fn) => { subs.add(fn); return () => subs.delete(fn); },
    subscribeTime: (fn) => { timeSubs.add(fn); return () => timeSubs.delete(fn); },
    getState: () => ({ ...state }),
    play: vi.fn(),
    toggle: vi.fn(),
    next: vi.fn(),
    playAt: vi.fn(),
  },
}));
const tracks = [
  { key: "p:1", src: "https://p/1.m4a", title: "Everlong", meta: "Foo Fighters · muestra", artwork: "https://a/1.jpg", duration: 30, kind: "preview", result: { title: "Everlong" } },
  { key: "p:2", src: "https://p/2.m4a", title: "Natural", meta: "Imagine Dragons · muestra", artwork: "https://a/2.jpg", duration: 30, kind: "preview", result: { title: "Natural" } },
];
vi.mock("../discover/samples.js", () => ({
  fetchSamples: vi.fn(async () => tracks),
}));

import HomeScreen from "./HomeScreen.jsx";
import { engine } from "../player/engine.js";
import { fetchSamples } from "../discover/samples.js";

const html = () => renderToStringAsync(
  <HomeScreen ready active error={null} errorCode={null} onRetry={vi.fn()} storagePath="C:/Música/spitifo" />
);
const count = (text, needle) => text.split(needle).length - 1;
const press = (button) => {
  const fn = button.l?.Clickfalse || button.l?.clickfalse;
  return act(() => fn({ type: "click" }));
};

beforeEach(() => {
  flag = "dismissed";
  show.mockClear();
  engine.play.mockClear();
  fetchSamples.mockClear();
  state.track = null;
  state.queue = [];
  state.index = -1;
  state.playing = false;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Inicio con la biblioteca vacía", () => {
  it("hay un solo Ir a Buscar, un botón que reproduce y nada de Mezcla deshabilitada", async () => {
    const out = await html();
    expect(count(out, "Ir a Buscar")).toBe(1);
    expect(count(out, "Ir a Descubrir")).toBe(0);
    expect(out).not.toContain("Mezcla lista");
    expect(out).not.toContain("Canciones libres ya esperan en Descubrir");
    expect(out).toContain("Busca tu primera canción.");
    expect(out).toContain("Escucha algo ya");
    expect(out).toContain("Muestras de 30 s");
    expect(out).toContain("Reproducir una muestra");
  });

  it("con la guía visible manda la tarjeta primero y no repite el Ir a Buscar de la nota", async () => {
    flag = "show";
    const out = await html();
    expect(out.indexOf("Escucha algo ya")).toBeLessThan(out.indexOf("Así funciona spitifo"));
    expect(out).not.toContain("Busca tu primera canción.");
    expect(out).toContain("Reproducir una muestra");
  });
});

describe("tarjeta de muestra", () => {
  let root;

  beforeEach(() => {
    const doc = {
      createElement: (name) => new Node(1, name),
      createElementNS: (_ns, name) => new Node(1, name),
      createTextNode: (data) => new Node(3, "", String(data)),
    };
    vi.stubGlobal("document", doc);
    root = new Node(1, "div");
  });

  afterEach(async () => {
    await act(() => render(null, root));
  });

  const mount = () => act(() => render(<HomeScreen ready active />, root));
  const setEngine = (patch) => act(() => {
    Object.assign(state, patch);
    subs.forEach((fn) => fn());
    timeSubs.forEach((fn) => fn());
  });

  it("al tocar play pide las muestras y suena la primera con toda la cola", async () => {
    await mount();
    const play = root.byText("Reproducir una muestra");
    expect(play).toBeDefined();
    await act(async () => { await press(play); });
    expect(fetchSamples).toHaveBeenCalledWith("Rock");
    expect(engine.play).toHaveBeenCalledWith(tracks[0], {
      queue: tracks, index: 0, restart: true,
    });
  });

  it("sigue al motor: pista, reloj, pausa, aro y salto a la misma cola", async () => {
    await mount();
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    await setEngine({ track: tracks[1], queue: tracks, index: 1, playing: true, duration: 30, time: 12 });
    const card = root.all("smp")[0];
    expect(card.attrs.class).toContain("on");
    expect(card.attrs.class).toContain("run");
    expect(root.textContent).toContain("Natural");
    expect(root.textContent).toContain("0:12 / 0:30");
    expect(root.all("smp-q")[0].all("cur")).toHaveLength(1);
    expect(root.all("eq")[0].attrs["data-on"]).toBe("");

    await setEngine({ playing: false });
    expect(root.all("smp")[0].attrs.class).not.toContain("run");
    expect(root.all("eq")[0].attrs["data-on"]).toBeUndefined();

    await press(root.all("smp-r")[0]);
    expect(engine.next).toHaveBeenCalledTimes(1);
    await press(root.all("smp-q")[0].nodes("button")[0]);
    expect(engine.playAt).toHaveBeenCalledWith(0);
  });

  it("dice por que no hay muestra cuando la busqueda esta vacia o falla", async () => {
    fetchSamples.mockResolvedValueOnce([]);
    await mount();
    await act(async () => { await press(root.byText("Reproducir una muestra")); });
    expect(show).toHaveBeenCalledWith("No hay muestras ahora. Prueba con una búsqueda.");

    await act(() => render(null, root));
    root = new Node(1, "div");
    fetchSamples.mockRejectedValueOnce(new Error("502"));
    await mount();
    await act(async () => { await press(root.byText("Reproducir una muestra")); });
    expect(show).toHaveBeenCalledWith("No se pudo cargar la muestra. Prueba con una búsqueda.");
  });
});
