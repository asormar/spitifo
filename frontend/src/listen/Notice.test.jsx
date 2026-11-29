import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useNotice } from "./Notice.jsx";

/* Sin jsdom: lo minimo que Preact toca para montar de verdad. Se montan nodos
   reales (de mentira) porque lo que importa es que un aviso siga en pantalla y
   sea EL MISMO nodo: uno nuevo reiniciaria la barra del tiempo. */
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
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
    return node;
  }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  removeAttribute(name) { delete this.attrs[name]; }
  /* Preact busca su manejador por `e.type`: se guarda el nombre tal como lo
     registra para devolverselo en el evento. */
  addEventListener(type, fn) { this.listeners[type.toLowerCase()] = { type, fn }; }
  removeEventListener() {}
  focus() {}
  get textContent() {
    return this.nodeType === 3 ? this.data : this.childNodes.map((n) => n.textContent).join("");
  }
  get cls() { return this.className || this.attrs.class || ""; }
  all(cls) {
    const own = this.cls.split(" ").includes(cls) ? [this] : [];
    return own.concat(...this.childNodes.map((n) => n.all(cls)));
  }
}

let root = null;
let show = null;

function Host() {
  const [node, fn] = useNotice();
  show = fn;
  return node;
}

const say = (text, action) => act(() => show(text, action));
const wait = (ms) => act(() => vi.advanceTimersByTime(ms));
const toasts = () => root.all("ltoast");
const texts = () => toasts().map((n) => n.textContent);
const toast = (start) => toasts().find((n) => n.textContent.startsWith(start));
const press = (start) => {
  const button = toast(start).all("ltoast__act")[0];
  const { type, fn } = button.listeners.click;
  return act(() => fn.call(button, { type }));
};
const deletion = () => ({ label: "Deshacer", run: vi.fn(), commit: vi.fn() });
const undo = () => ({ label: "Deshacer", run: vi.fn() });

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("document", {
    createElement: (name) => new Node(1, name),
    createElementNS: (_ns, name) => new Node(1, name),
    createTextNode: (data) => new Node(3, "", String(data)),
  });
  root = new Node(1, "div");
  await act(() => render(<Host />, root));
});

afterEach(async () => {
  await act(() => render(null, root));
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useNotice: el Deshacer sigue a la vista mientras corre su plazo", () => {
  it("tres avisos seguidos: el del borrado sigue visible, sin reiniciar su barra", async () => {
    const action = deletion();
    await say("«Despechá» borrada", action);
    const first = toast("«Despechá»");
    await say("Añadida a la cola");
    await say("Lista creada");

    expect(texts()).toEqual(["«Despechá» borradaDeshacer", "Lista creada"]);
    expect(toast("«Despechá»")).toBe(first);
    expect(first.all("ltoast__bar")).toHaveLength(1);

    await wait(7999);
    expect(toast("«Despechá»")).toBe(first);
    expect(action.commit).not.toHaveBeenCalled();
    await wait(1);
    expect(action.commit).toHaveBeenCalledTimes(1);
    await wait(180);
    expect(texts()).toEqual([]);
  });

  it("un Deshacer sin borrado diferido tampoco sale de pantalla, y funciona", async () => {
    const action = undo();
    await say("Lista «Verano» borrada", action);
    await say("Añadida a la cola");
    await say("Lista creada");

    expect(toast("Lista «Verano»")).toBeDefined();
    await press("Lista «Verano»");
    expect(action.run).toHaveBeenCalledTimes(1);
    expect(texts()).toEqual(["Añadida a la cola", "Lista creada"]);
  });

  it("tres borrados seguidos: los tres Deshacer a la vista y se puede deshacer el primero", async () => {
    const actions = [deletion(), deletion(), deletion()];
    await say("A borrada", actions[0]);
    await say("B borrada", actions[1]);
    await say("C borrada", actions[2]);

    expect(texts()).toEqual(["A borradaDeshacer", "B borradaDeshacer", "C borradaDeshacer"]);
    await press("A");
    await wait(8000);
    expect(actions[0].commit).not.toHaveBeenCalled();
    expect(actions[1].commit).toHaveBeenCalledTimes(1);
    expect(actions[2].commit).toHaveBeenCalledTimes(1);
  });

  it("con la pila llena de Deshacer, el aviso nuevo de solo texto se ve", async () => {
    await say("A borrada", deletion());
    await say("B borrada", deletion());
    await say("No se pudo borrar «C»");

    expect(texts()).toEqual(["A borradaDeshacer", "B borradaDeshacer", "No se pudo borrar «C»"]);
  });

  it("los avisos de solo texto siguen siendo dos como mucho", async () => {
    await say("uno");
    await say("dos");
    await say("tres");

    expect(texts()).toEqual(["dos", "tres"]);
  });

  it("un segundo aviso no adelanta el commit del anterior", async () => {
    const first = deletion();
    const second = deletion();
    await say("A borrada", first);
    await wait(1000);
    await say("B borrada", second);

    expect(first.commit).not.toHaveBeenCalled();
    await wait(7000);
    expect(first.commit).toHaveBeenCalledTimes(1);
    expect(second.commit).not.toHaveBeenCalled();
    await wait(1000);
    expect(second.commit).toHaveBeenCalledTimes(1);
  });
});
