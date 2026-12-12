import { render } from "preact";
import { act } from "preact/test-utils";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import LibraryStrip, { StripAnnounce } from "./LibraryStrip.jsx";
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
    listeners: {},
    classes: new Set(),
    style: {},
    offsetWidth: 10,
    offsetHeight: 20,
    get classList() {
      const set = this.classes;
      return { add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c) };
    },
    addEventListener(type, fn) {
      this.listeners[type] = fn;
    },
    removeEventListener(type) {
      delete this.listeners[type];
    },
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
    focus() {
      doc.activeElement = this;
    },
  });
  doc.body = node("body");
  doc.screen = node("section");
  doc.screens = { style: {}, offsetWidth: 0 };
  doc.activeElement = doc.body;
  doc.createElementNS = (_, name) => node(name);
  doc.createTextNode = (text) => node(undefined, text);
  doc.getElementById = (id) => (id === "main-content" ? doc.screen : null);
  doc.querySelector = (sel) => (sel === ".screens" ? doc.screens : null);
  return doc;
};

const find = (root, name) =>
  root.localName === name ? root : root.childNodes.reduce((hit, c) => hit || find(c, name), null);

const text = (root) =>
  root.localName === undefined ? root.data : root.childNodes.map(text).join("");

/* Preact guarda el handler real en `l` y deja en addEventListener solo su
   delegado; aqui se llama al primero, que es lo que haria el delegado. */
const click = (el) => {
  const type = Object.keys(el.l || {}).find((t) => t.toLowerCase().startsWith("click"));
  el.l[type]({ currentTarget: el, type: "Click" });
};

/* La carga se deja pendiente a mano: el estado «Cargando…» solo existe
   mientras la promesa no se resuelve. */
const deferred = () => {
  let finish;
  const promise = new Promise((r) => { finish = r; });
  return { promise, finish };
};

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

