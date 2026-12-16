import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ArtistMine from "./ArtistMine.jsx";
import { groupArtists, normalizeLibrary } from "./library.js";

/* «En tu biblioteca» dentro de la pagina del artista del catalogo: lo que
   hacia la ficha local (reproducir lo tuyo, tus albumes, tus filas con su
   menu) sin una segunda pagina. */
const fake = vi.hoisted(() => ({ ctx: null, rows: [] }));

vi.mock("./ListenProvider.jsx", () => ({
  useListen: () => ({ ctx: fake.ctx, model: { byKey: new Map() } }),
}));
vi.mock("../shared/viewport.js", () => ({ usePc: () => false }));
vi.mock("./cards.jsx", () => ({
  Mosaic: () => null,
  Shelf: ({ children }) => <div>{children}</div>,
  AlbumCard: ({ g, sub }) => <article>{`${g.name}:${sub}`}</article>,
}));

class Node {
  constructor(nodeType, localName, data = "") {
    Object.assign(this, { nodeType, localName, data, childNodes: [], parentNode: null, on: {}, style: { setProperty() {} } });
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
    const at = this.childNodes.indexOf(node);
    if (at >= 0) this.childNodes.splice(at, 1);
    node.parentNode = null;
    return node;
  }
  setAttribute() {}
  removeAttribute() {}
  addEventListener(type, fn) { this.on[type.toLowerCase()] = { type, fn }; }
  removeEventListener() {}
  find(test) {
    return (test(this) ? [this] : []).concat(...this.childNodes.map((n) => n.find(test)));
  }
  get text() { return this.nodeType === 3 ? this.data : this.childNodes.map((n) => n.text).join(""); }
}

const library = (n) => normalizeLibrary(Array.from({ length: n }, (_, i) => ({
  key: `kiko/${i}.mp3`, artist: "Kiko", album: i < 2 ? "Uno" : "Dos", title: `T${String(i).padStart(2, "0")}`,
})));

let root;
const mount = async (n) => {
  const mine = groupArtists(library(n))[0];
  root = new Node(1, "div");
  await act(() => render(<ArtistMine mine={mine} />, root));
  return mine;
};
const button = (start) => root.find((x) => x.localName === "button" && x.text.startsWith(start))[0];
const click = async (el) => {
  const { type, fn } = el.on.click;
  await act(() => fn.call(el, { type, currentTarget: el }));
};

beforeEach(() => {
  fake.rows = [];
  fake.ctx = {
    playGroup: vi.fn(),
    song: (entry, list, extra) => {
      fake.rows.push({ entry, list, extra });
      return <p key={entry.key}>{entry.title}</p>;
    },
  };
  vi.stubGlobal("document", {
    createElement: (name) => new Node(1, name),
    createElementNS: (_, name) => new Node(1, name),
    createTextNode: (data) => new Node(3, "", data),
  });
});

afterEach(async () => {
  await act(() => render(null, root));
  vi.unstubAllGlobals();
});

describe("en tu biblioteca", () => {
  it("la pildora reproduce tus canciones, no el top del catalogo", async () => {
    const mine = await mount(3);
    expect(root.text).toContain("En tu biblioteca");
    await click(button("Tus canciones de Kiko"));
    expect(fake.ctx.playGroup).toHaveBeenCalledTimes(1);
    const [rows, shuffle, from] = fake.ctx.playGroup.mock.calls[0];
    expect(rows.map((r) => r.key).sort()).toEqual(mine.entries.map((e) => e.key).sort());
    expect(shuffle).toBe(false);
    expect(from).toBe("artist:Kiko");
  });

  it("tus albumes con cuantas canciones tienes de cada uno", async () => {
    await mount(3);
    const cards = root.find((x) => x.localName === "article").map((x) => x.text).sort();
    expect(cards).toEqual(["Dos:1 canción", "Uno:2 canciones"]);
  });

  it("unas pocas filas con su menu de siempre y la cola entera; «Ver más» suma tandas", async () => {
    const rows = () => root.find((x) => x.localName === "p").length;
    await mount(30);
    expect(rows()).toBe(5);
    expect(fake.rows.at(-1).list).toHaveLength(30);
    expect(fake.rows.at(-1).extra.from).toBe("artist:Kiko");
    await click(button("Ver más"));
    expect(rows()).toBe(25);
    await click(button("Ver más"));
    expect(rows()).toBe(30);
    expect(button("Ver más")).toBeUndefined();
  });

  it("con pocas canciones no hay «Ver más»", async () => {
    await mount(3);
    expect(button("Ver")).toBeUndefined();
  });
});
