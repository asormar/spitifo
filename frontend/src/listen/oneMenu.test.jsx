import { readFileSync } from "node:fs";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AlbumMenu, ArtistMenu, ListMenu, listMenuItems } from "./Overlays.jsx";
import { ArtistRow } from "../discover/ForYouLists.jsx";
import { fakeDom, tap } from "../shared/fakeDom.testkit.js";

/* R61: los menús de álbum, de lista y de un artista en «Para ti» usan las mismas
   filas que los de canción, y con teclado Inicio y Fin llevan al primero y al
   último. Sin navegador: el documento falso solo sabe buscar los items. */
vi.mock("../shared/Sheet.jsx", () => ({
  default: ({ children }) => <div>{children}</div>,
  Popover: ({ children }) => <div>{children}</div>,
  SheetBar: () => null,
}));

let dom;
let menuBottom;
const items = (root) => root.find((n) => n.attrs.role === "menuitem" && !n.attrs.disabled);
const press = (menu, key) => {
  const { type, fn } = menu.listeners.keydown;
  fn.call(menu, { type, key, preventDefault() {} });
};
const menuOf = () => dom.root.find((n) => n.attrs.role === "menu")[0];
const labels = () => items(dom.root).map((b) => b.textContent.trim());

beforeEach(() => {
  dom = fakeDom();
  menuBottom = 0;
  const proto = Object.getPrototypeOf(dom.root);
  proto.querySelectorAll = function (selector) {
    return selector === "button" ? this.tags("button") : items(this);
  };
  proto.querySelector = function (selector) {
    return this.querySelectorAll(selector)[0] || null;
  };
  proto.focus = function () {
    dom.document.activeElement = this;
  };
  proto.getBoundingClientRect = function () {
    return { top: 0, height: 0, bottom: this.has("fy-menu") ? menuBottom : 100 };
  };
  Object.defineProperty(proto, "dataset", { configurable: true, get() { return (this._ds ??= {}); } });
  dom.document.querySelector = () => null;
  vi.stubGlobal("document", dom.document);
});
afterEach(async () => {
  await act(() => render(null, dom.root));
  vi.unstubAllGlobals();
});

const mount = (vnode) => act(() => render(vnode, dom.root));
const rowProps = (extra) => ({
  row: { name: "Rosalía", because: null, genres: ["pop"], gidx: [0] },
  data: { c: [1] },
  listRef: { current: { getBoundingClientRect: () => ({ bottom: 100 }) } },
  onSelect() {}, onPlay() {}, onToggleMenu() {}, onMenuPick() {}, onHide() {}, onPreview() {},
  ...extra,
});

/* Dos teclas, en cada menú: Inicio al primero y Fin al último, también desde
   una fila intermedia. */
const cases = {
  "álbum": () => <AlbumMenu name="Motomami" anchor={null} onClose={() => {}} onPick={() => {}} onPhoto={() => {}} />,
  "lista": () => <ListMenu name="Verano" anchor={null} onClose={() => {}} onPick={() => {}} />,
  "artista de Para ti": () => <ArtistRow {...rowProps({ menuOpen: true })} />,
};

describe("Inicio y Fin en los menús", () => {
  for (const [name, view] of Object.entries(cases)) {
    it(`en el menú de ${name}`, async () => {
      await mount(view());
      const all = items(dom.root);
      expect(all.length).toBeGreaterThan(1);
      const menu = menuOf();
      all[1].focus();
      press(menu, "End");
      expect(dom.document.activeElement).toBe(all.at(-1));
      press(menu, "Home");
      expect(dom.document.activeElement).toBe(all[0]);
      all[0].focus();
      press(menu, "ArrowUp");
      expect(dom.document.activeElement).toBe(all.at(-1));
      press(menu, "ArrowDown");
      expect(dom.document.activeElement).toBe(all[0]);
    });
  }
});

