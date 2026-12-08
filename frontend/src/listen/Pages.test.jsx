import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AllPage, LibraryPage } from "./Pages.jsx";
import { SongRow } from "./rows.jsx";
import { NEW_LIST_VIEW, openNewList } from "./newList.js";
import { normalizeLibrary } from "./library.js";
import { buildIndex } from "./home.js";
import renderToString from "preact-render-to-string";
import ListenProvider, { loadSongRow, useListen } from "./ListenProvider.jsx";
import { ROW_H_PC, ROW_H_PHONE } from "./VirtualList.jsx";

vi.mock("../player/engine.js", async (original) => ({ ...(await original()), prefetchKey() {} }));

const fake = vi.hoisted(() => ({ pc: false, top: [], painted: [] }));
vi.mock("../shared/viewport.js", async (original) => ({
  ...(await original()), usePc: () => fake.pc, isPc: () => fake.pc,
}));
vi.mock("./home.js", async (original) => ({ ...(await original()), topItems: () => fake.top }));
/* Una llamada por pintado de SongRow: asi se cuentan sin tocar la fila. */
vi.mock("./art.js", async (original) => ({
  ...(await original()),
  useArtRecord: (target) => (fake.painted.push(target), undefined),
}));

/* Sin jsdom: lo minimo que Preact toca para montar de verdad. */
let boxTop = 0;
class Node {
  constructor(nodeType, localName = "", data = "") {
    Object.assign(this, { nodeType, localName, data, childNodes: [], parentNode: null, attributes: [], listeners: {}, dataset: {} });
    this.style = { setProperty() {} };
  }
  get firstChild() { return this.childNodes[0] || null; }
  get nextSibling() {
    const list = this.parentNode?.childNodes;
    return list?.[list.indexOf(this) + 1] || null;
  }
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
  setAttribute() {}
  removeAttribute() {}
  addEventListener(type, fn) { this.listeners[type.toLowerCase()] = { type, fn }; }
  removeEventListener() {}
  getClientRects() { return []; }
  getBoundingClientRect() { return { top: boxTop }; }
  focus() { this.focused = true; }
  find(match) {
    return match(this) ? this : this.childNodes.reduce((hit, n) => hit || n.find(match), null);
  }
}

let root = null;
let frames = [];
let onScroll = null;
let clock = 0;

beforeEach(() => {
  Object.assign(fake, { pc: false, top: [], painted: [] });
  boxTop = 0;
  frames = [];
  clock = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  vi.stubGlobal("requestAnimationFrame", (fn) => frames.push(fn));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("window", {
    innerHeight: 600,
    addEventListener: (type, fn) => type === "scroll" && (onScroll = fn),
    removeEventListener() {},
  });
  vi.stubGlobal("document", {
    createElement: (name) => new Node(1, name),
    createElementNS: (_, name) => new Node(1, name),
    createTextNode: (text) => new Node(3, "", text),
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  });
  root = new Node(1, "div");
});

