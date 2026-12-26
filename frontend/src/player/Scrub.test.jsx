import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const engine = { seek: vi.fn(), toggle: vi.fn(), getState: () => ({ time: 30 }) };
vi.mock("./engine.js", () => ({ engine }));
vi.mock("./useEngine.js", () => {
  const read = (select) => select(engine.getState());
  return { useEngine: read, useEngineTime: read };
});
vi.mock("../shared/haptics.js", () => ({ HAPTIC: {}, haptic() {} }));

/* Sin jsdom: lo minimo que Preact toca para montar la barra. El rail mide 200 px
   desde x=0, asi que `clientX` 100 es la mitad. */
class Node {
  constructor(nodeType, localName = "", data = "") {
    Object.assign(this, { nodeType, localName, data, childNodes: [], parentNode: null, attributes: [], attrs: {}, on: {} });
    this.style = { setProperty() {} };
    this.clientWidth = 200;
    const classes = new Set();
    this.classList = {
      toggle: (name, force) => (force ? classes.add(name) : classes.delete(name)),
      contains: (name) => classes.has(name),
    };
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
  getBoundingClientRect() { return { left: 0, width: 200 }; }
  find(test) {
    const own = test(this) ? [this] : [];
    return own.concat(...this.childNodes.map((n) => n.find(test)));
  }
}

let act;
let render;
let root;
let slider;
let fill;
let elapsed;

const byClass = (name) => root.find((n) => String(n.attrs.class ?? n.className ?? "").split(" ").includes(name))[0];

/* Un evento sin manejador no hace nada, como en el navegador. */
const fire = (name, props) => {
  const type = Object.keys(slider.on).find((t) => t.toLowerCase() === name);
  if (!type) return;
  const e = { type, target: slider, currentTarget: slider, pointerId: 1, preventDefault() {}, ...props };
  return act(() => {
    slider.on[type].call(slider, e);
  });
};

/* El dedo baja a un cuarto de la barra y arrastra hasta la mitad. */
const drag = async () => {
  await fire("pointerdown", { clientX: 50 });
  await fire("pointermove", { clientX: 100 });
};

const expectResting = () => {
  expect(slider.classList.contains("is-drag")).toBe(false);
  expect(fill.style.transform).toBe("scaleX(0.3)");
  expect(slider.attrs["aria-valuenow"]).toBe("30");
  expect(elapsed.textContent).toBe("0:30");
};

beforeEach(async () => {
  engine.seek.mockClear();
  vi.stubGlobal("document", {
    createElementNS: (_, name) => new Node(1, name),
    createElement: (name) => new Node(1, name),
    createTextNode: (data) => new Node(3, "", data),
  });
  const preact = await import("preact");
  render = preact.render;
  ({ act } = await import("preact/test-utils"));
  const Scrub = (await import("./Scrub.jsx")).default;
  root = new Node(1, "div");
  await act(() =>
    render(
      preact.createElement(Scrub, { duration: 100, label: "pista" }, ({ elapsedRef }) =>
        preact.createElement("span", { class: "elapsed", ref: elapsedRef })
      ),
      root
    )
  );
  slider = byClass("scrub");
  fill = byClass("scrub__fill");
  elapsed = byClass("elapsed");
});

afterEach(async () => {
  await act(() => render(null, root));
  vi.unstubAllGlobals();
});

describe("perder la captura del puntero a mitad de arrastre", () => {
  it("cierra el arrastre sin saltar y vuelve a la posicion del motor", async () => {
    await drag();
    expect(slider.classList.contains("is-drag")).toBe(true);
    await fire("lostpointercapture");
    expectResting();
    expect(engine.seek).not.toHaveBeenCalled();
  });

  it("despues, mover o soltar sin haber pulsado no arrastra ni salta", async () => {
    await drag();
    await fire("lostpointercapture");
    await fire("pointermove", { clientX: 160 });
    await fire("pointerup", { clientX: 160 });
    expectResting();
    expect(engine.seek).not.toHaveBeenCalled();
  });

  /* X57: el dedo cae en un hijo (el relleno, el pomo); al capturar la barra,
     el navegador suelta la captura implicita del hijo y ese aviso sube hasta
     aqui. No es la barra la que la pierde: el arrastre sigue. */
  it("la captura que suelta un hijo no corta el arrastre", async () => {
    await drag();
    await fire("lostpointercapture", { target: fill });
    expect(slider.classList.contains("is-drag")).toBe(true);
    await fire("pointerup", { clientX: 100 });
    expect(engine.seek).toHaveBeenCalledExactlyOnceWith(50);
  });

  it("hace lo mismo que un pointercancel", async () => {
    await drag();
    await fire("pointercancel");
    await fire("lostpointercapture");
    expectResting();
    expect(engine.seek).not.toHaveBeenCalled();
  });
});

describe("lo que no cambia", () => {
  it("el toque simple salta una sola vez, tambien al soltarse la captura despues", async () => {
    await fire("pointerdown", { clientX: 150 });
    await fire("pointerup", { clientX: 150 });
    await fire("lostpointercapture");
    expect(engine.seek).toHaveBeenCalledExactlyOnceWith(75);
    expect(fill.style.transform).toBe("scaleX(0.75)");
    expect(slider.classList.contains("is-drag")).toBe(false);
  });
});

/* Medir el texto cuesta un layout, y el reloj avisa 4 veces por segundo. */
it("el tiempo solo se escribe cuando cambia el segundo", async () => {
  let text = elapsed.textContent;
  const writes = vi.fn((v) => (text = v));
  Object.defineProperty(elapsed, "textContent", { get: () => text, set: writes });
  await fire("pointerdown", { clientX: 60 });
  await fire("pointermove", { clientX: 60.4 });
  await fire("pointermove", { clientX: 61 });
  expect(writes).not.toHaveBeenCalled();
  await fire("pointermove", { clientX: 62 });
  expect(writes).toHaveBeenCalledExactlyOnceWith("0:31");
});
