/* Sin jsdom: lo minimo que Preact toca para montar de verdad en Node. */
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
  addEventListener(type, fn) { this.listeners[type.toLowerCase()] = { type, fn }; }
  removeEventListener() {}
  focus() {}
  get textContent() {
    return this.nodeType === 3 ? this.data : this.childNodes.map((n) => n.textContent).join("");
  }
  get cls() { return this.attrs.class || this.className || ""; }
  has(name) { return this.cls.split(" ").includes(name); }
  find(test) {
    const own = test(this) ? [this] : [];
    return own.concat(...this.childNodes.map((n) => n.find(test)));
  }
  tags(name) { return this.find((n) => n.localName === name); }
}

/* El documento y el nodo donde montar. */
export function fakeDom() {
  const body = new Node(1, "body");
  const document = {
    body,
    activeElement: body,
    createElement: (name) => new Node(1, name),
    createElementNS: (_ns, name) => new Node(1, name),
    createTextNode: (data) => new Node(3, "", String(data)),
    addEventListener() {},
    removeEventListener() {},
    removeEventListener() {},
  };
  const root = new Node(1, "div");
  body.appendChild(root);
  return { document, root };
}

/* Llama al manejador sin pasar por `disabled`: dos toques seguidos llegan antes
   de que se repinte, y el freno tiene que aguantarlos. */
export const tap = (node) => {
  const { type, fn } = node.listeners.click;
  fn.call(node, { type });
};

/* Una respuesta que el test suelta cuando quiere. */
export function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
