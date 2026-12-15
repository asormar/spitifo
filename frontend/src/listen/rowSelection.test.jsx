import { readdirSync, readFileSync } from "node:fs";
import { render } from "preact";
import renderToString from "preact-render-to-string";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SongRow } from "./rows.jsx";
import { normalizeLibrary } from "./library.js";
import BulkBar from "../app/BulkBar.jsx";
import { escapeSelection, selection } from "../app/selection.js";
import HomeFeed from "./HomeFeed.jsx";
import SearchResults from "./SearchResults.jsx";
import LibraryHits from "../download/LibraryHits.jsx";

const fake = vi.hoisted(() => ({ ctx: {}, hits: null, top: [] }));
vi.mock("./ListenProvider.jsx", () => ({ useListen: () => ({ ctx: fake.ctx, model: {} }) }));
vi.mock("../download/useLibraryHits.js", () => ({ default: () => fake.hits }));
vi.mock("../shared/viewport.js", async (original) => ({ ...(await original()), usePc: () => true }));
vi.mock("./home.js", async (original) => ({ ...(await original()), topItems: () => fake.top }));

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
const bodyClasses = new Set();

/* Cada fila en su caja, como en VirtualList: ninguna es hermana de otra. */
const mount = (shown = entries, onPlay = () => {}) =>
  act(() =>
    render(
      <div>
        {shown.map((e) => (
          <div key={e.key} className="vrow">
            <SongRow entry={e} list={entries} onPlay={onPlay} />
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
/* El nombre del boton de la fila es lo que lee el lector. */
const announced = () =>
  rows().map((r) => r.all("srow__main")[0].attrs["aria-label"].endsWith(", seleccionada"));

beforeEach(() => {
  vi.stubGlobal("document", {
    createElement: (name) => new Node(1, name),
    createElementNS: (_, name) => new Node(1, name),
    createTextNode: (text) => new Node(3, "", text),
    addEventListener() {},
    removeEventListener() {},
    body: {
      classList: {
        toggle: (c, on) => (on ? bodyClasses.add(c) : bodyClasses.delete(c)),
        remove: (c) => bodyClasses.delete(c),
      },
    },
  });
  bodyClasses.clear();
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
    expect(announced()).toEqual([true, false, true, false, false]);
    act(() => selection.clear());
    expect(marked()).toEqual(Array(5).fill(false));
    expect(announced()).toEqual(Array(5).fill(false));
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
    /* selbar.css es de la propia barra: pinta la pastilla de dentro. */
    for (const cls of classes) {
      expect([cls, stylesheetsOf(cls).sort()]).toEqual([cls, ["app/desktop.css", "app/selbar.css"]]);
    }
  });

  /* La fila elegida gana al :hover de listen.css y home.css por especificidad
     (4 contra 3), sin depender del orden en que carguen los chunks. */
  it("la fila elegida tiene un fondo propio en cobalto", () => {
    const desktop = sheets.find(([f]) => f === "app/desktop.css")[1];
    expect(desktop).toMatch(
      /\.srow\.is-selected\.is-selected\[data-song-key\]\s*\{[^}]*background:\s*color-mix\(in srgb, var\(--action\)/
    );
  });
});

const srcDir = new URL("../", import.meta.url);
const read = (file) => readFileSync(new URL(file, srcDir), "utf8").replace(/\r\n/g, "\n");
const plain = (file) => read(file).replace(/\/\*[\s\S]*?\*\//g, "");
/* Declaraciones de la primera regla cuyo selector es exactamente `selector`. */
const rule = (css, selector) =>
  [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find((m) => m[1].trim() === selector)?.[2] ?? "";
const prop = (body, name) => body.match(new RegExp(`(?:^|[;\\s])${name}:\\s*([^;]+);`))?.[1].trim();

describe("la barra de seleccion no tapa lo que flota abajo", () => {
  const desktop = plain("app/desktop.css");
  const tokens = plain("shared/tokens.css");
  const token = (name) => parseFloat(tokens.match(new RegExp(`${name}:\\s*(\\d+)px`))[1]);
  /* Escritorio: sin barra inferior ni safe-area; --mini-h es el de shell.css. */
  const names = { "--nav-h": () => 0, "--mini-h": () => token("--app-mini-h"), "--queue-h": () => token("--row-h-pc") };
  const px = (value) => {
    const expr = value
      .replace(/env\([^)]*\)/g, "0px")
      .replace(/var\((--[\w-]+)\)/g, (_, v) => `${(names[v] ?? (() => token(v)))()}px`)
      .replace(/calc/g, "")
      .replace(/max/g, "Math.max")
      .replace(/px/g, "");
    return Function(`return ${expr}`)();
  };
  const bottom = (selector) => {
    const value = prop(rule(desktop, selector), "bottom");
    return value ? px(value) : null;
  };

  it("queda por encima del reproductor", () => {
    const dock = [...plain("player/player.css").matchAll(/\n\.dock \{([^}]*)\}/g)]
      .map((m) => m[1])
      .find((body) => /height:/.test(body));
    const top = px(prop(dock, "bottom")) + parseFloat(prop(dock, "height"));
    expect(top).toBe(100);
    expect(bottom("body.has-mini .selbar")).toBeGreaterThanOrEqual(top + 8);
  });

  it("queda por encima de la pildora de descargas, con y sin reproductor", () => {
    const pill = (selector) => px(prop(rule(plain("download/queuePill.css"), selector), "bottom"));
    const tall = 44; /* min-height de .qpike */
    expect(bottom("body.has-queue .selbar")).toBeGreaterThanOrEqual(
      pill(".qpike") + tall);
    expect(bottom("body.has-queue.has-mini .selbar")).toBeGreaterThanOrEqual(pill("body.has-mini .qpike") + tall);
  });

  /* La cascada, a mano: gana la especificidad y, a igualdad, la que va despues
     (`files` en orden de carga). Solo `.caja` y `body.x.y .caja`. */
  const winner = (files, cls, body, name) => {
    let best = { weight: -1, value: null };
    for (const file of files) {
      for (const [, selectors, decls] of plain(file).matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const value = prop(decls, name);
        if (!value) continue;
        for (const selector of selectors.split(",").map((x) => x.trim())) {
          const m = selector.match(/^(?:body((?:\.[\w-]+)+) )?\.([\w-]+)$/);
          if (!m || m[2] !== cls) continue;
          const need = m[1]?.slice(1).split(".") ?? [];
          if (!need.every((c) => body.includes(c))) continue;
          if (need.length >= best.weight) best = { weight: need.length, value };
        }
      }
    }
    return best.value;
  };

  const states = [[], ["has-mini"], ["has-queue"], ["has-queue", "has-mini"]];

  it.each([
    ["lnotice", ["listen/listen.css", "app/shell.css", "download/queuePill.css", "app/desktop.css"]],
    ["stream-note", ["player/streamErrors.css", "app/desktop.css"]],
  ])("los avisos (.%s) quedan por encima de la barra abierta", (cls, files) => {
    names["--selbar-h"] = () => px(prop(rule(desktop, ":root"), "--selbar-h"));
    for (const state of states) {
      const body = [...state, "has-sel"];
      const bar = (name) => px(winner(["app/desktop.css"], "selbar", body, name));
      const barTop = bar("bottom") + bar("height");
      const lift = winner(files, cls, body, "translate");
      const up = lift ? -px(lift.replace(/^0 /, "")) : 0;
      const low = px(winner(files, cls, body, "bottom")) + up;
      expect(low, `${cls} con body ${body.join(" ")}`).toBeGreaterThanOrEqual(barTop + 8);
    }
  });

  it("sin seleccion los avisos no se mueven", () => {
    for (const cls of ["lnotice", "stream-note"]) {
      for (const state of states) expect(winner(["app/desktop.css"], cls, state, "translate")).toBeNull();
    }
  });

  it("la barra abierta marca body.has-sel y la quita al cerrarse o desmontarse", () => {
    act(() => render(<BulkBar view="library" />, root));
    expect(bodyClasses.has("has-sel")).toBe(false);
    act(() => selection.toggle(entries[0]));
    expect(bodyClasses.has("has-sel")).toBe(true);
    act(() => selection.clear());
    expect(bodyClasses.has("has-sel")).toBe(false);
    act(() => selection.toggle(entries[0]));
    act(() => render(null, root));
    expect(bodyClasses.has("has-sel")).toBe(false);
  });
});

describe("la seleccion se borra al navegar y con Escape", () => {
  const bar = (view) => act(() => render(<BulkBar view={view} />, root));

  it.each([
    ["otra pestana", "library", "home"],
    ["otra pagina", "library", "library/album:1"],
    ["atras", "home/album:1", "home"],
  ])("%s", (_, from, to) => {
    bar(from);
    act(() => selection.toggle(entries[0]));
    bar(from);
    expect(picked()).toEqual(["Aire"]);
    bar(to);
    expect(picked()).toEqual([]);
  });

  const esc = (more = {}) => ({ key: "Escape", defaultPrevented: false, ...more });

  it("Escape limpia la seleccion y se queda la tecla", () => {
    selection.toggle(entries[0]);
    expect(escapeSelection(esc(), [{ type: "album", id: "1" }])).toBe(true);
    expect(picked()).toEqual([]);
    expect(escapeSelection(esc(), [])).toBe(false);
  });

  it("tambien en la busqueda de la biblioteca", () => {
    selection.toggle(entries[0]);
    expect(escapeSelection(esc(), [{ type: "search" }])).toBe(true);
  });

  it("un menu abierto o una tecla ya usada van primero", () => {
    selection.toggle(entries[0]);
    expect(escapeSelection(esc(), [{ type: "menu" }])).toBe(false);
    expect(escapeSelection(esc({ defaultPrevented: true }), [])).toBe(false);
    expect(picked()).toEqual(["Aire"]);
  });

  it("App pasa la vista a la barra y consulta Escape antes de volver atras", () => {
    const app = read("app/App.jsx");
    /* La barra llega por ShellExtras (fuera del chunk de entrada, R65). */
    expect(app).toMatch(/<ShellExtras view=\{viewId\}/);
    expect(read("app/ShellExtras.jsx")).toContain("<BulkBar view={view} />");
    expect(app).toMatch(/if \(escapeNp\(\)\) return;\s*if \(escapeSelection\(e, nav\.getStack\(\)\)\) return;/);
  });
});

describe("el rango solo cuenta las filas visibles de su lista", () => {
  const mountLists = (lists) =>
    act(() =>
      render(
        <div>
          {lists.flatMap(({ from, list, visible }) =>
            (visible || list).map((e) => (
              <SongRow key={`${from}:${e.key}`} entry={e} list={list} visible={visible} from={from} onPlay={() => {}} />
            ))
          )}
        </div>,
        root
      )
    );

  it("una fila oculta no sirve de inicio ni entra en el rango", () => {
    selection.toggle(entries[4]);
    mountLists([{ from: "a", list: entries, visible: entries.slice(0, 3) }]);
    click(1, { shiftKey: true });
    expect(picked()).toEqual(["Brisa"]);
  });

  it("un inicio fijado en otra lista no sirve", () => {
    mountLists([{ from: "a", list: entries.slice(0, 2) }, { from: "b", list: entries }]);
    click(0, { ctrlKey: true });
    click(5, { shiftKey: true });
    expect(picked()).toEqual(["Duna"]);
    click(6, { shiftKey: true });
    expect(picked()).toEqual(["Duna", "Eco"]);
  });

  const many = normalizeLibrary(
    Array.from({ length: 12 }, (_, i) => ({ key: `B/${i}.mp3`, kind: "audio", title: `T${i}`, artist: "B", album: "D" }))
  );
  const songCalls = () => {
    const calls = [];
    fake.ctx = { song: (entry, list, extra) => (calls.push({ entry, list, extra }), null) };
    return calls;
  };
  const trimmed = (calls, shown) => {
    expect(calls).toHaveLength(shown);
    for (const c of calls) {
      expect(c.extra.visible?.map((e) => e.key)).toEqual(calls.map((x) => x.entry.key));
      expect(c.extra.visible).toBe(calls[0].extra.visible);
      /* La cola sigue recibiendo la lista entera. */
      expect(c.list).toHaveLength(12);
    }
  };

  it("En tu biblioteca (4)", () => {
    const calls = songCalls();
    fake.hits = { q: "t", songs: many };
    renderToString(<LibraryHits active />);
    trimmed(calls, 4);
  });

  it("resultados de la biblioteca (5)", () => {
    const calls = songCalls();
    const r = { songs: many, artists: [], albums: [], lists: [] };
    renderToString(<SearchResults r={r} query="t" byKey={new Map()} ctx={fake.ctx} />);
    trimmed(calls, 5);
  });

  it("Lo que mas escuchas (5)", () => {
    const calls = songCalls();
    fake.top = many.map((entry) => ({ entry, plays: 2 }));
    const index = { entries: [], artists: [], albums: [] };
    renderToString(<HomeFeed index={index} byKey={new Map()} lists={[]} ctx={fake.ctx} />);
    fake.top = [];
    trimmed(calls, 5);
  });
});

describe("inicio del rango y teclas", () => {
  it("limpiar sin nada elegido tambien olvida el inicio", () => {
    mount();
    click(0, { ctrlKey: true });
    click(0, { ctrlKey: true });
    act(() => selection.clear());
    click(4, { shiftKey: true });
    expect(picked()).toEqual(["Eco"]);
  });

  it("Ctrl+Mayus+clic suma el rango a lo elegido", () => {
    mount();
    click(0, { ctrlKey: true });
    click(2, { ctrlKey: true });
    click(4, { ctrlKey: true, shiftKey: true });
    expect(picked()).toEqual(["Aire", "Calma", "Duna", "Eco"]);
    click(3, { metaKey: true, shiftKey: true });
    expect(picked()).toEqual(["Aire", "Calma", "Duna", "Eco"]);
  });

  it("10.000 filas: el rango entero cuesta una pasada", () => {
    let reads = 0;
    const list = Array.from({ length: 10000 }, (_, i) => ({
      get key() {
        reads++;
        return `k${i}`;
      },
    }));
    selection.toggle(list[0]);
    reads = 0;
    const t = performance.now();
    selection.range(list, "k9999");
    const ms = performance.now() - t;
    process.stdout.write(`rango de 10.000 filas: ${ms.toFixed(1)} ms, ${reads} lecturas de clave\n`);
    expect(selection.get()).toHaveLength(10000);
    expect(reads).toBeLessThanOrEqual(5 * list.length);
    expect(ms).toBeLessThan(150);
  });
});

describe("doble clic en una fila", () => {
  const dblclick = (i, mods = {}) => {
    const row = rows()[i];
    const { type, fn } = row.listeners.dblclick;
    return act(() => fn.call(row, { type, currentTarget: row, preventDefault() {}, ...mods }));
  };

  it("sin teclas reproduce la fila", () => {
    const onPlay = vi.fn();
    mount(entries, onPlay);
    dblclick(1);
    expect(onPlay).toHaveBeenCalledTimes(1);
  });

  it.each(["ctrlKey", "metaKey", "shiftKey"])("con %s no reproduce ni sustituye la cola", (mod) => {
    const onPlay = vi.fn();
    mount(entries, onPlay);
    click(1, { [mod]: true });
    click(1, { [mod]: true, detail: 2 });
    dblclick(1, { [mod]: true });
    expect(onPlay).not.toHaveBeenCalled();
  });
});

describe("la barra: lector, comentario y animacion", () => {
  const bar = () => act(() => render(<BulkBar view="library" />, root));

  it("no usa aria-selected en una fila sin rol", () => {
    mount();
    click(0, { ctrlKey: true });
    expect(rows()[0].attrs["aria-selected"]).toBeUndefined();
  });

  it("anuncia cuantas hay en una region que no se desmonta", () => {
    const status = () => root.childNodes.find((n) => n.attrs.role === "status");
    const text = (n) => n.data || n.childNodes.map(text).join("");
    bar();
    const region = status();
    expect(region).toBeDefined();
    expect(text(region)).toBe("");
    act(() => selection.toggle(entries[0]));
    expect(status()).toBe(region);
    expect(text(region)).toBe("1 seleccionada");
  });

  it("sigue montada al cerrarse, para que la salida se anime", () => {
    bar();
    const el = root.all("selbar")[0];
    expect(el?.attrs["data-state"]).toBe("closed");
    act(() => selection.toggle(entries[0]));
    expect(el.attrs["data-state"]).toBe("open");
    act(() => selection.clear());
    expect(root.all("selbar")[0]).toBe(el);
    expect(el.attrs["data-state"]).toBe("closed");
  });

  it("entra y sale con transicion, y sin ella con movimiento reducido", () => {
    const css = plain("app/desktop.css");
    const closed = rule(css, ".selbar");
    const open = rule(css, '.selbar[data-state="open"]');
    expect(closed.match(/translate:\s*-50%/g)).toHaveLength(1);
    expect(prop(closed, "opacity")).toBe("0");
    expect(prop(closed, "visibility")).toBe("hidden");
    expect(prop(closed, "translate")).toBe("-50% var(--sp-3)");
    expect(prop(open, "opacity")).toBe("1");
    expect(prop(open, "translate")).toBe("-50% 0");
    const reduced = css.slice(css.indexOf("prefers-reduced-motion"));
    expect(reduced).toMatch(/\.selbar,\s*\.selbar\[data-state="open"\],[^{]*\{\s*transition:\s*none/);
    expect(reduced).toMatch(/\.lnotice,\s*\.stream-note,[^{]*\{\s*transition:\s*none/);
  });

  it("la cabecera describe las acciones que hay", () => {
    const code = read("app/BulkBar.jsx");
    expect(code).not.toMatch(/quitar\s+de\s+la\s+biblioteca/i);
    expect(code).not.toContain("confirmacion");
  });
});

/* M2: con «Seleccionar» encendido, tocar la fila marca; nunca reproduce. */
describe("modo de seleccion", () => {
  const onRow = (i, more) => {
    const { type, fn } = rows()[i].listeners.click;
    return act(() => fn.call(rows()[i], { type, target: { closest: () => null }, ...more }));
  };

  it("tocar el nombre o el hueco de la fila alterna y no reproduce", () => {
    const onPlay = vi.fn();
    mount(entries, onPlay);
    act(() => selection.start());
    click(1);
    onRow(3);
    expect(picked()).toEqual(["Brisa", "Duna"]);
    click(1);
    expect(picked()).toEqual(["Duna"]);
    const twice = rows()[0].listeners.dblclick;
    act(() => twice.fn.call(rows()[0], { type: twice.type }));
    expect(onPlay).not.toHaveBeenCalled();
    act(() => selection.clear());
    click(1);
    expect(onPlay).toHaveBeenCalledTimes(1);
  });

  it("la casilla y Ctrl+clic son la misma seleccion", () => {
    mount();
    click(2, { ctrlKey: true });
    act(() => selection.start());
    const boxes = rows().map((r) => r.all("srow__sel")[0].childNodes[0]);
    expect(boxes.map((b) => "checked" in b.attrs || Boolean(b.checked))).toEqual([false, false, true, false, false]);
  });

  /* M3: arrastrar una elegida las lleva a todas, en el orden de la lista. */
  it("arrastrar una fila elegida lleva todas; una sin elegir, solo ella", () => {
    mount();
    click(3, { ctrlKey: true });
    click(0, { ctrlKey: true });
    const drag = (i) => {
      const setData = vi.fn();
      const { type, fn } = rows()[i].listeners.dragstart;
      fn.call(rows()[i], { type, dataTransfer: { setData } });
      return JSON.parse(setData.mock.calls[0][1]).keys;
    };
    expect(drag(3)).toEqual([entries[0].key, entries[3].key]);
    expect(drag(1)).toEqual([entries[1].key]);
  });

  it("arrastrar una selección mixta deja fuera los resultados sin guardar", () => {
    mount();
    click(0, { ctrlKey: true });
    act(() => selection.toggle({ key: "r:itunes1", result: { source_id: "1" }, title: "Resultado" }));
    const drag = (i) => {
      const setData = vi.fn();
      const { type, fn } = rows()[i].listeners.dragstart;
      fn.call(rows()[i], { type, dataTransfer: { setData } });
      return JSON.parse(setData.mock.calls[0][1]).keys;
    };
    /* Solo la de biblioteca viaja: la `r:` no es una clave de lista. */
    expect(drag(0)).toEqual([entries[0].key]);
    /* Una fila sin elegir sigue llevándose solo ella. */
    expect(drag(2)).toEqual([entries[2].key]);
  });
});

/* F7: en el telefono «En este dispositivo» es solo su icono, con o sin
   pastilla; el texto queda para los lectores de pantalla. */
describe("fila descargada en el telefono", () => {
  const file = { key: "Banda/Faro.mp3", kind: "audio", title: "Faro", artist: "Banda", album: "Disco" };
  const [plain] = normalizeLibrary([file]);
  const [flaggedEntry] = normalizeLibrary([{ ...file, verdict: "partial", meta_src: "itunes", file_src: "youtube" }]);
  const html = (props) => renderToString(<SongRow list={[]} onPlay={() => {}} {...props} />);

  it("con y sin pastilla, el texto va solo para lectores de pantalla", () => {
    for (const entry of [plain, flaggedEntry]) {
      const out = html({ entry });
      expect(out).toContain('<span class="sr-only">En este dispositivo</span>');
      expect(out.replace('<span class="sr-only">En este dispositivo</span>', "")).not.toContain("En este dispositivo");
      expect(out).toContain("Banda");
    }
    expect(html({ entry: flaggedEntry })).toMatch(/class="vb vb--/);
  });

  it("en la tabla de PC se lee entero", () => {
    const out = html({ entry: plain, table: "alb", num: 1, sub: "" });
    expect(out).toContain("En este dispositivo");
    expect(out).not.toContain('<span class="sr-only">En este dispositivo</span>');
  });
});
