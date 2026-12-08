import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PlaylistPicker from "./PlaylistPicker.jsx";
import { PickListSheet } from "./PlaylistTools.jsx";
import BulkBar from "../app/BulkBar.jsx";
import { selection } from "../app/selection.js";
import { songs } from "./home.js";
import { playlists } from "./playlists.js";
import { deferred, fakeDom, json, tap } from "../shared/fakeDom.testkit.js";

/* La hoja solo envuelve: sin portal ni gestos. */
vi.mock("../shared/Sheet.jsx", () => ({
  default: ({ children }) => <div>{children}</div>,
  SheetBar: ({ title }) => <div>{title}</div>,
}));
vi.mock("./saveSong.js", () => ({ maybeAutoDownload: vi.fn() }));
const library = vi.hoisted(() => ({ byKey: new Map() }));
vi.mock("./ListenProvider.jsx", () => ({ useListen: () => ({ ctx: {}, model: library }) }));

const song = (n) => [`k${n}`, { key: `k${n}`, artist: `A${n}`, album: `D${n}`, thumbKey: `k${n}.jpg` }];
library.byKey = new Map([
  ...[1, 2, 3, 4, 5].map(song),
  ["bare", { key: "bare", artist: "Sin", album: "Foto" }],
]);

const list = (id, name, keys, extra) => ({ id, name, keys, ...extra });
const LISTS = [
  list("four", "Cuatro", ["k1", "k2", "k3", "k4", "k5"]),
  list("two", "Dos", ["k1", "k2"]),
  list("none", "Sin portadas", ["bare"]),
  list("own", "Portada propia", ["k1", "k2", "k3", "k4"], { cover_key: "elegida.jpg" }),
  list("empty", "Vacia", []),
];

const record = { id: "saved:1", title: "Tema" };
let dom, saving, onNotice, onClose, writes;

const settle = () => act(() => vi.advanceTimersByTimeAsync(0));
const wait = (ms) => act(() => vi.advanceTimersByTimeAsync(ms));
const row = (name) => dom.root.tags("button").find((b) => b.textContent.includes(name));
const images = (node) => node.tags("img").map((i) => decodeURIComponent(i.attrs.src || i.src));
const cells = (node) => node.find((n) => n.has("cv")).length;
const spinners = (node) => node.find((n) => n.has("sp")).length;
const checks = (node) => node.find((n) => n.has("pl__ok")).length;
/* Dos toques seguidos, sin repintado en medio. */
const twice = (name) =>
  act(() => {
    tap(row(name));
    tap(row(name));
  });
const puts = (path) => writes.filter((url) => url.includes(path)).length;

const open = async (props) => {
  await act(() =>
    render(
      <PlaylistPicker songKey="k9" title="Tema" byKey={library.byKey} onNotice={onNotice} onClose={onClose} {...props} />,
      dom.root
    )
  );
  await settle();
};

beforeEach(async () => {
  vi.useFakeTimers();
  dom = fakeDom();
  saving = [];
  writes = [];
  onNotice = vi.fn();
  onClose = vi.fn();
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("fetch", vi.fn(async (url, init) => {
    if (!init) return json(200, { playlists: structuredClone(LISTS) });
    writes.push(url);
    if (!url.endsWith("/saved")) return json(200, JSON.parse(init.body));
    const reply = deferred();
    saving.push(reply);
    return reply.promise;
  }));
  await playlists.load(true);
});

