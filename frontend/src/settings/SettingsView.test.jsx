import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred, fakeDom, json, tap } from "../shared/fakeDom.testkit.js";

vi.mock("./StorageSettings.jsx", () => ({ default: () => null }));
vi.mock("./YouTubeCookies.jsx", () => ({ default: () => null }));
vi.mock("../shared/viewport.js", () => ({ usePc: () => true, isPc: () => true }));
vi.mock("../app/useNav.js", () => ({ useNav: () => ({ openGuide: () => {}, tab: "home", pageOf: () => null }) }));
vi.mock("../import/ImportStrip.jsx", () => ({ default: () => null }));
vi.mock("../import/importStore.js", () => ({ useImports: (pick = (s) => s) => pick({ batches: [] }) }));
vi.mock("../shared/appVersion.js", () => ({ APP_VERSION: "1.0.0" }));

import SettingsView from "./SettingsView.jsx";

let dom, calls;
const settle = () => act(() => new Promise((done) => setTimeout(done, 0)));
const button = (name) => dom.root.tags("button").find((b) => b.textContent.includes(name));
const about = () => dom.root.find((n) => n.attrs["aria-labelledby"] === "settings-about")[0].textContent;

beforeEach(async () => {
  dom = fakeDom();
  calls = [];
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("fetch", vi.fn(() => {
    const reply = deferred();
    calls.push(reply);
    return reply.promise;
  }));
  await act(() => render(<SettingsView active focus={null} onClose={() => {}} />, dom.root));
});

afterEach(async () => {
  await act(() => render(null, dom.root));
  vi.unstubAllGlobals();
});

describe("«Buscar actualizaciones» siempre responde", () => {
  it.each([
    ["no se pudo", null, "No se pudo comprobar si hay una versión nueva."],
    ["al día", "1.0.0", "Tienes la última versión"],
    ["hay versión", "1.1.0", "Hay una versión nueva: v1.1.0"],
  ])("%s", async (_, version, text) => {
    calls[0].resolve(json(200, { version: "1.0.0" }));
    await settle();
    await act(() => tap(button("Buscar actualizaciones")));
    expect(about()).toContain("Buscando…");
    expect(about()).not.toContain("última versión");
    calls[1].resolve(json(200, { version }));
    await settle();
    expect(about()).toContain(text);
  });
});

describe("los grupos de opciones", () => {
  it("una sola parada de Tab por grupo y teclas en todos", () => {
    const groups = dom.root.find((n) => n.attrs.role === "radiogroup");
    expect(groups.length).toBeGreaterThanOrEqual(7);
    for (const g of groups) {
      const stops = g.find((n) => n.attrs.role === "radio" && Number(n.attrs.tabIndex ?? n.tabIndex) === 0);
      expect([g.attrs["aria-label"], stops.length]).toEqual([g.attrs["aria-label"], 1]);
      expect(g.listeners.keydown).toBeDefined();
    }
  });
});
