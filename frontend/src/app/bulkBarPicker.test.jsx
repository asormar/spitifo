import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import BulkBar from "./BulkBar.jsx";
import { selection } from "./selection.js";
import { fakeDom, tap } from "../shared/fakeDom.testkit.js";

/* La hoja se sustituye por una que solo guarda sus props: lo que se prueba
   aquí es el contrato de la barra con ella (qué aviso limpia la selección). */
const picker = vi.hoisted(() => ({ current: null }));
const show = vi.hoisted(() => vi.fn());
vi.mock("../listen/PlaylistPicker.jsx", () => ({
  default: (props) => {
    picker.current = props;
    return null;
  },
}));
vi.mock("../listen/ListenProvider.jsx", () => ({
  useListen: () => ({ ctx: { show }, model: { entries: [], byKey: new Map(), savedById: new Map() } }),
}));

let dom;

const openPicker = async () => {
  await act(() => render(<BulkBar view="library" />, dom.root));
  const button = dom.root.tags("button").find((b) => b.textContent.includes("Añadir a lista"));
  await act(() => tap(button));
  expect(picker.current).toBeTruthy();
};

beforeEach(() => {
  dom = fakeDom();
  dom.document.body.classList = { toggle() {}, remove() {} };
  vi.stubGlobal("document", dom.document);
  picker.current = null;
  show.mockClear();
  selection.clear();
  selection.toggle({ key: "k1", title: "Tema" });
});

afterEach(async () => {
  await act(() => render(null, dom.root));
  selection.clear();
  selection.scope = null;
  vi.unstubAllGlobals();
});

describe("la selección tras guardar en una lista desde la barra", () => {
  it("si guardar falla, al cerrar la hoja la selección sigue para reintentar", async () => {
    await openPicker();
    const msg = "No se pudo guardar «la selección». No se añadió a la lista. Inténtalo de nuevo.";
    act(() => picker.current.onNotice(msg, undefined, false));
    expect(show).toHaveBeenCalledWith(msg, undefined);
    act(() => picker.current.onClose());
    expect(selection.get().map((e) => e.key)).toEqual(["k1"]);
  });

  it("si se añadió, al cerrar la hoja la selección se limpia", async () => {
    await openPicker();
    act(() => picker.current.onNotice("Añadida a «Dos»"));
    act(() => picker.current.onClose());
    expect(selection.get()).toEqual([]);
  });
});
