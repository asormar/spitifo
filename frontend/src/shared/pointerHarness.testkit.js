/* ---------------------------------------------------------------------------
   PUNTEROS SIN JSDOM

   Nodos con eventos, clases y captura de puntero: lo justo para montar un
   componente de Preact en Node y soltar punteros sobre sus elementos. Un
   evento sin manejador no hace nada, como en el navegador.
   ------------------------------------------------------------------------- */

export class Node {
  constructor(nodeType, localName = "", data = "") {
    Object.assign(this, { nodeType, localName, data, childNodes: [], parentNode: null, attributes: [], attrs: {}, on: {} });
    this.style = { setProperty() {} };
    this.captured = [];
    /* Como en el navegador: con `onxxx` en el nodo, Preact registra el evento
       en minusculas (`pointercancel`), y asi `e.type` es el de verdad. */
    for (const t of ["pointerdown", "pointermove", "pointerup", "pointercancel", "lostpointercapture"]) this[`on${t}`] = null;
    this.clientHeight = 400;
    const classes = new Set();
    this.classList = {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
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
  setPointerCapture(id) { this.captured.push(id); }
  getBoundingClientRect() { return { left: 0, top: 0, bottom: 0, width: 200 }; }
  focus() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }
  find(test) {
    const own = test(this) ? [this] : [];
    return own.concat(...this.childNodes.map((n) => n.find(test)));
  }
}

/* El documento de mentira. `body` y `documentElement` son nodos de verdad. */
export function fakeDocument() {
  const body = new Node(1, "body");
  return {
    body,
    documentElement: new Node(1, "html"),
    activeElement: body,
    createElement: (name) => new Node(1, name),
    createElementNS: (_ns, name) => new Node(1, name),
    createTextNode: (data) => new Node(3, "", String(data)),
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  };
}

/* Lanza un evento al manejador que el nodo tenga para `name` (sin importar
   las mayusculas). */
export const fireOn = (node, name, props = {}) => {
  const type = Object.keys(node.on).find((t) => t.toLowerCase() === name);
  if (!type) return undefined;
  const e = { type, target: node, currentTarget: node, pointerId: 1, preventDefault() {}, stopPropagation() {}, ...props };
  node.on[type].call(node, e);
  return e;
};

export const hasClass = (node, name) => String(node.attrs.class ?? node.className ?? "").split(" ").includes(name);
export const byClass = (root, name) => root.find((n) => hasClass(n, name))[0];
