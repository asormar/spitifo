import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import QueueRow from "./QueueRow.jsx";

/* DOM mínimo para Preact en Node (sin jsdom), con classList sobre el mismo
   Set que la clase que escribe Preact. */
const doc = () => {
  const d = {};
  const node = (localName, data) => ({
    localName,
    data,
    nodeType: localName ? 1 : 3,
    childNodes: [],
    parentNode: null,
    listeners: {},
    attrs: {},
    style: {},
    classes: new Set(),
    offsetWidth: 10,
    get className() { return [...this.classes].join(" "); },
    set className(v) { this.classes = new Set(String(v ?? "").split(/\s+/).filter(Boolean)); },
    get classList() {
      const set = this.classes;
      return { add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c) };
    },
    addEventListener(type, fn) { this.listeners[type] = fn; },
    removeEventListener(type) { delete this.listeners[type]; },
    get firstChild() { return this.childNodes[0] || null; },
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
    appendChild(child) { return this.insertBefore(child, null); },
    removeChild(child) {
      this.childNodes.splice(this.childNodes.indexOf(child), 1);
      child.parentNode = null;
      return child;
    },
    setAttribute(name, value) {
      this.attrs[name] = String(value);
      if (name === "class") this.className = value;
    },
    removeAttribute(name) { delete this.attrs[name]; },
    focus() {},
  });
  d.body = node("body");
  d.createElementNS = (_, name) => node(name);
  d.createTextNode = (text) => node(undefined, text);
  return d;
};

const find = (root, name) =>
  root.localName === name ? root : root.childNodes.reduce((hit, c) => hit || find(c, name), null);
const all = (root, name) => [
  ...(root.localName === name ? [root] : []),
  ...root.childNodes.flatMap((c) => all(c, name)),
];
const text = (root) => (root.localName === undefined ? root.data : root.childNodes.map(text).join(""));
/* Preact guarda el handler en `l` y deja en addEventListener solo el delegado. */
const click = (el) => {
  const handlers = el.l || el.listeners;
  const type = Object.keys(handlers).find((t) => t.toLowerCase().startsWith("click"));
  handlers[type]({ currentTarget: el, type: "Click" });
};

const item = (extra = {}) => ({
  id: "7", title: "Canción 7", status: "error", progress: 40,
  error: "ERROR: [youtube] Video unavailable", ...extra,
});

let d;
let onRetry;
let onImportCookies;

const mount = async (it) => {
  await act(() => render(
    <QueueRow item={it} offline={false} onRetry={onRetry} onImportCookies={onImportCookies} />,
    d.body
  ));
  return d.body.firstChild;
};

beforeEach(() => {
  d = doc();
  vi.stubGlobal("document", d);
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  onRetry = vi.fn();
  onImportCookies = vi.fn();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("R05: el error vive en la fila de la cola", () => {
  it("un fallo genérico tiñe la fila, dice el motivo en español y ofrece reintentar", async () => {
    const row = await mount(item());
    expect(row.classList.contains("err")).toBe(true);
    expect(text(row)).toContain("No se pudo descargar esta canción. Vuelve a intentarlo.");
    expect(text(row)).not.toContain("Video unavailable");
    const buttons = all(row, "button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0].attrs["aria-label"]).toBe("Reintentar Canción 7");
  });

  it("el muro de YouTube acorta el motivo y ofrece importar cookies", async () => {
    const row = await mount(item({ error_code: "youtube_bot_check", error: "bot check" }));
    expect(text(row)).toContain("YouTube pide comprobar que no eres un robot.");
    expect(text(row)).not.toContain("Importa tus cookies.");
    expect(text(row)).toContain("Importar cookies");
    click(all(row, "button")[0]);
    expect(onImportCookies).toHaveBeenCalledTimes(1);
  });

  it("el vídeo retirado no ofrece ningún botón", async () => {
    const row = await mount(item({ error_code: "unavailable" }));
    expect(text(row)).toContain("Este vídeo ya no está disponible.");
    expect(all(row, "button")).toHaveLength(0);
  });

  it("un fallo permanente que no es un vídeo retirado (sin red) sí ofrece reintentar", async () => {
    const row = await mount(item({ error_code: "permanent", error: "getaddrinfo failed" }));
    expect(text(row)).toContain("No se pudo descargar esta canción. Vuelve a intentarlo.");
    expect(all(row, "button")).toHaveLength(1);
  });

  it("reintentar vuelve a «Bajando…» y, si sale bien, la fila queda en verde con «Descargada»", async () => {
    let row = await mount(item());
    click(all(row, "button")[0]);
    expect(onRetry).toHaveBeenCalledWith("7");
    await act(async () => { await Promise.resolve(); });
    expect(text(row)).toContain("Bajando…");
    expect(row.classList.contains("err")).toBe(false);

    await mount({ ...item(), status: "downloading", progress: 10 });
    await mount({ ...item(), status: "done", progress: 100 });
    expect(row.classList.contains("ok")).toBe(true);
    expect(text(row)).toContain("Descargada");
    expect(all(row, "svg").length).toBeGreaterThan(0);
  });

  it("si el reintento vuelve a fallar la fila se menea", async () => {
    let row = await mount(item());
    click(all(row, "button")[0]);
    await act(async () => { await Promise.resolve(); });
    await mount({ ...item(), status: "downloading", progress: 10 });
    await mount({ ...item(), status: "error", error_code: "transient" });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(row.classList.contains("err")).toBe(true);
    expect(row.classList.contains("nudge")).toBe(true);
  });
});
