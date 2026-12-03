import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CoverFinder from "./CoverFinder.jsx";

/* Sin jsdom: lo minimo que Preact toca para montar de verdad. El foco imita al
   navegador: si se quita el nodo que lo tiene, cae en `body`. */
class Node {
  constructor(nodeType, localName = "", data = "") {
    Object.assign(this, { nodeType, localName, data, childNodes: [], parentNode: null, attrs: {}, listeners: {} });
    this.style = { setProperty() {} };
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
    if (node.contains(document.activeElement)) document.activeElement = document.body;
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
    return node;
  }
  contains(node) { return node === this || this.childNodes.some((n) => n.contains(node)); }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  removeAttribute(name) { delete this.attrs[name]; }
  addEventListener(type, fn) { this.listeners[type.toLowerCase()] = { type, fn }; }
  removeEventListener() {}
  focus() { document.activeElement = this; }
  get textContent() {
    return this.nodeType === 3 ? this.data : this.childNodes.map((n) => n.textContent).join("");
  }
  get cls() { return this.className || this.attrs.class || ""; }
  find(test) {
    const own = test(this) ? [this] : [];
    return own.concat(...this.childNodes.map((n) => n.find(test)));
  }
}

let root = null;
let replies = [];

const reply = (status, body) => () => Promise.resolve({ ok: status < 400, status, json: async () => body });
const offline = () => Promise.reject(new TypeError("Failed to fetch"));
const never = () => new Promise(() => {});
const track = { key: "k1", title: "Tema uno", filename: "uno.mp3", query: "tema uno" };

const settle = () => act(() => new Promise((done) => setTimeout(done, 0)));
const tag = (name) => root.find((n) => n.localName === name);
const alerts = () => root.find((n) => n.attrs.role === "alert");
const retry = () => tag("button").find((n) => n.textContent === "Reintentar");
/* El navegador enfoca el boton al pulsarlo. */
const press = async (button) => {
  button.focus();
  const { type, fn } = button.listeners.click;
  /* Sin devolver la promesa de la busqueda: act la esperaria. */
  await act(() => {
    fn.call(button, { type });
  });
};
const open = async () => {
  await act(() => render(<CoverFinder onClose={() => {}} />, root));
  await settle();
};

beforeEach(() => {
  const body = new Node(1, "body");
  vi.stubGlobal("document", {
    body,
    activeElement: body,
    createElement: (name) => new Node(1, name),
    createElementNS: (_ns, name) => new Node(1, name),
    createTextNode: (data) => new Node(3, "", String(data)),
  });
  vi.stubGlobal("fetch", vi.fn(() => replies.shift()()));
  root = new Node(1, "div");
  body.appendChild(root);
});

afterEach(async () => {
  await act(() => render(null, root));
  vi.unstubAllGlobals();
});

describe("Buscar portadas: falla la carga de la cola", () => {
  it.each([
    ["sin red", offline],
    ["con error del servidor", reply(500, {})],
  ])("%s ofrece «Reintentar», con la misma clase que en las candidatas", async (_name, failure) => {
    replies = [failure];
    await open();

    expect(alerts()).toHaveLength(1);
    expect(retry()?.cls).toBe("settings__act");
  });

  it("«Reintentar» vuelve a pedir la cola, enseña la carga y conserva el foco", async () => {
    replies = [offline, never];
    await open();
    await press(retry());
    await settle();

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][0]).toBe(fetch.mock.calls[0][0]);
    expect(root.textContent).toContain("Buscando temas sin portada…");
    expect(alerts()).toHaveLength(0);
    expect(document.activeElement).toBe(tag("h1")[0]);
  });

  it("si vuelve a fallar siguen el error y su botón, y a la tercera carga la cola", async () => {
    replies = [offline, reply(500, { detail: "Drive no responde" }), reply(200, { items: [track] }), never];
    await open();
    await press(retry());
    await settle();

    expect(alerts()[0].textContent).toContain("Drive no responde");
    expect(retry()).toBeDefined();
    expect(document.activeElement).toBe(tag("h1")[0]);

    await press(retry());
    await settle();

    expect(root.textContent).toContain("Tema uno");
    expect(alerts()).toHaveLength(0);
    expect(document.activeElement).toBe(tag("h1")[0]);
  });
});

describe("Buscar portadas: falla la búsqueda en iTunes", () => {
  it("«Reintentar» repite la búsqueda sin dejar el foco en body", async () => {
    replies = [reply(200, { items: [track] }), offline, never];
    await open();
    await press(retry());

    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls[2][0]).toBe(fetch.mock.calls[1][0]);
    expect(retry()).toBeUndefined();
    expect(document.activeElement).toBe(tag("h1")[0]);
  });
});

describe("Buscar portadas: guardar", () => {
  const cand = { title: "Tema uno", artist: "Alguien", artwork_url: "https://art.example/1.jpg" };
  const notice = "La búsqueda caducó: estas son las portadas otra vez. Elige una y guarda.";
  const pick = () => press(root.find((n) => n.attrs.role === "radio")[0]);
  const saveBtn = () => tag("button").find((n) => n.textContent === "Guardar portada");
  const applies = () => fetch.mock.calls.filter(([url]) => url.endsWith("/covers/apply"));
  /* La cola y despues las candidatas. */
  const ready = async () => {
    await open();
    await settle();
  };

  it("si la búsqueda caducó, el aviso se queda encima de las portadas nuevas, sin botón", async () => {
    replies = [
      reply(200, { items: [track] }),
      reply(200, { candidates: [cand] }),
      reply(400, {}),
      reply(200, { candidates: [cand] }),
    ];
    await ready();
    await pick();
    await press(saveBtn());
    await settle();

    expect(fetch).toHaveBeenCalledTimes(4);
    expect(root.textContent).toContain(notice);
    expect(root.find((n) => n.attrs.role === "radio")).toHaveLength(1);
    expect(retry()).toBeUndefined();

    /* Elegir una portada lo quita. */
    await pick();
    expect(root.textContent).not.toContain(notice);
  });

  it.each([
    ["sin red", offline],
    ["con error del servidor", reply(500, { detail: "Drive no responde" })],
  ])("si falla %s, «Reintentar» vuelve a guardar la misma portada", async (_name, failure) => {
    replies = [reply(200, { items: [track] }), reply(200, { candidates: [cand] }), failure, never];
    await ready();
    await pick();
    await press(saveBtn());
    await settle();
    await press(retry());

    expect(applies()).toHaveLength(2);
    expect(JSON.parse(applies()[1][1].body)).toEqual({ key: "k1", artwork_url: cand.artwork_url });
    expect(fetch.mock.calls.filter(([url]) => url.includes("/covers/candidates"))).toHaveLength(1);
  });
});
