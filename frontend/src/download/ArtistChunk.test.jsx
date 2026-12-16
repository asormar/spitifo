import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArtistPage } from "./ArtistChunk.jsx";
import { groupArtists, normalizeLibrary } from "../listen/library.js";

/* Sin jsdom: el DOM minimo para montar la pagina del artista de catalogo. */
const fake = vi.hoisted(() => ({ entries: [], opened: [], source: null, playing: false, artist: null, mine: [], actives: [] }));

vi.mock("../app/useNav.js", () => ({
  useNav: () => ({ stack: [], open: (view) => fake.opened.push(view), back: () => {} }),
}));
vi.mock("../listen/ListenProvider.jsx", () => ({
  useListen: () => ({
    model: {
      entries: fake.entries,
      index: { artists: groupArtists(fake.entries) },
      byKey: new Map(fake.entries.map((e) => [e.key, e])),
    },
  }),
}));
vi.mock("../player/engine.js", () => ({
  engine: { subscribeState: () => () => {}, getState: () => ({ source: fake.source, playing: fake.playing }) },
}));
vi.mock("../listen/Notice.jsx", () => ({ useShow: () => () => {} }));
/* La portada pinta sus hijos para ver la pastilla de lo que suena. Este DOM
   mínimo no guarda atributos: la pastilla se distingue por su etiqueta
   (<ins> sonando, <del> en pausa). */
vi.mock("../listen/cards.jsx", () => ({
  Cover: ({ children }) => <span>{children}</span>,
  Mosaic: () => null,
  NowBadge: ({ on }) => (on ? <ins /> : <del />),
}));
vi.mock("../shared/Sheet.jsx", () => ({ default: () => null }));
vi.mock("./icons.jsx", () => ({ Icon: () => null }));
vi.mock("./ArtistPopulares.jsx", () => ({ default: () => null }));
vi.mock("./ResultMenu.jsx", () => ({ MenuSurface: () => null }));
vi.mock("./resultPlayback.js", () => ({ useResultPlayback: () => ({}) }));
vi.mock("./queueStore.js", () => ({ queueStore: {} }));
vi.mock("./artistApi.js", () => ({
  fetchArtist: async () => {
    if (fake.artist instanceof Error) throw fake.artist;
    return fake.artist || { name: "ROSALÍA", albums: [{ id: 1, title: "Motomami" }] };
  },
}));
/* «En tu biblioteca» tiene su propia prueba: aqui solo importa a quien recibe. */
vi.mock("../listen/ArtistMine.jsx", () => ({
  default: ({ mine, active }) => {
    fake.mine.push(mine);
    fake.actives.push(active);
    return <section>En tu biblioteca</section>;
  },
}));
vi.mock("../listen/SimilarArtists.jsx", () => ({ default: () => null }));

