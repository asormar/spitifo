import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* Sin jsdom: lo minimo que Preact toca para montar de verdad. El boton lleva
   `nudge` de verdad, asi que la caja necesita classList y offsetWidth. */
const fake = vi.hoisted(() => ({ enqueue: null, direct: null }));

vi.mock("../download/queueStore.js", async (original) => {
  const mod = await original();
  return { ...mod, queueStore: { ...mod.queueStore, enqueue: (...args) => fake.enqueue(...args) } };
});
vi.mock("../download/downloadTrack.js", async (original) => {
  const mod = await original();
  return { ...mod, downloadTrack: (...args) => fake.direct(...args) };
});

import { ListDownload } from "./Detail.jsx";

const MSG = "No se pudo descargar la lista. Vuelve a intentarlo.";

const classes = (value) => {
  const set = new Set(String(value || "").split(/\s+/).filter(Boolean));
  return {
    set,
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    contains: (c) => set.has(c),
  };
};

class Node {
  constructor(nodeType = 1, localName = "", data = "") {
    Object.assign(this, { nodeType, localName, data, childNodes: [], parentNode: null, attrs: {}, listeners: {} });
    this.style = { setProperty() {} };
    this.classList = classes("");
    this.offsetWidth = 300;
  }
  get firstChild() { return this.childNodes[0] || null; }
  get nextSibling() {
    const list = this.parentNode?.childNodes;
    return list?.[list.indexOf(this) + 1] || null;
  }
  get cls() { return this.className || this.attrs.class || ""; }
  set className(value) {
    this.attrs.class = String(value);
    this.classList = classes(value);
  }
  get className() { return this.attrs.class || ""; }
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
  setAttribute(name, value) {
    this.attrs[name] = String(value);
    if (name === "class") this.classList = classes(value);
  }
  removeAttribute(name) { delete this.attrs[name]; }
  addEventListener(type, fn) { this.listeners[type.toLowerCase()] = { type, fn }; }
  removeEventListener() {}
  focus() {}
  get textContent() {
    return this.nodeType === 3 ? this.data : this.childNodes.map((n) => n.textContent).join("");
  }
  find(match) {
    return match(this) ? this : this.childNodes.reduce((hit, n) => hit || n.find(match), null);
  }
}

const rows = [
  { key: "a", song: { id: "yt:abc", title: "Uno", artist: "Banda" }, title: "Uno", artist: "Banda" },
  { key: "b", song: { id: "ia:item/02 Dos.mp3", title: "Dos", artist: "Banda" }, title: "Dos", artist: "Banda" },
];
const pl = { id: "p1", name: "Mi lista" };
const ctx = { show: vi.fn() };

let root = null;
const button = () => root.find((n) => n.listeners.click && n.attrs["aria-label"] === "Descargar lista");
const help = () => root.find((n) => n.classList.contains("lhelp"));
const click = async () => {
  const el = button();
  const { type, fn } = el.listeners.click;
  await act(async () => fn.call(el, { type }));
};

beforeEach(async () => {
  fake.enqueue = vi.fn(async () => [{ id: "1" }]);
  fake.direct = vi.fn(async () => ({ filename: "Dos.mp3" }));
  vi.stubGlobal("document", {
    createElement: (name) => new Node(1, name),
    createElementNS: (_ns, name) => new Node(1, name),
    createTextNode: (data) => new Node(3, "", String(data)),
  });
  root = new Node(1, "div");
  await act(() => render(h(ListDownload, { rows, pl, ctx }), root));
});

afterEach(async () => {
  await act(() => render(null, root));
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("Descargar lista", () => {
  it("manda las ia: por downloadTrack y deja la cola solo para yt-dlp", async () => {
    await click();

    expect(fake.enqueue).toHaveBeenCalledTimes(1);
    const { items } = fake.enqueue.mock.calls[0][0];
    expect(items).toHaveLength(1);
    expect(items[0].source).toBe("ytdlp");
    expect(fake.direct).toHaveBeenCalledTimes(1);
    expect(fake.direct.mock.calls[0][0].source).toBe("archive");
    expect(fake.direct.mock.calls[0][0].extra.filename).toBe("02 Dos.mp3");
  });

  it("un fallo al encolar menea el boton y pinta el texto aprobado debajo", async () => {
    fake.enqueue.mockRejectedValueOnce(new Error("sin red"));

    await click();

    expect(button().classList.contains("nudge")).toBe(true);
    expect(help()?.textContent).toBe(MSG);
    expect(help().classList.contains("lhelp")).toBe(true);
    expect(button().attrs["aria-busy"]).toBeUndefined();
  });

  it("reintentar quita el aviso y un éxito deja el boton normal", async () => {
    fake.enqueue.mockRejectedValueOnce(new Error("sin red"));
    await click();
    expect(help()?.textContent).toBe(MSG);

    await click();

    expect(help()).toBeNull();
    expect(button().classList.contains("nudge")).toBe(false);
    expect(fake.enqueue).toHaveBeenCalledTimes(2);
  });

  it("con movimiento reducido no menea: el aviso sale sin animación", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    fake.enqueue.mockRejectedValueOnce(new Error("sin red"));

    await click();

    expect(button().classList.contains("nudge")).toBe(false);
    expect(help()?.textContent).toBe(MSG);
  });
});
