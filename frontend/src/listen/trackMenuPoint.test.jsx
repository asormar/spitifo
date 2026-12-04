import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDom } from "../shared/fakeDom.testkit.js";

/* R59: el clic derecho en una canción de la biblioteca deja `point` en la
   entrada `menu` de la pila (SongRow → openMenu). El menú tiene que recibirlo
   para abrirse en el puntero y no junto al botón ⋯. */
const fake = vi.hoisted(() => ({ menu: null }));
vi.mock("../download/ResultMenu.jsx", () => ({
  MenuSurface: (props) => { fake.menu = props; return null; },
  MenuBody: () => null,
}));
vi.mock("./saved.js", () => ({ useSaved: (sel) => sel({ byId: new Map() }) }));
vi.mock("./cards.jsx", () => ({ Cover: () => null }));
vi.mock("../shared/viewport.js", () => ({ usePc: () => true }));

import Overlays from "./Overlays.jsx";

const entry = { key: "a/b/c.mp3", title: "Saoko", artist: "ROSALÍA", album: "MOTOMAMI" };
const byKey = new Map([[entry.key, entry]]);
const POINT = { x: 300, y: 120 };

let root;
beforeEach(() => {
  fake.menu = null;
  const dom = fakeDom();
  vi.stubGlobal("document", dom.document);
  root = dom.root;
});
afterEach(async () => {
  await act(() => render(null, root));
  vi.unstubAllGlobals();
});

const mount = (top) =>
  act(() => render(<Overlays top={top} byKey={byKey} back={() => {}} replace={() => {}} goTo={() => {}} show={() => {}} />, root));

describe("menú de una canción de la biblioteca", () => {
  it("con clic derecho recibe el punto del puntero", async () => {
    await mount({ type: "menu", key: entry.key, anchor: {}, point: POINT });
    expect(fake.menu?.point).toEqual(POINT);
  });

  it("desde el botón ⋯ no lleva punto y se ancla al botón", async () => {
    const anchor = {};
    await mount({ type: "menu", key: entry.key, anchor });
    expect(fake.menu.anchor).toBe(anchor);
    expect(fake.menu.point).toBeUndefined();
  });
});
