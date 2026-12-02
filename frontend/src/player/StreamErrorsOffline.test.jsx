import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import StreamErrors from "./StreamErrors.jsx";
import { NavContext } from "../app/useNav.js";
import { fakeDom, tap } from "../shared/fakeDom.testkit.js";

/* R46: sin conexion, el aviso de un stream fallido ofrece «Ver tus descargas». */
const fake = vi.hoisted(() => ({ state: {}, online: true }));

vi.mock("./engine.js", () => ({
  engine: { getState: () => fake.state, subscribeState: () => () => {}, reloadAt: () => {} },
}));
vi.mock("./useEngine.js", () => ({ useEngine: (select) => select(fake.state) }));
vi.mock("../shared/online.js", () => ({ isOnline: () => fake.online, useOnline: () => fake.online }));

let dom;
const goTab = vi.fn();
const mount = async () => {
  dom = fakeDom();
  vi.stubGlobal("document", dom.document);
  await act(() =>
    render(
      <NavContext.Provider value={{ goTab }}>
        <StreamErrors />
      </NavContext.Provider>,
      dom.root
    )
  );
};

beforeEach(() => {
  goTab.mockClear();
  fake.state = { track: { key: "a", title: "Malamente", kind: "stream" }, stalled: false, failed: true };
});
afterEach(async () => {
  await act(() => render(null, dom.root));
  vi.unstubAllGlobals();
});

describe("un stream fallido (R46)", () => {
  it("sin conexion: el texto de siempre y «Ver tus descargas», que abre Tu biblioteca", async () => {
    fake.online = false;
    await mount();
    expect(dom.root.textContent).toContain("Sin conexión. «Malamente» no está descargada.");
    const button = dom.root.tags("button").find((b) => b.textContent === "Ver tus descargas");
    expect(button).toBeTruthy();
    await act(() => tap(button));
    expect(goTab).toHaveBeenCalledWith("library");
  });

  it("con conexion sigue siendo «Reintentar» y no ofrece las descargas", async () => {
    fake.online = true;
    await mount();
    expect(dom.root.textContent).toContain("No se pudo seguir reproduciendo.");
    expect(dom.root.textContent).toContain("Reintentar");
    expect(dom.root.textContent).not.toContain("Ver tus descargas");
  });
});
