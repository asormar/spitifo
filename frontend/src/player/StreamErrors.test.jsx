import { render } from "preact";
import { act } from "preact/test-utils";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/* El motor escucha `online` al importarse: la ventana tiene que existir antes. */
const net = vi.hoisted(() => {
  globalThis.window = new EventTarget();
  return { onLine: true };
});

import StreamErrors from "./StreamErrors.jsx";
import { engine } from "./engine.js";

/* Cada asignacion de `src` es una peticion nueva al backend. */
const requests = [];
let element;
class FakeAudio {
  constructor() {
    element = this;
    this.paused = true;
    this.currentTime = 0;
    this.on = {};
  }
  set src(url) {
    requests.push(url);
  }
  addEventListener(name, fn) {
    (this.on[name] ||= []).push(fn);
  }
  fire(name) {
    this.on[name]?.forEach((fn) => fn());
  }
  play() {
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
    this.fire("pause");
  }
  load() {}
}

/* Lo justo del DOM para que Preact monte el aviso en Node. */
const fakeDocument = () => {
  const node = (localName, data) => ({
    localName,
    data,
    nodeType: localName ? 1 : 3,
    childNodes: [],
    attributes: [],
    style: {},
    parentNode: null,
    get firstChild() {
      return this.childNodes[0] || null;
    },
    get nextSibling() {
      const all = this.parentNode?.childNodes || [];
      return all[all.indexOf(this) + 1] || null;
    },
    insertBefore(child, before) {
      child.parentNode?.removeChild(child);
      const at = before ? this.childNodes.indexOf(before) : this.childNodes.length;
      this.childNodes.splice(at, 0, child);
      child.parentNode = this;
      return child;
    },
    appendChild(child) {
      return this.insertBefore(child, null);
    },
    removeChild(child) {
      this.childNodes.splice(this.childNodes.indexOf(child), 1);
      child.parentNode = null;
    },
    setAttribute() {},
    removeAttribute() {},
    addEventListener() {},
    removeEventListener() {},
  });
  const doc = { body: node("body") };
  doc.createElementNS = (_, name) => node(name);
  doc.createTextNode = (text) => node(undefined, text);
  return doc;
};

const text = (n) => (n.localName ? n.childNodes.map(text).join("") : String(n.data));

const stream = (key) => ({ key, src: `/api/stream?url=${key}`, title: key, kind: "stream" });
const tick = () => act(() => new Promise((r) => setTimeout(r, 5)));

describe("un stream fallido se reintenta solo (R34)", () => {
  let doc;
  beforeAll(async () => {
    doc = fakeDocument();
    vi.stubGlobal("document", doc);
    vi.stubGlobal("Audio", FakeAudio);
    vi.stubGlobal("navigator", net);
    /* Un fallo con red pregunta /api/net (X60): aqui siempre hay internet. */
    vi.stubGlobal("fetch", () => Promise.resolve({ json: () => Promise.resolve({ online: true }) }));
    await act(() => render(<StreamErrors />, doc.body));
  });
  afterAll(async () => {
    await act(() => render(null, doc.body));
    vi.unstubAllGlobals();
  });
  afterEach(() => {
    net.onLine = true;
    requests.length = 0;
  });

  const start = async (track, queue) => {
    await act(() => engine.play(track, { queue }));
    await act(() => element.fire("playing"));
    requests.length = 0;
  };
  const fail = () => act(() => element.fire("error"));

  it("un reintento en la misma posicion y no mas; luego queda «Reintentar»", async () => {
    const A = stream("a");
    await start(A);
    element.currentTime = 42;
    await act(() => element.fire("timeupdate"));
    await fail();
    await tick();
    expect(requests).toEqual([A.src]);
    expect(element.currentTime).toBe(42);
    expect(engine.getState().failed).toBe(false);

    /* Ni aunque llegue a sonar un momento antes de volver a caer. */
    await act(() => element.fire("playing"));
    await fail();
    await tick();
    expect(requests).toEqual([A.src]);
    expect(engine.getState().failed).toBe(true);
    expect(text(doc.body)).toContain("Reintentar");
  });

  it("con el reintento pendiente no anuncia el fallo", async () => {
    await start(stream("i"));
    await fail();
    expect(engine.getState().failed).toBe(true);
    expect(text(doc.body)).not.toContain("No se pudo");
    await tick();
    expect(text(doc.body)).not.toContain("No se pudo");

    await fail();
    expect(text(doc.body)).toContain("No se pudo");
  });

  it("cada pista tiene su propio reintento", async () => {
    const B = stream("b");
    await start(B);
    await fail();
    await tick();
    expect(requests).toEqual([B.src]);
  });

  /* X60: navigator.onLine en true sin internet. El fallo pregunta al backend
     y, si no hay red, el aviso es el de «Sin conexión» y no se reintenta. */
  it("sin internet con navigator.onLine en true: aviso de sin conexión", async () => {
    let online = false;
    const nets = [];
    vi.stubGlobal("fetch", (url) => {
      nets.push(url);
      return Promise.resolve({ json: () => Promise.resolve({ online }) });
    });
    await start(stream("x"));
    await act(() => engine.pause());
    await fail();
    await tick();
    expect(nets).toEqual(["/api/net"]);
    expect(text(doc.body)).toContain("Sin conexión. «x» no está descargada.");
    expect(requests).toEqual([]);

    /* Vuelve la red: el aviso vuelve a ofrecer «Reintentar». */
    online = true;
    await act(() => window.dispatchEvent(new Event("online")));
    await tick();
    expect(nets).toHaveLength(2);
    expect(text(doc.body)).toContain("Reintentar");
  });

  it("sin red no reintenta: espera a que vuelva, y ese es el unico", async () => {
    const C = stream("c");
    await start(C);
    net.onLine = false;
    await fail();
    await tick();
    expect(requests).toEqual([]);

    net.onLine = true;
    await act(() => window.dispatchEvent(new Event("online")));
    await tick();
    expect(requests).toEqual([C.src]);

    await fail();
    await tick();
    expect(requests).toEqual([C.src]);
  });

  /* Comportamiento previo conocido: al volver la red, el motor recarga tambien
     una pista que fallo en pausa. Aqui no se exige; solo que el reintento
     automatico no le sume otra peticion. */
  it("fallo en pausa y sin red: el reintento automatico no suma peticiones", async () => {
    const H = stream("h");
    await start(H);
    await act(() => engine.pause());
    net.onLine = false;
    await fail();
    net.onLine = true;
    await act(() => window.dispatchEvent(new Event("online")));
    const byEngine = requests.length;
    await fail();
    await tick();
    expect(requests.length).toBe(byEngine);
  });

  it("con la pista cambiada no reintenta la anterior", async () => {
    const D = stream("d");
    const E = stream("e");
    await start(D, [D, E]);
    await act(() => {
      element.fire("error");
      engine.next();
    });
    await tick();
    expect(requests).toEqual([E.src]);
  });

  it("en pausa no arranca a sonar solo", async () => {
    await start(stream("f"));
    await act(() => engine.pause());
    await fail();
    await tick();
    expect(requests).toEqual([]);
  });

  it("un archivo de la biblioteca no entra en este reintento", async () => {
    await start({ key: "g", src: "/audio/g", title: "g", kind: "library" });
    await fail();
    await tick();
    expect(requests).toEqual([]);
  });
});