afterEach(async () => {
  selection.clear();
  await act(() => render(null, dom.root));
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("añadir a una lista", () => {
  it("un doble toque guarda y añade una sola vez, con spinner y luego check", async () => {
    const add = vi.spyOn(playlists, "addKeys");
    await open({ savedRecord: record });

    await twice("Dos");
    expect(puts("/saved")).toBe(1);
    expect(row("Dos").attrs["aria-busy"]).toBeDefined();
    expect(spinners(row("Dos"))).toBe(1);

    /* Mientras tanto ni la misma fila ni otra admiten otro toque. */
    await act(() => tap(row("Cuatro")));
    await act(() => tap(row("Dos")));
    expect(puts("/saved")).toBe(1);
    expect(spinners(row("Cuatro"))).toBe(0);

    saving[0].resolve(json(200, {}));
    await settle();
    expect(add).toHaveBeenCalledTimes(1);
    expect(spinners(dom.root)).toBe(0);
    expect(checks(row("Dos"))).toBe(1);
    expect(onClose).not.toHaveBeenCalled();

    await wait(500);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onNotice.mock.calls).toEqual([["Añadida a «Dos»"]]);
  });

  it("sin nada que guardar, el doble toque tambien añade una vez", async () => {
    const add = vi.spyOn(playlists, "addKeys");
    await open();
    await twice("Dos");
    expect(add).toHaveBeenCalledTimes(1);
    expect(checks(row("Dos"))).toBe(1);
    await wait(500);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onNotice.mock.calls).toEqual([["Añadida a «Dos»"]]);
  });

  it("si guardar falla, la fila vuelve a admitir toques y el error sale como hoy", async () => {
    const add = vi.spyOn(playlists, "addKeys");
    await open({ savedRecord: record });
    await act(() => tap(row("Dos")));
    saving[0].resolve(json(500, {}));
    await settle();

    expect(onNotice).toHaveBeenCalledWith("No se pudo guardar «Tema». No se añadió a la lista. Inténtalo de nuevo.");
    expect(add).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(spinners(dom.root)).toBe(0);
    expect(row("Dos").attrs["aria-busy"]).toBeUndefined();

    await act(() => tap(row("Dos")));
    expect(puts("/saved")).toBe(2);
  });

  it("cerrada la hoja durante la espera, se avisa pero no se vuelve a cerrar", async () => {
    await open({ savedRecord: record });
    await act(() => tap(row("Dos")));
    await act(() => render(null, dom.root));
    saving[0].resolve(json(200, {}));
    await settle();
    await wait(500);
    expect(onNotice).toHaveBeenCalledWith("Añadida a «Dos»");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("cerrada la hoja con el check a la vista, no se vuelve a cerrar", async () => {
    await open();
    await act(() => tap(row("Dos")));
    await act(() => render(null, dom.root));
    await wait(500);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("«Crear» dos veces seguidas crea una sola lista", async () => {
    const create = vi.spyOn(playlists, "create");
    await open({ savedRecord: record });
    await act(() => tap(row("Nueva lista")));
    const input = dom.root.tags("input")[0];
    await act(() => {
      input.value = "Viaje";
      const { type, fn } = input.listeners.input || input.listeners.change;
      fn.call(input, { type, target: input });
    });
    const { type, fn } = dom.root.tags("form")[0].listeners.submit;
    const submit = () => fn.call(dom.root.tags("form")[0], { type, preventDefault() {} });
    await act(() => {
      submit();
      submit();
    });
    expect(puts("/saved")).toBe(1);
    expect(spinners(row("Nueva lista"))).toBe(1);
    saving[0].resolve(json(200, {}));
    await settle();
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe("mosaicos de portadas reales", () => {
  const expectImages = (node, names) => {
    const found = images(node);
    expect(found).toHaveLength(names.length);
    names.forEach((name, i) => expect(found[i]).toContain(name));
  };

  it("en «Añadir a una lista»: 4, 1, la propia o el color de siempre", async () => {
    await open();
    expectImages(row("Cuatro"), ["k1.jpg", "k2.jpg", "k3.jpg", "k4.jpg"]);
    expect(cells(row("Cuatro"))).toBe(4);
    expectImages(row("Dos"), ["k1.jpg"]);
    expect(cells(row("Dos"))).toBe(1);
    expectImages(row("Portada propia"), ["elegida.jpg"]);
    expect(cells(row("Portada propia"))).toBe(1);
    expectImages(row("Sin portadas"), []);
    expect(cells(row("Sin portadas"))).toBe(4);
    expect(row("Vacia").find((n) => n.has("mos--empty"))).toHaveLength(1);
  });

  it("en la hoja de la seleccion multiple, lo mismo", async () => {
    await act(() =>
      render(<PickListSheet title="Añadir 2 a una lista" lists={LISTS} onPick={() => {}} onClose={() => {}} />, dom.root)
    );
    expectImages(row("Cuatro"), ["k1.jpg", "k2.jpg", "k3.jpg", "k4.jpg"]);
    expectImages(row("Dos"), ["k1.jpg"]);
    expect(cells(row("Dos"))).toBe(1);
    expectImages(row("Portada propia"), ["elegida.jpg"]);
    expect(row("Sin portadas").find((n) => n.has("mos--empty"))).toHaveLength(1);
  });
});

/* X36: la selección de PC abre la misma hoja que el menú de una canción. */
describe("la hoja de la selección usa la hoja de PlaylistPicker", () => {
  it("mosaico, nombre y número de canciones; al elegir, ✓ y todas las claves una sola vez", async () => {
    const add = vi.spyOn(playlists, "addKeys");
    dom.document.body.classList = { toggle() {}, remove() {} };
    selection.toggle({ key: "k1" });
    selection.toggle({ key: "k2" });
    await act(() => render(<BulkBar view="library" />, dom.root));
    await settle();

    const addToList = dom.root.tags("button").find((b) => b.textContent.includes("Añadir a playlist"));
    await act(() => tap(addToList));
    await settle();

    expect(dom.root.textContent).toContain("Añadir a una lista");
    const found = images(row("Cuatro"));
    expect(found).toHaveLength(4);
    ["k1.jpg", "k2.jpg", "k3.jpg", "k4.jpg"].forEach((name, i) => expect(found[i]).toContain(name));
    expect(cells(row("Cuatro"))).toBe(4);
    expect(row("Cuatro").textContent).toContain(songs(5));
    expect(row("Dos").textContent).toContain(songs(2));

    await twice("Dos");
    expect(add).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith("two", ["k1", "k2"]);
    expect(checks(row("Dos"))).toBe(1);
    expect(spinners(dom.root)).toBe(0);
    /* Con el ✓ a la vista la selección sigue; al cerrarse la hoja se limpia. */
    expect(selection.get()).toHaveLength(2);

    await wait(500);
    expect(selection.get()).toHaveLength(0);
    expect(row("Dos")).toBeUndefined();
  });

  it("con varias canciones el aviso va en plural", async () => {
    await open({ songKey: undefined, songKeys: ["k1", "k9"], heading: "Añadir a una lista" });
    await twice("Dos");
    await wait(500);
    expect(onNotice.mock.calls).toEqual([["Añadidas a «Dos»"]]);
  });
});
