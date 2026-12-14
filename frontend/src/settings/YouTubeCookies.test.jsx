import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import YouTubeCookies from "./YouTubeCookies.jsx";
import { deferred, fakeDom, json, tap } from "../shared/fakeDom.testkit.js";

let dom, calls;

const settle = () => act(() => new Promise((done) => setTimeout(done, 0)));
const button = (name) => dom.root.tags("button").find((b) => b.textContent.includes(name));
const alert = () => dom.root.find((n) => n.attrs.role === "alert")[0];
const answer = async (call, status, body) => {
  call.reply.resolve(json(status, body));
  await settle();
};

beforeEach(() => {
  dom = fakeDom();
  calls = [];
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("fetch", vi.fn((url, opts) => {
    const reply = deferred();
    calls.push({ url, method: opts?.method || "GET", reply });
    return reply.promise;
  }));
});

afterEach(async () => {
  await act(() => render(null, dom.root));
  vi.unstubAllGlobals();
});

describe("Cookies de YouTube", () => {
  it("si no cargan, el error lleva «Reintentar», que vuelve a leerlas", async () => {
    await act(() => render(<YouTubeCookies />, dom.root));
    await answer(calls[0], 500, {});
    expect(alert().textContent).toContain("No se pudo leer el estado de las cookies.");
    expect(dom.root.textContent).toContain("No se pudo comprobar");
    expect(dom.root.textContent).not.toContain("Comprobando");
    await act(() => tap(button("Reintentar")));
    expect(calls).toHaveLength(2);
    expect(calls[1].method).toBe("GET");
    await answer(calls[1], 200, { configured: false });
    expect(alert()).toBeUndefined();
    expect(button("Importar cookies.txt")).toBeDefined();
  });

  it("un error al quitarlas no lleva «Reintentar»", async () => {
    await act(() => render(<YouTubeCookies />, dom.root));
    await answer(calls[0], 200, { configured: true, imported_at: null });
    await act(() => tap(button("Quitar")));
    await answer(calls[1], 500, {});
    expect(alert().textContent).toContain("No se pudo quitar las cookies.");
    expect(button("Reintentar")).toBeUndefined();
  });
});