describe("reintento de la franja", () => {
  let doc;
  beforeEach(() => {
    vi.useFakeTimers();
    doc = fakeDocument();
    vi.stubGlobal("document", doc);
    vi.stubGlobal("getComputedStyle", () => ({ marginBottom: "12px" }));
  });
  afterEach(() => {
    render(null, doc.body);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("tras un reintento bueno dice «Biblioteca al día» y despues desaparece", async () => {
    const load = deferred();
    const retry = vi.fn(() => load.promise);
    await act(() => render(<LibraryStrip error onRetry={retry} />, doc.body));
    click(find(doc.body, "button"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(text(doc.body)).toContain("Cargando…");
    /* App ya ha limpiado el error: el texto propio de la franja manda. */
    await act(() => render(<LibraryStrip onRetry={retry} />, doc.body));
    expect(text(doc.body)).toContain("Cargando…");
    await act(async () => {
      load.finish(true);
      await Promise.resolve();
    });
    expect(text(doc.body)).toContain("Biblioteca al día");
    await act(() => vi.advanceTimersByTime(900));
    expect(text(doc.body)).toContain("Biblioteca al día");
    await act(() => vi.advanceTimersByTime(180));
    expect(text(doc.body)).toBe("");
    expect(doc.screens.style.transition).toBe("transform var(--t-move) var(--ease)");
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("con movimiento reducido no espera a animaciones que no corren", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const load = deferred();
    const retry = vi.fn(() => load.promise);
    await act(() => render(<LibraryStrip error onRetry={retry} />, doc.body));
    click(find(doc.body, "button"));
    await act(async () => {
      await Promise.resolve();
    });
    await act(() => render(<LibraryStrip onRetry={retry} />, doc.body));
    await act(async () => {
      load.finish(true);
      await Promise.resolve();
    });
    expect(text(doc.body)).toBe("");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("tras un reintento malo vuelve el error con el meneo", async () => {
    const load = deferred();
    const retry = vi.fn(() => load.promise);
    await act(() => render(<LibraryStrip error onRetry={retry} />, doc.body));
    const region = doc.body.firstChild;
    click(find(doc.body, "button"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(text(doc.body)).toContain("Cargando…");
    await act(async () => {
      load.finish(false);
      await Promise.resolve();
    });
    expect(text(doc.body)).toContain("No se pudo cargar la biblioteca.");
    expect(text(doc.body)).toContain("Reintentar");
    expect(region.classList.contains("nudge")).toBe(true);
  });
});

/* Con «Ahora suena» ampliada, <main> es inert y la region de la franja no se
   anuncia: otra, fuera de <main>, dice lo mismo sin pintar nada. */
describe("aviso con <main> inerte", () => {
  let doc;
  beforeEach(() => {
    doc = fakeDocument();
    vi.stubGlobal("document", doc);
  });
  afterEach(() => {
    render(null, doc.body);
    vi.unstubAllGlobals();
  });
  const said = () => text(doc.body);

  it("es una region viva y sin texto visible", () => {
    const out = renderToStaticMarkup(<StripAnnounce full={false} />);
    expect(out).toBe('<p role="status" aria-live="polite" class="sr-only"></p>');
  });

  it("con la vista ampliada dice lo que empieza a pasar", () => {
    render(<StripAnnounce full />, doc.body);
    const region = doc.body.firstChild;
    render(<StripAnnounce full pending />, doc.body);
    expect(doc.body.firstChild).toBe(region);
    expect(said()).toBe("Actualizando biblioteca…");
    render(<StripAnnounce full error />, doc.body);
    expect(said()).toBe("No se pudo cargar la biblioteca.");
    render(<StripAnnounce full error code="reconnect_required" />, doc.body);
    expect(said()).toBe("Tu sesión de Google Drive ha caducado.");
  });

  it("no repite lo que ya estaba al ampliarse (el aviso de siempre lo dijo)", () => {
    render(<StripAnnounce full={false} pending />, doc.body);
    render(<StripAnnounce full pending />, doc.body);
    expect(said()).toBe("");
  });

  it("con la vista cerrada calla: la franja de <main> habla sola", () => {
    render(<StripAnnounce full={false} error />, doc.body);
    expect(said()).toBe("");
  });

  it("App lo monta fuera de <main>", () => {
    const app = readFileSync(new URL("./App.jsx", import.meta.url), "utf8");
    const out = app.indexOf("</main>");
    const at = app.indexOf("<StripAnnounce");
    expect(at).toBeGreaterThan(out);
    expect(app).toContain("<StripAnnounce full={full}");
  });
});

describe("primer escaneo de una carpeta nueva (T85)", () => {
  const progress = { read: 1240, total: 5000 };

  it("dice cuantas canciones lleva, con barra fina y la frase de que ya se puede reproducir", () => {
    const out = html({ pending: true, progress });
    expect(out).toContain('class="lib-sync lib-sync--read"');
    expect(out).toContain("Leyendo tus canciones");
    expect(out).toContain("1.240 de 5.000");
    expect(out).toContain("Ya puedes reproducir. Los datos que faltan aparecen solos.");
    expect(out).toContain("lib-sync__bar");
    expect(out).toContain("width:24.8%");
    expect(out).not.toContain("Actualizando biblioteca…");
    expect(out).not.toContain("<button");
  });

  it("el contador queda fuera de la region viva para el lector", () => {
    const out = html({ pending: true, progress });
    expect(out).toContain('role="status" aria-live="polite"');
    expect(out).toContain('<span aria-hidden="true"> · 1.240 de 5.000</span>');
  });

  it("sin progreso sigue diciendo «Actualizando biblioteca…»", () => {
    const out = html({ pending: true });
    expect(out).toContain("Actualizando biblioteca…");
    expect(out).not.toContain("Leyendo tus canciones");
  });

  describe("al terminar", () => {
    let doc;
    beforeEach(() => {
      vi.useFakeTimers();
      doc = fakeDocument();
      vi.stubGlobal("document", doc);
    });
    afterEach(() => {
      render(null, doc.body);
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });

    it("dice «Biblioteca lista · 5.000 canciones» unos segundos y se va", async () => {
      await act(() => render(<LibraryStrip pending progress={progress} />, doc.body));
      expect(text(doc.body)).toContain("1.240 de 5.000");
      await act(() => render(<LibraryStrip progress={{ read: 5000, total: 5000 }} pending />, doc.body));
      await act(() => render(<LibraryStrip />, doc.body));
      expect(text(doc.body)).toBe("Biblioteca lista · 5.000 canciones");
      await act(() => vi.advanceTimersByTime(2400));
      expect(text(doc.body)).toBe("Biblioteca lista · 5.000 canciones");
      await act(() => vi.advanceTimersByTime(200));
      expect(text(doc.body)).toBe("");
      expect(vi.getTimerCount()).toBe(0);
    });

    it("una biblioteca que no paso por el primer escaneo no dice nada", async () => {
      await act(() => render(<LibraryStrip pending />, doc.body));
      await act(() => render(<LibraryStrip />, doc.body));
      expect(text(doc.body)).toBe("");
    });
  });
});
