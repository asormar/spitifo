import { readFileSync } from "node:fs";
import { render } from "preact";
import { renderToStringAsync } from "preact-render-to-string";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Node, byClass, fakeDocument, fireOn, hasClass } from "../shared/pointerHarness.testkit.js";
import { coverTone, toneVars } from "../shared/cover.js";
import LeftNav, { RailDivider } from "./LeftNav.jsx";
import { collapsedSetting, railSetting } from "./desktop.js";

const song = (key, thumb = true) => [key, { key, artist: key, album: "", thumbKey: thumb ? `${key}.jpg` : null }];
const byKey = new Map([song("a"), song("b"), song("c"), song("d"), song("mudo", false)]);
const lists = [
  { id: "cuatro", name: "Verano", keys: ["a", "b", "c", "d"] },
  { id: "tres", name: "Correr", keys: ["mudo", "b", "c", "d"] },
  { id: "una", name: "Domingo", keys: ["c"] },
  { id: "vacia", name: "Nueva lista", keys: [] },
  { id: "propia", name: "Elegida", keys: ["a", "b", "c", "d"], cover_key: "mia.jpg" },
];

const store = vi.hoisted(() => ({ addKeys: vi.fn(() => 2) }));
const show = vi.hoisted(() => vi.fn());
vi.mock("../listen/playlists.js", async (original) => ({
  ...await original(),
  playlists: store,
  usePlaylists: (selector) => selector({ ready: true, list: lists }),
}));
vi.mock("../listen/ListenProvider.jsx", () => ({
  useListen: () => ({ ctx: { show }, model: { byKey, savedById: new Map() } }),
}));
vi.mock("./useNav.js", () => ({
  useNav: () => ({ tab: "home", settings: null, pageOf: () => null }),
}));
vi.mock("../download/progress.jsx", () => ({ ProgressStack: () => null }));

/* El HTML de cada boton de lista, por nombre. */
async function buttons(collapsed) {
  collapsedSetting.set(collapsed);
  const html = await renderToStringAsync(<LeftNav />);
  const found = html.match(/<button[^>]*class="nlist[ "].*?<\/button>/g) || [];
  expect(found).toHaveLength(lists.length);
  return Object.fromEntries(lists.map((p, i) => [p.id, found[i]]));
}

const images = (html) => [...html.matchAll(/<img[^>]*src="([^"]*)"/g)].map((m) => decodeURIComponent(m[1]));

afterEach(() => collapsedSetting.set(false));

describe("riel plegado: cada lista se ve", () => {
  it("cada lista tiene su cuadro y su nombre accesible", async () => {
    const out = await buttons(true);
    for (const p of lists) {
      const open = out[p.id].match(/^<button[^>]*>/)[0];
      expect(open).toContain(`aria-label="${p.name}"`);
      expect(open).toContain(`data-tip="${p.name}"`);
      expect(open).toContain("rail__tip");
      /* El nombre lo dice rail__tip: el globo nativo saldria encima. */
      expect(open).not.toContain(" title=");
      const art = out[p.id].match(/<span[^>]*class="nlist__art"[^>]*>/)?.[0];
      expect(art).toContain('aria-hidden="true"');
    }
  });

  it("con cuatro portadas, el mosaico", async () => {
    const out = await buttons(true);
    expect(out.cuatro).toContain('class="mos"');
    expect(images(out.cuatro)).toHaveLength(4);
  });

  it("con menos de cuatro, solo la primera", async () => {
    const out = await buttons(true);
    expect(out.una).not.toContain('class="mos');
    expect(images(out.una)).toEqual([expect.stringContaining("c.jpg")]);
    /* Cuatro canciones y tres portadas. */
    expect(out.tres).not.toContain('class="mos');
    expect(images(out.tres)).toEqual([expect.stringContaining("b.jpg")]);
  });

  it("vacia, su inicial sobre su color", async () => {
    const out = await buttons(true);
    expect(images(out.vacia)).toEqual([]);
    expect(out.vacia).toContain("<span>N</span>");
    expect(out.vacia).toContain(`--c:${toneVars(coverTone("Nueva lista"))["--c"]}`);
  });

  it("la portada elegida a mano gana", async () => {
    const out = await buttons(true);
    expect(images(out.propia)).toEqual([expect.stringContaining("mia.jpg")]);
  });

  it("el CSS oculta el texto y deja el cuadro", () => {
    const css = readFileSync(new URL("./desktop.css", import.meta.url), "utf8");
    expect(css).not.toMatch(/body\.rail-collapsed \.nlist span\b/);
    expect(css).toContain("body.rail-collapsed .nlist > :not(.nlist__art)");
  });
});

