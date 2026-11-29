import { readdirSync, readFileSync } from "node:fs";
import { render } from "preact";
import renderToString from "preact-render-to-string";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SongRow } from "./rows.jsx";
import { normalizeLibrary } from "./library.js";
import BulkBar from "../app/BulkBar.jsx";
import { selection } from "../app/selection.js";

vi.mock("./ListenProvider.jsx", () => ({ useListen: () => ({ ctx: {}, model: {} }) }));

/* Sin jsdom: lo minimo que Preact toca para montar de verdad. */
class Node {
  constructor(nodeType, localName = "", data = "") {
    Object.assign(this, { nodeType, localName, data, childNodes: [], parentNode: null, attributes: [], attrs: {}, listeners: {}, dataset: {} });
    this.style = { setProperty() {} };
  }
  get firstChild() { return this.childNodes[0] || null; }
  get nextSibling() {
    const list = this.parentNode?.childNodes;
    return list?.[list.indexOf(this) + 1] || null;
  }
  get parentElement() { return this.parentNode; }
  insertBefore(node, ref) {
    node.parentNode?.removeChild(node);
    this.childNodes.splice(ref ? this.childNodes.indexOf(ref) : this.childNodes.length, 0, node);
    node.parentNode = this;
    return node;
  }
  appendChild(node) { return this.insertBefore(node, null); }
  removeChild(node) {
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
    return node;
  }
  setAttribute(name, value) {
    this.attrs[name] = String(value);
    if (name.startsWith("data-")) {
      this.dataset[name.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = String(value);
    }
  }
  removeAttribute(name) { delete this.attrs[name]; }
  addEventListener(type, fn) { this.listeners[type.toLowerCase()] = { type, fn }; }
  removeEventListener() {}
  /* Solo `[data-song-key]`, y solo entre descendientes, como el DOM. */
  querySelectorAll() {
    return this.childNodes.flatMap((n) => [
      ...("data-song-key" in n.attrs ? [n] : []),
      ...n.querySelectorAll(),
    ]);
  }
  get cls() { return this.className || this.attrs.class || ""; }
  all(cls) {
    const own = this.cls.split(" ").includes(cls) ? [this] : [];
    return own.concat(...this.childNodes.map((n) => n.all(cls)));
  }
}

const entries = normalizeLibrary(
  ["Aire", "Brisa", "Calma", "Duna", "Eco"].map((title) => ({
    key: `Banda/${title}.mp3`, kind: "audio", title, artist: "Banda", album: "Disco",
  }))
);

let root = null;

/* Cada fila en su caja, como en VirtualList: ninguna es hermana de otra. */
const mount = (shown = entries) =>
  act(() =>
    render(
      <div>
        {shown.map((e) => (
          <div key={e.key} className="vrow">
            <SongRow entry={e} list={entries} onPlay={() => {}} />
          </div>
        ))}
      </div>,
      root
    )
  );

const rows = () => root.all("srow");
const click = (i, mods = {}) => {
  const button = rows()[i].all("srow__main")[0];
  const { type, fn } = button.listeners.click;
  return act(() => fn.call(button, { type, currentTarget: button, detail: 1, preventDefault() {}, ...mods }));
};
const picked = () => selection.get().map((e) => e.title);
const marked = () => rows().map((r) => r.cls.split(" ").includes("is-selected"));
const ariaMarked = () => rows().map((r) => r.attrs["aria-selected"] === "true");

beforeEach(() => {
  vi.stubGlobal("document", {
    createElement: (name) => new Node(1, name),
    createElementNS: (_, name) => new Node(1, name),
    createTextNode: (text) => new Node(3, "", text),
    addEventListener() {},
    removeEventListener() {},
  });
  root = new Node(1, "div");
  selection.clear();
});

afterEach(() => {
  act(() => render(null, root));
  selection.clear();
  vi.unstubAllGlobals();
});

describe("seleccion con filas reales", () => {
  it("Mayus+clic toma el rango desde la ultima fila elegida, en los dos sentidos", () => {
    mount();
    click(1, { ctrlKey: true });
    click(3, { shiftKey: true });
    expect(picked()).toEqual(["Brisa", "Calma", "Duna"]);
    click(0, { shiftKey: true });
    expect(picked()).toEqual(["Aire", "Brisa"]);
  });

  it("el rango incluye las filas que la lista virtual no tiene montadas", () => {
    mount([entries[0], entries[4]]);
    click(0, { ctrlKey: true });
    click(1, { shiftKey: true });
    expect(picked()).toEqual(["Aire", "Brisa", "Calma", "Duna", "Eco"]);
  });

  it("sin fila previa, el primer Mayus+clic fija el inicio del rango", () => {
    mount();
    click(1, { shiftKey: true });
    expect(picked()).toEqual(["Brisa"]);
    click(3, { shiftKey: true });
    expect(picked()).toEqual(["Brisa", "Calma", "Duna"]);
  });

  it("marca las filas elegidas y quita la marca al limpiar", () => {
    mount();
    click(0, { ctrlKey: true });
    click(2, { ctrlKey: true });
    expect(marked()).toEqual([true, false, true, false, false]);
    expect(ariaMarked()).toEqual([true, false, true, false, false]);
    act(() => selection.clear());
    expect(marked()).toEqual(Array(5).fill(false));
    expect(ariaMarked()).toEqual(Array(5).fill(false));
  });

  it("una fila que se monta despues sale ya marcada", () => {
    act(() => selection.toggle(entries[2]));
    mount();
    expect(marked()).toEqual([false, false, true, false, false]);
  });
});

describe("estilos de la seleccion", () => {
  const src = new URL("../", import.meta.url);
  const sheets = readdirSync(src, { recursive: true })
    .map((f) => String(f).replace(/\\/g, "/"))
    .filter((f) => f.endsWith(".css"))
    .map((f) => [f, readFileSync(new URL(f, src), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")]);
  const stylesheetsOf = (cls) =>
    sheets.filter(([, css]) => new RegExp(`\\.${cls}(?![\\w-])`).test(css)).map(([f]) => f);

  it("la barra de acciones no comparte clases con otra hoja de estilos", () => {
    selection.toggle(entries[0]);
    const html = renderToString(<BulkBar />);
    const toolbar = html.match(/<div[^>]*role="toolbar"[^>]*>/)[0];
    const classes = toolbar.match(/class="([^"]*)"/)[1].split(" ");
    for (const cls of classes) expect([cls, stylesheetsOf(cls)]).toEqual([cls, ["app/desktop.css"]]);
  });

  /* La fila elegida gana al :hover de listen.css y home.css por especificidad
     (4 contra 3), sin depender del orden en que carguen los chunks. */
  it("la fila elegida tiene un fondo propio en cobalto", () => {
    const desktop = sheets.find(([f]) => f === "app/desktop.css")[1];
    expect(desktop).toMatch(
      /\.srow\.is-selected\[data-song-key\]\[aria-selected="true"\]\s*\{[^}]*background:\s*color-mix\(in srgb, var\(--action\)/
    );
  });
});