class Node {
  constructor(nodeType = 1, localName = "", data = "") {
    Object.assign(this, { nodeType, localName, data, childNodes: [], parentNode: null, className: "", on: {}, style: { setProperty() {} } });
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
  focus() {}
  get text() { return this.nodeType === 3 ? this.data : this.childNodes.map((n) => n.text).join(""); }
  find(test) {
    return (test(this) ? [this] : []).concat(...this.childNodes.map((n) => n.find(test)));
  }
}

const songs = (artist, n) =>
  normalizeLibrary(Array.from({ length: n }, (_, i) => ({ key: `${artist}/${i}.mp3`, artist, title: `T${i}` })));

let root;
const mount = async (props = {}) => {
  root = new Node(1, "div");
  await act(() => render(<ArtistPage view={{ id: 7, name: "ROSALÍA" }} {...props} />, root));
  for (let i = 0; i < 4; i++) await act(() => new Promise((r) => setTimeout(r, 0)));
};
const own = () => root.find((n) => n.localName === "section" && n.text === "En tu biblioteca");
const click = async (label) => {
  const btn = root.find((n) => n.localName === "button" && n.text.includes(label))[0];
  const { type, fn } = btn.on.click;
  await act(() => fn.call(btn, { type, currentTarget: btn }));
  for (let i = 0; i < 4; i++) await act(() => new Promise((r) => setTimeout(r, 0)));
};

beforeEach(() => {
  fake.entries = [];
  fake.opened = [];
  fake.source = null;
  fake.artist = null;
  fake.mine = [];
  fake.actives = [];
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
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

describe("artista de catálogo que tienes", () => {
  it("lleva «En tu biblioteca» dentro, sin saltar a otra ficha", async () => {
    fake.entries = [...songs("Rosalia", 4), ...songs("Otro", 2)];
    await mount();
    expect(own()).toHaveLength(1);
    expect(fake.mine.at(-1)).toMatchObject({ id: "artist:rosalia", name: "Rosalia" });
    expect(fake.mine.at(-1).entries).toHaveLength(4);
    expect(fake.opened).toEqual([]);
  });

  it("desde Tu biblioteca usa el artista que la abrio aunque el nombre no coincida", async () => {
    fake.entries = [...songs("Rosalía y amigos", 3), ...songs("Rosalia", 1)];
    await mount({ localId: "artist:rosalia y amigos" });
    expect(fake.mine.at(-1)).toMatchObject({ name: "Rosalía y amigos" });
  });

  it("le pasa active para que registre la selección de lo que se ve", async () => {
    fake.entries = songs("Rosalia", 2);
    await mount({ active: false });
    expect(fake.actives.at(-1)).toBe(false);
  });

  it("sin canciones suyas no hay seccion", async () => {
    fake.entries = songs("Otro", 2);
    await mount();
    expect(root.text).toContain("Motomami");
    expect(own()).toHaveLength(0);
  });
});

describe("cuando el catalogo no sirve", () => {
  it("sin discos avisa a quien la abrio y no pinta el mensaje", async () => {
    fake.artist = { name: "ROSALÍA", albums: [] };
    const onUnavailable = vi.fn();
    await mount({ onUnavailable });
    expect(onUnavailable).toHaveBeenCalledTimes(1);
    expect(root.text).not.toContain("No hay discos");
  });

  it("si falla la red mantiene el error con Reintentar aunque haya onUnavailable", async () => {
    fake.artist = new Error("red");
    const onUnavailable = vi.fn();
    await mount({ onUnavailable });
    expect(onUnavailable).not.toHaveBeenCalled();
    expect(root.text).toContain("No se pudo cargar el artista.");
    fake.artist = null;
    await click("Reintentar");
    expect(onUnavailable).not.toHaveBeenCalled();
    expect(root.text).not.toContain("No se pudo cargar");
    expect(root.text).toContain("Motomami");
  });

  it("sin quien la abra, el error de siempre con Reintentar", async () => {
    fake.artist = new Error("red");
    await mount();
    expect(root.text).toContain("No se pudo cargar el artista.");
    expect(root.text).toContain("Reintentar");
  });
});

describe("discografía: el disco que suena", () => {
  const marked = async (source) => {
    fake.source = source;
    await mount();
    return root.find((n) => n.localName === "button" && n.className.split(" ").includes("is-current"));
  };

  it("marca su tarjeta, sin contar mayúsculas ni tildes", async () => {
    const found = await marked("album:Rosalia|MOTOMAMI");
    expect(found.map((n) => n.className)).toEqual(["apcard is-current"]);
  });

  it.each([null, "artist:ROSALÍA", "album:Otro|Motomami"])("con «%s» no marca ninguna", async (source) => {
    expect(await marked(source)).toHaveLength(0);
  });

  it("lleva el ecualizador sobre la portada, quieto en pausa", async () => {
    const badges = async (playing) => {
      fake.playing = playing;
      const [card] = await marked("album:ROSALÍA|MOTOMAMI");
      return card.find((n) => n.localName === "ins" || n.localName === "del").map((n) => n.localName);
    };
    expect(await badges(true)).toEqual(["ins"]);
    expect(await badges(false)).toEqual(["del"]);
    fake.playing = false;
  });

  it("las demás tarjetas no llevan ecualizador", async () => {
    await marked(null);
    expect(root.find((n) => n.localName === "ins" || n.localName === "del")).toHaveLength(0);
  });
});
