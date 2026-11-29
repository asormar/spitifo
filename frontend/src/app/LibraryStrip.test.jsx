import { render } from "preact";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import LibraryStrip from "./LibraryStrip.jsx";
import { libraryError } from "./libraryError.js";

/* Lo justo del DOM para que Preact monte la franja en Node. Como en el
   navegador, quitar el nodo con el foco lo manda a <body>. */
const fakeDocument = () => {
  const doc = {};
  const node = (localName, data) => ({
    localName,
    data,
    nodeType: localName ? 1 : 3,
    childNodes: [],
    attributes: [],
    parentNode: null,
    get firstChild() {
      return this.childNodes[0] || null;
    },
    get nextSibling() {
      const all = this.parentNode?.childNodes || [];
      return all[all.indexOf(this) + 1] || null;
    },
    contains(other) {
      return other === this || this.childNodes.some((c) => c.contains(other));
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
      if (child.contains(doc.activeElement)) doc.activeElement = doc.body;
      this.childNodes.splice(this.childNodes.indexOf(child), 1);
      child.parentNode = null;
    },
    setAttribute() {},
    removeAttribute() {},
    addEventListener() {},
    removeEventListener() {},
    focus() {
      doc.activeElement = this;
    },
  });
  doc.body = node("body");
  doc.screen = node("section");
  doc.activeElement = doc.body;
  doc.createElementNS = (_, name) => node(name);
  doc.createTextNode = (text) => node(undefined, text);
  doc.getElementById = (id) => (id === "main-content" ? doc.screen : null);
  return doc;
};

const find = (root, name) =>
  root.localName === name ? root : root.childNodes.reduce((hit, c) => hit || find(c, name), null);

const html = (props) => renderToStaticMarkup(<LibraryStrip {...props} />);

describe("region viva de la franja", () => {
  it("existe vacia y sin aspecto cuando no hay nada que decir", () => {
    expect(html({})).toBe('<div role="status" aria-live="polite"></div>');
  });

  it("el error entra en esa misma region", () => {
    const doc = fakeDocument();
    vi.stubGlobal("document", doc);
    render(<LibraryStrip />, doc.body);
    const region = doc.body.firstChild;
    render(<LibraryStrip error />, doc.body);
    expect(doc.body.firstChild).toBe(region);
    expect(find(region, "button")).not.toBeNull();
    render(null, doc.body);
    vi.unstubAllGlobals();
  });

  it("mientras escanea avisa sin boton", () => {
    const out = html({ pending: true });
    expect(out).toContain('class="lib-sync"');
    expect(out).toContain("Actualizando biblioteca…");
    expect(out).not.toContain("<button");
  });
});

describe("salida del error", () => {
  it("un fallo corriente ofrece reintentar", () => {
    const out = html({ error: true });
    expect(out).toContain("No se pudo cargar la biblioteca.");
    expect(out).toContain("Reintentar");
  });

  it("con la sesion de Drive caducada ofrece volver a conectar", () => {
    const out = html({ error: true, code: "reconnect_required" });
    expect(out).toContain("Tu sesión de Google Drive ha caducado.");
    expect(out).toContain("Volver a conectar");
    expect(out).not.toContain("Reintentar");
  });

  it("volver a conectar abre Ajustes en el almacenamiento", () => {
    const retry = vi.fn();
    const open = vi.fn();
    libraryError("reconnect_required", retry, open).run();
    expect(open).toHaveBeenCalledWith("storage");
    expect(retry).not.toHaveBeenCalled();
    libraryError(null, retry, open).run();
    expect(retry).toHaveBeenCalled();
  });
});

describe("foco al quitarse el boton", () => {
  let doc;
  beforeEach(() => {
    doc = fakeDocument();
    vi.stubGlobal("document", doc);
    render(<LibraryStrip error />, doc.body);
  });
  afterEach(() => {
    render(null, doc.body);
    vi.unstubAllGlobals();
  });

  it.each([
    ["la carga sale bien", {}],
    ["el reintento queda pendiente", { pending: true }],
  ])("si %s, pasa a la pantalla activa", (_, props) => {
    find(doc.body, "button").focus();
    render(<LibraryStrip {...props} />, doc.body);
    expect(doc.activeElement).toBe(doc.screen);
  });

  it("si estaba en otro sitio, no se mueve", () => {
    const field = doc.createElementNS(null, "input");
    field.focus();
    render(<LibraryStrip />, doc.body);
    expect(doc.activeElement).toBe(field);
  });

  it("si vuelve a fallar, se queda en el boton", () => {
    const button = find(doc.body, "button");
    button.focus();
    render(<LibraryStrip error code="reconnect_required" />, doc.body);
    expect(doc.activeElement).toBe(button);
  });
});
