import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ArtistHub, { CatalogArtist, LINK_WAIT_MS } from "./ArtistHub.jsx";

/* La ficha de un artista de la biblioteca: la pagina del catalogo cuando hay
   id, la ficha local cuando no, y una espera corta mientras tanto. */
const fake = vi.hoisted(() => ({ link: undefined, resolve: null, unavailable: false, pages: [], fail: false, loads: 0 }));

vi.mock("../download/artistChunk.js", () => ({
  loadArtistChunk: async () => {
    fake.loads += 1;
    if (fake.fail) throw new Error("sin chunk");
    return {
      ArtistPage: (props) => {
        fake.pages.push(props);
        if (fake.unavailable) props.onUnavailable?.();
        return <main>Catalogo {props.view.id}</main>;
      },
    };
  },
}));
vi.mock("../download/artistLink.js", () => ({
  peekArtistLink: () => fake.link,
  artistLinkFor: () => new Promise((resolve) => { fake.resolve = resolve; }),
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
  get text() { return this.nodeType === 3 ? this.data : this.childNodes.map((n) => n.text).join(""); }
  find(test) {
    return (test(this) ? [this] : []).concat(...this.childNodes.map((n) => n.find(test)));
  }
}

const group = { id: "artist:kiko", name: "Kiko", entries: [] };
let root;
const flush = async () => {
  for (let i = 0; i < 6; i++) await act(() => Promise.resolve());
};
const draw = async (g = group) => {
  await act(() => render(
    <ArtistHub view={{ type: "artist", id: "artist:kiko" }} group={g} fallback={<p>Ficha local</p>} />,
    root
  ));
  await flush();
};
const mount = async (g = group) => {
  root = new Node(1, "div");
  await draw(g);
};
const click = async (label) => {
  const btn = root.find((n) => n.localName === "button" && n.text.includes(label))[0];
  const { type, fn } = btn.on.click;
  await act(() => fn.call(btn, { type, currentTarget: btn }));
  await flush();
};

beforeEach(() => {
  Object.assign(fake, { link: undefined, resolve: null, unavailable: false, pages: [], fail: false, loads: 0 });
  vi.stubGlobal("document", {
    createElement: (name) => new Node(1, name),
    createElementNS: (_, name) => new Node(1, name),
    createTextNode: (data) => new Node(3, "", data),
  });
});

afterEach(async () => {
  await act(() => render(null, root));
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("la ficha del artista de la biblioteca", () => {
  it("con el id ya conocido abre la pagina del catalogo con lo tuyo dentro", async () => {
    fake.link = { type: "itunesartist", id: 77, name: "kiko" };
    await mount();
    expect(root.text).toBe("Catalogo 77");
    expect(fake.pages.at(-1)).toMatchObject({ localId: "artist:kiko", view: { id: 77, name: "Kiko" } });
  });

  it("mientras se busca, una espera sin la ficha local; luego el catalogo", async () => {
    await mount();
    expect(root.text).toContain("Cargando el artista");
    expect(root.text).not.toContain("Ficha local");
    await act(() => fake.resolve({ type: "itunesartist", id: 5 }));
    await flush();
    expect(root.text).toBe("Catalogo 5");
  });

  it("sin coincidencia exacta o sin red queda la ficha local", async () => {
    await mount();
    await act(() => fake.resolve(null));
    await flush();
    expect(root.text).toBe("Ficha local");
  });

  it("si el catalogo falla o no tiene discos, la ficha local", async () => {
    fake.link = { type: "itunesartist", id: 77 };
    fake.unavailable = true;
    await mount();
    expect(root.text).toBe("Ficha local");
  });

  it("si la busqueda tarda, la ficha local, y una respuesta tardia no la cambia", async () => {
    vi.useFakeTimers();
    await mount();
    await act(() => vi.advanceTimersByTime(LINK_WAIT_MS));
    expect(root.text).toBe("Ficha local");
    await act(() => fake.resolve({ type: "itunesartist", id: 5 }));
    await act(() => vi.runAllTimersAsync());
    expect(root.text).toBe("Ficha local");
  });

  it("un artista que ya no esta en la biblioteca pinta la ficha local (su «ya no está»)", async () => {
    await mount(null);
    expect(root.text).toBe("Ficha local");
  });

  it("al dejar de seguir a uno sin canciones, la página del catálogo se queda", async () => {
    fake.link = { type: "itunesartist", id: 77 };
    await mount();
    await draw(null);
    expect(root.text).toBe("Catalogo 77");
  });

  it("si la biblioteca llega tarde, vuelve a resolver y abre el catalogo", async () => {
    await mount(null);
    expect(root.text).toBe("Ficha local");
    fake.link = { type: "itunesartist", id: 77 };
    await draw(group);
    expect(root.text).toBe("Catalogo 77");
  });

  it("si la biblioteca llega tarde sin id, busca el nombre y abre el catalogo", async () => {
    await mount(null);
    fake.link = undefined;
    await draw(group);
    expect(root.text).toContain("Cargando el artista");
    await act(() => fake.resolve({ type: "itunesartist", id: 5 }));
    await flush();
    expect(root.text).toBe("Catalogo 5");
  });

  it("si el chunk del catalogo falla, la ficha local", async () => {
    fake.link = { type: "itunesartist", id: 77 };
    fake.fail = true;
    await mount();
    expect(root.text).toBe("Ficha local");
    expect(fake.loads).toBeGreaterThan(0);
  });

  it("en Buscar, si el chunk falla, error con Reintentar que vuelve a cargar", async () => {
    fake.fail = true;
    root = new Node(1, "div");
    await act(() => render(<CatalogArtist view={{ id: 77 }} active />, root));
    await flush();
    expect(root.text).toContain("No se pudo cargar el artista.");
    fake.fail = false;
    await click("Reintentar");
    expect(root.text).toBe("Catalogo 77");
  });
});
