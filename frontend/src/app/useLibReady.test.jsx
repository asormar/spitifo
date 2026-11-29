import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saved } from "../listen/saved.js";
import { useLibReady } from "./useLibReady.js";

/* App con la biblioteca vacia y el reintento rendido: las guardadas pueden
   llegar despues, y entonces hay algo que ensenar. */
describe("useLibReady", () => {
  /* El componente no pinta nada: al contenedor le basta con estar vacio. */
  const root = { nodeType: 1, childNodes: [], firstChild: null };
  let seen;
  function Probe({ lib, stalled }) {
    seen = useLibReady(lib, stalled);
    return null;
  }
  const show = (lib, stalled) => act(() => render(<Probe lib={lib} stalled={stalled} />, root));

  beforeEach(() => vi.stubGlobal("document", {}));
  afterEach(() => {
    act(() => render(null, root));
    saved.hide([...saved.getState().byId.keys()]);
    vi.unstubAllGlobals();
  });

  it.each([
    ["sin consultar", null, false, false],
    ["vacia y al dia", [], false, true],
    ["vacia y rendida", [], true, false],
    ["con archivos y rendida", [{ key: "A/a.mp3" }], true, true],
  ])("%s", (_, lib, stalled, ready) => {
    show(lib, stalled);
    expect(seen).toBe(ready);
  });

  it("se entera cuando llegan las guardadas, sin otro cambio en App", () => {
    const lib = [];
    show(lib, true);
    expect(seen).toBe(false);
    act(() => saved.upsert({ id: "s1" }));
    expect(seen).toBe(true);
    act(() => saved.hide(["s1"]));
    expect(seen).toBe(false);
  });
});