describe("las mismas filas que el resto", () => {
  /* Cada vista registra solo sus glifos: pintar con los de Buscar dejaba la
     lista sin iconos (visto en la app, no en los tests). */
  it.each(Object.keys(cases))("cada fila del menú de %s lleva su icono", async (name) => {
    await mount(cases[name]());
    const rows = items(dom.root);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.find((n) => n.localName === "path").length, row.textContent.trim()).toBeGreaterThan(0);
    }
  });

  it("la lista y el álbum usan la fila rm__i, con el rojo en lo que borra", async () => {
    await mount(<ListMenu name="Verano" anchor={null} onClose={() => {}} onPick={() => {}} />);
    expect(items(dom.root).every((b) => b.has("rm__i"))).toBe(true);
    expect(items(dom.root).filter((b) => b.has("rm__i--bad")).map((b) => b.textContent.trim())).toEqual(["Borrar lista"]);
    await mount(<AlbumMenu name="Motomami" anchor={null} onClose={() => {}} onPick={() => {}} />);
    expect(items(dom.root).filter((b) => b.has("rm__i--bad")).map((b) => b.textContent.trim())).toEqual(["Quitar álbum de tu biblioteca"]);
  });

  it("el menú de la lista conserva todas sus entradas, «Mover a carpeta…» incluida", async () => {
    const onPick = vi.fn();
    await mount(<ListMenu name="Verano" anchor={null} onClose={() => {}} onPick={onPick} />);
    const wanted = listMenuItems();
    expect(labels()).toEqual(wanted.map(([, , text]) => text));
    expect(labels()).toContain("Mover a carpeta…");
    for (const [kind, , text] of wanted) {
      await act(() => tap(items(dom.root).find((b) => b.textContent.trim() === text)));
      expect(onPick).toHaveBeenLastCalledWith(kind);
    }
  });

  it("el menú del álbum: cola, lista, «Cambiar foto» y quitar, en el orden de los de canción", async () => {
    const onPick = vi.fn();
    const onPhoto = vi.fn();
    await mount(<AlbumMenu name="Motomami" anchor={null} onClose={() => {}} onPick={onPick} onPhoto={onPhoto} />);
    expect(labels()).toEqual([
      "Añadir a la cola", "Añadir a una lista…", "Cambiar foto", "Quitar álbum de tu biblioteca",
    ]);
    await act(() => tap(items(dom.root)[0]));
    expect(onPick).toHaveBeenLastCalledWith("queue");
    await act(() => tap(items(dom.root)[1]));
    expect(onPick).toHaveBeenLastCalledWith("list");
    await act(() => tap(items(dom.root)[2]));
    expect(onPhoto).toHaveBeenCalledTimes(1);
    await act(() => tap(items(dom.root)[3]));
    expect(onPick).toHaveBeenLastCalledWith("remove");
  });

  it("el menú del artista solo ofrece «Cambiar foto»", async () => {
    const onPhoto = vi.fn();
    await mount(<ArtistMenu name="Rosalía" anchor={null} onClose={() => {}} onPhoto={onPhoto} />);
    expect(labels()).toEqual(["Cambiar foto"]);
    await act(() => tap(items(dom.root)[0]));
    expect(onPhoto).toHaveBeenCalledTimes(1);
  });
});

describe("el menú de un artista en «Para ti»", () => {
  it("sigue haciendo «Buscar para descargar» y «No me interesa», con la fila de siempre", async () => {
    const onMenuPick = vi.fn();
    await mount(<ArtistRow {...rowProps({ menuOpen: true, onMenuPick })} />);
    expect(labels()).toEqual(["Buscar para descargar", "No me interesa"]);
    expect(items(dom.root).every((b) => b.has("rm__i"))).toBe(true);
    expect(items(dom.root).map((b) => b.has("rm__i--bad"))).toEqual([false, true]);
    await act(() => tap(items(dom.root)[0]));
    expect(onMenuPick).toHaveBeenLastCalledWith("search");
    await act(() => tap(items(dom.root)[1]));
    expect(onMenuPick).toHaveBeenLastCalledWith("hide");
  });

  it("se abre hacia arriba solo si abajo no cabe", async () => {
    menuBottom = 50;
    await mount(<ArtistRow {...rowProps({ menuOpen: true })} />);
    const menu = () => dom.root.find((n) => n.has("fy-menu"))[0];
    expect(menu().dataset.up).toBeUndefined();
    await mount(null);
    menuBottom = 500;
    await mount(<ArtistRow {...rowProps({ menuOpen: true })} />);
    expect(menu().dataset.up).toBe("");
  });

  it("lleva el foco a la primera opción al abrirse", async () => {
    await mount(<ArtistRow {...rowProps({ menuOpen: true })} />);
    expect(dom.document.activeElement).toBe(items(dom.root)[0]);
  });
});

describe("CSS", () => {
  it("foryou.css ya no define las filas del menú", () => {
    const css = readFileSync(new URL("../discover/foryou.css", import.meta.url), "utf8");
    expect(css).not.toMatch(/\.fy-menu\s+button/);
  });
});