afterEach(() => {
  act(() => render(null, root));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const text = (n) => (n.nodeType === 3 ? n.data : n.childNodes.map(text).join(""));
const button = (label) => root.find((n) => n.localName === "button" && text(n).trim() === label);
const click = (label) => {
  const el = button(label);
  const { type, fn } = el.listeners.click;
  act(() => fn.call(el, { type, currentTarget: el, preventDefault() {} }));
};
const field = () => root.find((n) => n.localName === "input" && n.parentNode?.localName === "form");

describe("«Nueva lista» despues de cancelar", () => {
  /* La pila de navegacion en miniatura: ir a una vista repinta la pagina con
     ella (la pagina de listas conserva su clave, no se vuelve a montar). */
  const nav = { goTo: (_, view) => draw(view) };
  const ctx = { goTo: (view) => draw(view), back() {}, show() {}, song: () => null };
  const r = { songs: [], artists: [], albums: [], lists: [] };
  const index = { entries: [], artists: [], albums: [] };
  const byKey = new Map();
  const lists = [];
  function draw(view) {
    act(() =>
      render(
        <AllPage view={view} index={index} byKey={byKey} lists={lists} listsReady r={r} active ctx={ctx} />,
        root
      )
    );
  }

  it.each([
    ["el boton de la pagina", () => click("Nueva lista")],
    ["la tarjeta y el «+» de la biblioteca (ctx)", () => openNewList(nav, ctx)],
    ["el riel de PC (nav)", () => openNewList(nav, null)],
  ])("%s vuelve a abrir el campo, una y otra vez", (_, again) => {
    openNewList(nav, null);
    expect(field()).toBeTruthy();
    for (let i = 0; i < 2; i++) {
      click("Cancelar");
      expect(field()).toBeFalsy();
      act(() => again());
      expect(field()).toBeTruthy();
      /* `autoFocus` solo vale una vez por documento: el campo se enfoca solo. */
      expect(field().focused).toBe(true);
    }
  });

  it("repintar la pagina con la misma vista no reabre lo cancelado", () => {
    const view = { ...NEW_LIST_VIEW };
    draw(view);
    click("Cancelar");
    draw(view);
    expect(field()).toBeFalsy();
  });
});

describe("«Nueva lista» al volver a la pagina", () => {
  const r = { songs: [], artists: [], albums: [], lists: [] };
  const index = { entries: [], artists: [], albums: [] };
  const draw = (view) =>
    act(() =>
      render(
        <AllPage view={view} index={index} byKey={new Map()} lists={[]} listsReady r={r} active
          ctx={{ goTo() {}, back() {}, show() {}, song: () => null }} />,
        root
      )
    );

  /* Cancelar, abrir una lista y volver: la pagina se monta otra vez con la
     entrada de la pila de siempre, que sigue diciendo `naming`. */
  it("no reabre el campo cancelado al montarse otra vez con la misma vista", () => {
    const view = { ...NEW_LIST_VIEW };
    draw(view);
    expect(field()).toBeTruthy();
    click("Cancelar");
    act(() => render(null, root));
    draw(view);
    expect(field()).toBeFalsy();
  });

  it("una vista nueva con `naming` si lo abre, tambien tras montarse de nuevo", () => {
    const view = { ...NEW_LIST_VIEW };
    draw(view);
    click("Cancelar");
    act(() => render(null, root));
    draw(view);
    draw({ ...NEW_LIST_VIEW });
    expect(field()).toBeTruthy();
  });
});

describe("filas de «Lo que mas escuchas»", () => {
  const entries = normalizeLibrary(
    Array.from({ length: 100 }, (_, i) => ({ key: `B/${i}.mp3`, kind: "audio", title: `T${i}`, artist: "B", album: "D" }))
  );
  const play = () => {};
  const menu = () => {};

  it.each([["telefono", false], ["PC", true]])("al desplazar no se repintan las ya montadas (%s)", (_, pc) => {
    fake.pc = pc;
    fake.top = entries.map((entry) => ({ entry, plays: 2 }));
    const lists = [];
    /* Como ListenProvider: `onEntity` es una funcion nueva en cada llamada. */
    const ctx = {
      back() {},
      song: (entry, list, extra) => {
        lists.push(list);
        return (
          <SongRow key={entry.key} entry={entry} list={list} onPlay={play} onMenu={menu} onEntity={() => {}} {...extra} />
        );
      },
    };
    const scroll = (top) => {
      boxTop = top;
      onScroll();
      act(() => frames.splice(0).forEach((fn) => fn()));
    };
    act(() =>
      render(<AllPage view={{ type: "all", what: "top" }} index={{}} byKey={new Map()} r={{}} active ctx={ctx} />, root)
    );
    /* Pasada la cascada de entrada, las filas pierden `enter` una vez. */
    clock += 5000;
    const rowH = pc ? ROW_H_PC : ROW_H_PHONE;
    scroll(-5 * rowH);
    lists.length = 0;
    fake.painted = [];
    scroll(-10 * rowH);
    expect(lists.length).toBeGreaterThan(10);
    expect(new Set(lists).size).toBe(1);
    expect(lists[0]).toHaveLength(100);
    /* Solo se pintan las que entran en la ventana (5 filas). */
    expect(fake.painted).toHaveLength(5);
  });

  /* El `ctx` verdadero del proveedor, no una copia: `onEntity` de cada fila
     tiene que ser la misma funcion en cada llamada. */
  it("con el ctx del proveedor, al desplazar no se repinta ninguna fila ya montada", async () => {
    /* SongRow viaja en su chunk: se adelanta como en App al arrancar. */
    await loadSongRow();
    fake.pc = false;
    const files = entries.map((e) => ({ key: e.key, kind: "audio", title: e.title, artist: e.artist, album: e.album }));
    let ctx;
    function Grab() {
      ctx = useListen().ctx;
      return null;
    }
    renderToString(
      <ListenProvider files={files} nav={{ stack: [], getStack: () => [] }} storage={null}>
        <Grab />
      </ListenProvider>
    );
    expect(ctx.song(entries[0], entries).props.onEntity).toBe(ctx.song(entries[0], entries).props.onEntity);
    const scroll = (top) => {
      boxTop = top;
      onScroll();
      act(() => frames.splice(0).forEach((fn) => fn()));
    };
    const index = { entries, artists: [], albums: [] };
    act(() => render(<AllPage view={{ type: "all", what: "recent" }} index={index} byKey={new Map()} r={{}} active ctx={ctx} />, root));
    clock += 5000;
    scroll(-5 * ROW_H_PHONE);
    fake.painted = [];
    scroll(-10 * ROW_H_PHONE);
    /* Solo entran en la ventana filas nuevas (5 del movil): las que ya
       estaban no se pintan otra vez. */
    expect(fake.painted).toHaveLength(5);
  });
});

/* R49: «Ver todo» de Álbumes en la ficha de un artista trae solo sus álbumes. */
describe("«Álbumes de <artista>»", () => {
  const files = [
    ["ROSALÍA", "El mal querer", "Malamente"],
    ["ROSALÍA", "Motomami", "Saoko"],
    ["Bad Bunny", "Un verano sin ti", "Titi"],
  ].map(([artist, album, title]) => ({ key: `${artist}/${title}.mp3`, kind: "audio", title, artist, album, duration_s: 200 }));
  const entries = normalizeLibrary(files);
  const index = buildIndex(entries);
  const rosalia = index.artists.find((a) => a.name === "ROSALÍA");
  const draw = (view) =>
    act(() =>
      render(
        <AllPage view={view} index={index} byKey={new Map()} lists={[]} listsReady
          r={{ songs: [], artists: [], albums: [], lists: [] }} active
          ctx={{ goTo() {}, back() {}, show() {}, song: () => null, open() {} }} />,
        root
      )
    );
  const title = () => text(root.find((n) => n.localName === "h1"));

  it("con artista, el título lo nombra y solo salen sus álbumes", () => {
    draw({ type: "all", what: "albums", artist: rosalia.id });
    expect(title()).toBe("Álbumes de ROSALÍA");
    const all = text(root);
    expect(all).toContain("El mal querer");
    expect(all).toContain("Motomami");
    expect(all).not.toContain("Un verano sin ti");
  });

  it("sin artista sigue siendo «Álbumes», con los de todos", () => {
    draw({ type: "all", what: "albums" });
    expect(title()).toBe("Álbumes");
    expect(text(root)).toContain("Un verano sin ti");
  });

  it("un artista sin álbumes deja la página vacía, sin romper", () => {
    draw({ type: "all", what: "albums", artist: "artist:nadie" });
    expect(title()).toBe("Álbumes");
    expect(text(root)).toContain("No hay nada que mostrar");
  });
});

/* R70: al cruzar 960 px la lista de Todas tus canciones sigue montada. Si se
   vuelve a montar, nace ya con el alto nuevo y no puede quedarse en la fila de
   arriba (VirtualList lo hace en su sitio, comparando el alto de antes). */
describe("Todas tus canciones al cruzar 960 px", () => {
  const entries = normalizeLibrary(
    Array.from({ length: 50 }, (_, i) => ({ key: `C/${i}.mp3`, kind: "audio", title: `T${i}`, artist: "C", album: "E" }))
  );
  const index = { entries, artists: [], albums: [] };
  const ctx = { back() {}, song: () => null, playGroup() {} };
  const draw = () =>
    act(() =>
      render(<LibraryPage view={{ type: "library", sort: "recent" }} index={index} storage="este dispositivo" active ctx={ctx} />, root)
    );
  /* La caja de la lista: la unica con el alto de todas sus filas. */
  const box = () => root.find((n) => /^\d+px$/.test(n.style.height ?? ""));

  it.each([["del movil a PC", false], ["de PC al movil", true]])("%s no la vuelve a montar", (_, pc) => {
    fake.pc = pc;
    draw();
    const before = box();
    expect(before.style.height).toBe(`${50 * (pc ? ROW_H_PC : ROW_H_PHONE)}px`);
    fake.pc = !pc;
    draw();
    expect(box()).toBe(before);
    expect(before.style.height).toBe(`${50 * (pc ? ROW_H_PHONE : ROW_H_PC)}px`);
  });
});
