import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PlaylistPicker from "./PlaylistPicker.jsx";
import { PickListSheet } from "./PlaylistTools.jsx";
import BulkBar from "../app/BulkBar.jsx";
import { selection } from "../app/selection.js";
import { songs } from "./home.js";
import { playlists } from "./playlists.js";
import { saved } from "./saved.js";
import { deferred, fakeDom, json, tap } from "../shared/fakeDom.testkit.js";

/* La hoja solo envuelve: sin portal ni gestos. */
vi.mock("../shared/Sheet.jsx", () => ({
  default: ({ children }) => <div>{children}</div>,
  SheetBar: ({ title }) => <div>{title}</div>,
}));
vi.mock("../settings/autoDownload.js", () => ({ autoDownload: { get: () => false } }));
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

/* Un stream de Buscar que aun no esta guardado: su id sale del video. */
const result = { source: "ytdlp", source_id: "abcdefghijk", title: "Tema", artist: "Artista", extra: {} };
const SID = "yt:abcdefghijk";
let dom, saving, onNotice, onClose, writes;

const settle = () => act(() => vi.advanceTimersByTimeAsync(0));
const wait = (ms) => act(() => vi.advanceTimersByTimeAsync(ms));
const row = (name) => dom.root.tags("button").find((b) => b.textContent.includes(name));
const images = (node) => node.tags("img").map((i) => decodeURIComponent(i.attrs.src || i.src));
const cells = (node) => node.find((n) => n.has("cv")).length;
const spinners = (node) => node.find((n) => n.has("sp")).length;
const checks = (node) => node.find((n) => n.has("pl__ok")).length;
/* Dos toques seguidos, sin repintado en medio. */
const twice = async (name) => {
  await act(() => {
    tap(row(name));
    tap(row(name));
  });
  /* Resolver y guardar es asincrono: la peticion sale un instante despues. */
  await settle();
};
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
    if (!url.endsWith("/saved")) return json(200, init.body ? JSON.parse(init.body) : {});
    const reply = deferred();
    saving.push(reply);
    return reply.promise;
  }));
  saved.hide([SID]);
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
    await open({ results: [result] });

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
    expect(onNotice.mock.calls).toEqual([
      ["Añadida a «Dos» y guardada en tu biblioteca", { label: "Deshacer", run: expect.any(Function) }],
    ]);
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
    await open({ results: [result] });
    await act(() => tap(row("Dos")));
    await settle();
    saving[0].resolve(json(500, {}));
    await settle();

    expect(onNotice).toHaveBeenCalledWith("No se pudo guardar «Tema». No se añadió a la lista. Inténtalo de nuevo.");
    expect(add).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(spinners(dom.root)).toBe(0);
    expect(row("Dos").attrs["aria-busy"]).toBeUndefined();

    await act(() => tap(row("Dos")));
    await settle();
    expect(puts("/saved")).toBe(2);
  });

  it("cerrada la hoja durante la espera, se avisa pero no se vuelve a cerrar", async () => {
    await open({ results: [result] });
    await act(() => tap(row("Dos")));
    await settle();
    await act(() => render(null, dom.root));
    saving[0].resolve(json(200, {}));
    await settle();
    await wait(500);
    expect(onNotice).toHaveBeenCalledWith("Añadida a «Dos» y guardada en tu biblioteca", expect.any(Object));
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
    await open({ results: [result] });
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
    await settle();
    expect(puts("/saved")).toBe(1);
    expect(spinners(row("Nueva lista"))).toBe(1);
    saving[0].resolve(json(200, {}));
    await settle();
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe("añadir un resultado sin guardar: guarda y añade, y deshacer revierte las dos cosas", () => {
  const keysOf = (id) => playlists.getState().list.find((p) => p.id === id).keys;
  const finish = async () => {
    await act(() => tap(row("Dos")));
    await settle();
    saving[0].resolve(json(200, {}));
    await settle();
  };

  it("guarda el tema, lo mete en la lista con su id y lo dice en el aviso", async () => {
    await open({ results: [result] });
    await finish();
    expect(saved.getState().byId.has(SID)).toBe(true);
    expect(keysOf("two")).toEqual(["k1", "k2", SID]);
  });

  it("Deshacer lo saca de la lista y lo quita de la biblioteca", async () => {
    await open({ results: [result] });
    await finish();
    const [, undo] = onNotice.mock.calls[0];
    writes.length = 0;
    await act(() => undo.run());
    await settle();
    expect(keysOf("two")).toEqual(["k1", "k2"]);
    expect(saved.getState().byId.has(SID)).toBe(false);
    expect(puts("/saved/remove")).toBe(1);
  });

  it("si ya estaba guardado no lo vuelve a guardar y el aviso no ofrece deshacer", async () => {
    saved.upsert({ id: SID, title: "Tema" });
    await open({ results: [result] });
    await act(() => tap(row("Dos")));
    await settle();
    expect(puts("/saved")).toBe(0);
    expect(keysOf("two")).toEqual(["k1", "k2", SID]);
    expect(onNotice.mock.calls).toEqual([["Añadida a «Dos»"]]);
  });

  it("deshacer una lista nueva borra la lista si se queda vacia", async () => {
    await open({ results: [result] });
    await act(() => tap(row("Nueva lista")));
    const input = dom.root.tags("input")[0];
    await act(() => {
      input.value = "Viaje";
      const { type, fn } = input.listeners.input || input.listeners.change;
      fn.call(input, { type, target: input });
    });
    const { type, fn } = dom.root.tags("form")[0].listeners.submit;
    await act(() => fn.call(dom.root.tags("form")[0], { type, preventDefault() {} }));
    await settle();
    saving[0].resolve(json(200, {}));
    await settle();
    expect(playlists.getState().list.some((p) => p.name === "Viaje")).toBe(true);
    await act(() => onNotice.mock.calls[0][1].run());
    await settle();
    expect(playlists.getState().list.some((p) => p.name === "Viaje")).toBe(false);
  });

  it("un disco entero se guarda en una sola petición y avisa de lo que solo tiene 30 s", async () => {
    const other = { ...result, source_id: "bcdefghijkl", title: "Otro" };
    const preview = { source: "itunes", source_id: "9", title: "Avance", extra: {} };
    await open({ results: [result, other, preview] });
    await finish();
    expect(puts("/saved")).toBe(1);
    expect(keysOf("two")).toEqual(["k1", "k2", SID, "yt:bcdefghijkl"]);
    expect(onNotice.mock.calls[0][0]).toBe(
      "Añadidas a «Dos» y guardadas en tu biblioteca · 1 sin añadir (solo 30 s)"
    );
    saved.hide(["yt:bcdefghijkl"]);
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