describe("riel desplegado", () => {
  it("queda como estaba: nombre, recuento y sin cuadro", async () => {
    const out = await buttons(false);
    expect(out.cuatro).toContain('class="nlist rail__drop"');
    expect(out.cuatro).toContain('title="Verano"');
    expect(out.cuatro).not.toContain("aria-label");
    expect(out.cuatro).not.toContain("nlist__art");
    expect(out.cuatro).toContain("<b>Verano</b><span>4 canciones</span></button>");
  });
});

describe("«?» del riel", () => {
  it("abre la guía entre Ajustes y Colapsar, con su nombre también plegado", async () => {
    for (const collapsed of [false, true]) {
      collapsedSetting.set(collapsed);
      const html = await renderToStringAsync(<LeftNav />);
      const guide = html.match(/<button[^>]*aria-label="Abrir la guía"[^>]*>.*?<\/button>/)?.[0];
      expect(guide).toBeTruthy();
      expect(guide).toContain("leftnav__item rail__tip");
      expect(guide).toContain('data-tip="Abrir la guía"');
      expect(guide).toContain('<span class="leftnav__label">Guía</span>');
      const at = html.indexOf(guide);
      expect(html.indexOf('aria-label="Ajustes"')).toBeLessThan(at);
      expect(html.indexOf("class=\"rail__collapse\"")).toBeGreaterThan(at);
    }
  });
});

describe("divisor del riel · perder la captura a mitad del arrastre", () => {
  async function mount() {
    const doc = fakeDocument();
    vi.stubGlobal("document", doc);
    const root = new Node(1, "div");
    await act(() => render(<RailDivider />, root));
    const bar = byClass(root, "rail-divider");
    const fire = (name, props) => act(() => fireOn(bar, name, props));
    await fire("pointerdown", { clientX: 200 });
    await fire("pointermove", { clientX: 230 });
    return { doc, root, bar, fire };
  }
  afterEach(() => vi.unstubAllGlobals());

  it("termina el arrastre: la clase se quita y ya no sigue al raton", async () => {
    const { doc, fire } = await mount();
    expect(doc.body.classList.contains("rail-resizing")).toBe(true);
    await fire("lostpointercapture");
    expect(doc.body.classList.contains("rail-resizing")).toBe(false);
    const width = railSetting.get();
    await fire("pointermove", { clientX: 300 });
    expect(railSetting.get()).toBe(width);
  });

  it("la perdida de un hijo no corta el arrastre", async () => {
    const { doc, fire } = await mount();
    await fire("lostpointercapture", { target: new Node(1, "span") });
    expect(doc.body.classList.contains("rail-resizing")).toBe(true);
  });
});

describe("carpetas y arrastre en el riel", () => {
  const folder = { id: "f1", name: "Viajes", is_folder: true, keys: ["vieja", "una"] };
  afterEach(() => {
    lists.pop();
    delete lists[2].folder_id;
  });

  it("una carpeta cuenta las listas que tiene de verdad", async () => {
    lists.push(folder);
    lists[2].folder_id = "f1";
    expect((await buttons(false)).f1).toContain("<span>1 lista</span>");
  });

  it("soltar una selección la añade entera; a una carpeta, nada", async () => {
    lists.push(folder);
    vi.stubGlobal("document", fakeDocument());
    const root = new Node(1, "div");
    await act(() => render(<LeftNav />, root));
    const drop = (i) => {
      const button = root.find((n) => hasClass(n, "nlist"))[i];
      const data = JSON.stringify({ key: "a", title: "Aire", keys: ["a", "b"] });
      fireOn(button, "drop", { dataTransfer: { getData: () => data } });
    };
    drop(0);
    expect(store.addKeys).toHaveBeenCalledWith("cuatro", ["a", "b"]);
    expect(show).toHaveBeenCalledWith("Añadidas 2 canciones a Verano");
    drop(lists.length - 1);
    expect(store.addKeys).toHaveBeenCalledTimes(1);
    act(() => render(null, root));
    vi.unstubAllGlobals();
  });

  it("soltar un arrastre sin claves de biblioteca no añade ni avisa", async () => {
    store.addKeys.mockClear();
    show.mockClear();
    vi.stubGlobal("document", fakeDocument());
    const root = new Node(1, "div");
    await act(() => render(<LeftNav />, root));
    const button = root.find((n) => hasClass(n, "nlist"))[0];
    const data = JSON.stringify({ key: "r:itunes1", title: "Resultado", keys: [] });
    fireOn(button, "drop", { dataTransfer: { getData: () => data } });
    expect(store.addKeys).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
    act(() => render(null, root));
    vi.unstubAllGlobals();
  });
});
