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
    this.style = { setProperty(name, value) { this[name] = value; } };
    this.classList = { add() {} };
    this.offsetWidth = 300;
    this.moves = 0;
  }
  get firstChild() { return this.childNodes[0] || null; }
  get nextSibling() {
    const list = this.parentNode?.childNodes;
    return list?.[list.indexOf(this) + 1] || null;
  }
  insertBefore(node, ref) {
    if (node.parentNode) {
      node.moves += 1;
      node.parentNode.removeChild(node);
    }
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

/* Un dedo sobre el aviso: se llama a lo que bindSwipe haya enganchado. */
const pointer = (node, type, x, timeStamp) =>
  act(() => node.listeners[type].fn({ type, pointerId: 1, button: 0, clientX: x, clientY: 0, timeStamp }));
const flick = async (node) => {
  await pointer(node, "pointerdown", 0, 0);
  await pointer(node, "pointermove", 200, 300);
  await pointer(node, "pointerup", 200, 600);
};
/* Un borrado por letra, seguidos o cada `step` ms. */
const deleteAll = async (names, step = 0) => {
  const actions = [];
  for (const name of names) {
    actions.push(deletion());
    await say(`${name} borrada`, actions.at(-1));
    if (step) await wait(step);
  }
  return actions;
};
const bar = (node) => node.all("ltoast__bar")[0];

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

  it("el Deshacer de un borrado que ya vencio no hace nada mientras el aviso sale", async () => {
    const action = deletion();
    await say("«Despechá» borrada", action);
    await wait(8000);
    expect(action.commit).toHaveBeenCalledTimes(1);
    if (toast("«Despechá»")) await press("«Despechá»");
    expect(action.run).not.toHaveBeenCalled();
  });

  it("un Deshacer sin borrado diferido tampoco sale de pantalla, y funciona", async () => {
    const action = undo();
    await say("Lista «Verano» borrada", action);
    await say("Añadida a la cola");
    await say("Lista creada");

    expect(toast("Lista «Verano»")).toBeDefined();
    await press("Lista «Verano»");
    expect(action.run).toHaveBeenCalledTimes(1);
    expect(texts()).toEqual(["Lista creada"]);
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

describe("useNotice: tope de avisos con botón", () => {
  it("seis borrados: tres nodos, y los dos más nuevos son los mismos de antes, sin moverse", async () => {
    await deleteAll(["A", "B", "C", "D", "E"]);
    const kept = toast("E");
    await say("F borrada", deletion());
    const newest = toast("F");

    expect(texts()).toEqual(["y 4 másDeshacer", "E borradaDeshacer", "F borradaDeshacer"]);
    expect(toast("E") === kept).toBe(true);
    expect(kept.moves).toBe(0);
    await say("G borrada", deletion());
    expect(toast("F") === newest).toBe(true);
    expect(newest.moves).toBe(0);
  });

  it("el Deshacer del resumen deshace los ocultos, del más nuevo al más viejo, y no los borra", async () => {
    const actions = await deleteAll(["A", "B", "C", "D", "E", "F"]);
    const order = [];
    actions.forEach((a, i) => a.run.mockImplementation(() => order.push(i)));
    await press("y 4 más");

    expect(order).toEqual([3, 2, 1, 0]);
    expect(texts()).toEqual(["E borradaDeshacer", "F borradaDeshacer"]);
    await wait(8180);
    expect(actions.map((a) => a.commit.mock.calls.length)).toEqual([0, 0, 0, 0, 1, 1]);
  });

  it("los ocultos conservan su plazo: se borran a su hora y salen de la cuenta", async () => {
    const actions = await deleteAll(["A", "B", "C", "D", "E"], 1000);
    expect(texts()[0]).toBe("y 3 másDeshacer");
    await wait(3000); // A cumple sus 8 s
    expect(actions[0].commit).toHaveBeenCalledTimes(1);
    expect(texts()[0]).toBe("y 2 másDeshacer");
    await press("y 2 más");
    expect(actions.map((a) => a.run.mock.calls.length)).toEqual([0, 1, 1, 0, 0]);
  });

  it("la barra del resumen es la del oculto que vence antes", async () => {
    await deleteAll(["A", "B", "C"], 1000);
    await say("D borrada", deletion());

    expect(bar(toast("y 2 más")).style.animationDelay).toBe("-3000ms");
    expect(bar(toast("y 2 más")).style["--dismiss"]).toBe("8000ms");
  });

  it("un oculto que vuelve sigue su barra y no se re-anuncia, re-anima ni pide el foco", async () => {
    await deleteAll(["A", "B", "C", "D"], 1000);
    expect(toast("B") === undefined).toBe(true);
    await press("D");

    const back = toast("B");
    expect(texts()).toEqual(["A borradaDeshacer", "B borradaDeshacer", "C borradaDeshacer"]);
    expect(bar(back).style.animationDelay).toBe("-3000ms");
    expect(back.attrs["aria-live"]).toBe("off");
    expect(back.style.animationDelay).toBe("-1s");
    expect(Boolean(back.all("ltoast__act")[0].autoFocus)).toBe(false);
    expect(toast("C").attrs["aria-live"]).toBeUndefined();

    await wait(5000); // B cumple sus 8 s: la salida si se anima
    expect(Boolean(toast("B").style.animationDelay)).toBe(false);
  });
});

describe("useNotice: un aviso de texto que no cupo no vuelve", () => {
  it("al deshacer otro aviso no reaparece el de texto oculto", async () => {
    await say("Añadida a la cola");
    await say("Quitada de «X»", undo());
    await say("Lista creada");
    await press("Quitada");

    expect(texts()).toEqual(["Lista creada"]);
  });
});

describe("useNotice: deslizar mientras la pila se repinta", () => {
  it("un aviso que ya salía se quita aunque llegue otro a mitad", async () => {
    const action = deletion();
    await say("A borrada", action);
    await flick(toast("A"));
    await wait(100);
    await say("B borrada", deletion());
    await wait(80);

    expect(texts()).toEqual(["B borradaDeshacer"]);
    expect(action.commit).toHaveBeenCalledTimes(1);
  });

  it("un arrastre a medias no pierde el dedo", async () => {
    const action = deletion();
    await say("A borrada", action);
    const node = toast("A");
    await pointer(node, "pointerdown", 0, 0);
    await pointer(node, "pointermove", 60, 400);
    await say("B borrada", deletion());
    await pointer(node, "pointermove", 200, 800);
    expect(node.style.transform).toBe("translateX(200px)");
    await pointer(node, "pointerup", 200, 900);
    await wait(180);

    expect(texts()).toEqual(["B borradaDeshacer"]);
    expect(action.commit).toHaveBeenCalledTimes(1);
  });
});
