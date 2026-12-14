import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResultRow } from "./ResultRow.jsx";
import DlRing from "./DlRing.jsx";
import BulkBar from "../app/BulkBar.jsx";
import { selection } from "../app/selection.js";
import { queueStore } from "./queueStore.js";
import { jobsStore } from "./jobsStore.js";

/*
 * ELEGIR Y PARAR DESDE LA FILA DE UN RESULTADO (M3 y M12)
 */

const fake = vi.hoisted(() => ({ play: vi.fn(), enqueue: vi.fn(), show: vi.fn() }));
vi.mock("../listen/ListenProvider.jsx", () => ({
  useListen: () => ({ ctx: { show: fake.show }, model: { byKey: new Map(), savedById: new Map(), entries: [] } }),
}));
vi.mock("../player/engine.js", async (original) => {
  const { engine } = await original();
  return { engine: Object.assign(Object.create(engine), { enqueue: fake.enqueue }) };
});
vi.mock("./resultPlayback.js", async (original) => ({
  ...(await original()),
  useResultPlayback: () => ({ play: fake.play }),
  resultTrackFor: async (t) => (t.title === "Rota" ? null : { key: t.title }),
}));

/* Sin jsdom: lo minimo que Preact toca para montar de verdad. */
class Node {
  constructor(nodeType, localName = "", data = "") {
    Object.assign(this, { nodeType, localName, data, childNodes: [], parentNode: null, attributes: [], attrs: {}, on: {} });
    this.style = { setProperty() {} };
  }
  get firstChild() { return this.childNodes[0] || null; }
  get nextSibling() {
    const list = this.parentNode?.childNodes;
    return list?.[list.indexOf(this) + 1] || null;
  }
  insertBefore(node, ref) {
    node.parentNode?.removeChild(node);
    this.childNodes.splice(ref ? this.childNodes.indexOf(ref) : this.childNodes.length, 0, node);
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
  addEventListener(type, fn) { this.on[type.toLowerCase()] = { type, fn }; }
  removeEventListener() {}
  find(test) {
    return (test(this) ? [this] : []).concat(...this.childNodes.map((n) => n.find(test)));
  }
}

const song = (title, extra = {}) => ({ source: "itunes", source_id: title, title, artist: "Banda", extra });
const songs = ["Aire", "Brisa", "Rota", "Duna"].map((t) => song(t));
const concert = song("Concierto", { is_group: true, track_count: 9 });

let root;
const has = (cls) => (n) => String(n.attrs.class || n.className || "").split(" ").includes(cls);
const mains = () => root.find(has("res__main"));
const click = (node, mods = {}) => act(() => node.on.click.fn.call(node, {
  type: node.on.click.type, currentTarget: node, target: node, detail: 1, preventDefault() {}, stopPropagation() {}, ...mods,
}));
const picked = () => selection.get().map((e) => e.result.title);
const mount = () => act(() => render(
  <div>
    {songs.map((t, i) => (
      <ResultRow key={t.title} t={t} i={i} query="q" source="search:q" queue={[songs[0], concert, ...songs.slice(1)]} onMenu={() => {}} onDl={() => {}} />
    ))}
    <BulkBar view="search" />
  </div>,
  root
));

beforeEach(() => {
  vi.stubGlobal("document", {
    createElement: (name) => new Node(1, name),
    createElementNS: (_, name) => new Node(1, name),
    createTextNode: (text) => new Node(3, "", text),
    addEventListener() {},
    removeEventListener() {},
    body: { classList: { toggle() {}, remove() {} } },
  });
  Object.values(fake).forEach((f) => f.mockReset());
  root = new Node(1, "div");
  selection.clear();
});

afterEach(() => {
  act(() => render(null, root));
  selection.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("seleccion de resultados en PC", () => {
  it("Ctrl+clic elige sin reproducir y Mayus+clic toma el rango, sin los conciertos", () => {
    mount();
    click(mains()[0], { ctrlKey: true });
    expect(fake.play).not.toHaveBeenCalled();
    click(mains()[3], { shiftKey: true });
    expect(picked()).toEqual(["Aire", "Brisa", "Rota", "Duna"]);
    expect(root.find(has("is-selected"))).toHaveLength(4);
    expect(mains()[0].attrs["aria-label"]).toMatch(/, seleccionada$/);
  });

  it("un clic normal suelta lo elegido y reproduce", () => {
    mount();
    click(mains()[0], { ctrlKey: true });
    click(mains()[1]);
    expect(picked()).toEqual([]);
    expect(fake.play).toHaveBeenCalledTimes(1);
  });

  it("«Añadir a cola» resuelve los resultados, respeta el orden y dice cuantos entraron", async () => {
    mount();
    click(mains()[0], { ctrlKey: true });
    click(mains()[2], { ctrlKey: true });
    click(mains()[3], { ctrlKey: true });
    const add = root.find((n) => n.attrs.title === "Añadir a cola" || n.title === "Añadir a cola")[0];
    await act(async () => { await add.on.click.fn.call(add, { type: add.on.click.type, currentTarget: add }); });
    expect(fake.enqueue.mock.calls.map(([t]) => t.key)).toEqual(["Aire", "Duna"]);
    expect(fake.show).toHaveBeenCalledWith("Añadidas 2 de 3 a la cola");
    expect(picked()).toEqual([]);
  });
});

describe("el anillo de la fila para la descarga", () => {
  const ring = (job) => {
    jobsStore.setJobFor("itunesAire", job);
    act(() => render(<DlRing t={songs[0]} onDl={fake.play} />, root));
    return root.find((n) => n.localName === "button")[0];
  };

  it("con avance: se llama «Cancelar descarga» y cancela esa fila", () => {
    const cancel = vi.spyOn(queueStore, "cancelRow").mockImplementation(() => {});
    const button = ring({ status: "downloading", progress: 40, title: "Aire" });
    expect(button.attrs["aria-label"]).toBe("Cancelar descarga de Aire");
    expect(root.find((n) => n.attrs.role === "progressbar")[0].attrs["aria-valuenow"]).toBe("40");
    click(button);
    expect(cancel).toHaveBeenCalledWith("itunesAire");
    expect(fake.play).not.toHaveBeenCalled();
  });

  it("sin tamaño conocido gira sin decir una cifra", () => {
    const button = ring({ status: "downloading", progress: null, title: "Aire" });
    expect(button.attrs["data-s"]).toBe("direct");
    expect(root.find((n) => n.attrs.role === "progressbar")[0].attrs["aria-valuenow"]).toBeUndefined();
  });
});
