import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDom, tap } from "../shared/fakeDom.testkit.js";

const listen = vi.hoisted(() => ({ value: null }));
vi.mock("./ListenProvider.jsx", () => ({ useListen: () => listen.value }));

import SaveHeart from "./SaveHeart.jsx";
import { saved } from "./saved.js";

/* G1: el corazon de una cancion con archivo pregunta antes de borrarlo. */
const track = { key: "Nova/Volver.mp3", kind: "library", title: "Volver" };
const base = { key: track.key, title: "Volver", artist: "Nova" };
const SAVED = { ...base, key: "yt:abc", sid: "yt:abc", downloaded: false };

let root;
let ctx;
const mount = (entry, props) => {
  ctx = { openMenu: vi.fn(), show: vi.fn(), hideKeys: vi.fn(() => []), restoreFiles: vi.fn(), refreshLibrary: vi.fn() };
  listen.value = { ctx, model: { entries: [entry], byKey: new Map([[entry.key, entry]]) } };
  act(() => render(<SaveHeart {...props} />, root));
  return root.tags("button")[0];
};
const press = (heart) => act(async () => { tap(heart); });

beforeEach(() => {
  const dom = fakeDom();
  vi.stubGlobal("document", dom.document);
  root = dom.root;
});
afterEach(() => {
  act(() => render(null, root));
  vi.unstubAllGlobals();
});

describe("corazón de una canción guardada", () => {
  it("con archivo, abre la pregunta y no quita nada todavía", async () => {
    const heart = mount({ ...base, downloaded: true }, { track });
    expect(heart.attrs["aria-haspopup"]).toBe("dialog");
    await press(heart);
    expect(ctx.openMenu).toHaveBeenCalledWith(track.key, null, "delsong");
    expect(ctx.hideKeys).not.toHaveBeenCalled();
    expect(ctx.show).not.toHaveBeenCalled();
  });

  it("sin archivo, la quita al momento con su Deshacer, como siempre", async () => {
    saved.restore([{ id: SAVED.sid, title: "Volver" }]);
    const heart = mount(SAVED, { track: { key: SAVED.sid, sid: SAVED.sid, kind: "stream", title: "Volver" } });
    await press(heart);
    expect(ctx.openMenu).not.toHaveBeenCalled();
    expect(ctx.hideKeys).toHaveBeenCalledWith([SAVED.sid]);
    expect(ctx.show).toHaveBeenCalledWith("Se quitó «Volver»", expect.objectContaining({ label: "Deshacer" }));
  });

  it("la pregunta espera a que se cierre el menú que la pidió", async () => {
    const heart = mount({ ...base, downloaded: true }, { track });
    const order = [];
    ctx.openMenu.mockImplementation(() => order.push("pregunta"));
    await act(async () => { tap(heart); order.push("menú cerrado"); });
    expect(order).toEqual(["menú cerrado", "pregunta"]);
  });
});
