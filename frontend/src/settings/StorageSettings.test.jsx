import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import StorageSettings from "./StorageSettings.jsx";
import { deferred, fakeDom, json, tap } from "../shared/fakeDom.testkit.js";

const info = (connected, active = "local", connect = null) => ({
  active,
  providers: [{ id: "google", configured: true, connected }],
  connect,
});

let dom, calls, onChanged;

const settle = () => act(() => new Promise((done) => setTimeout(done, 0)));
const button = (name) => dom.root.tags("button").find((b) => b.textContent.includes(name));
const spinners = (node) => node.find((n) => n.has("sp")).length;
const posts = (path) => calls.filter((c) => c.url.endsWith(`/storage/${path}`));
const gets = () => calls.filter((c) => c.url.endsWith("/storage"));
const twice = (name) =>
  act(() => {
    tap(button(name));
    tap(button(name));
  });
const answer = async (call, status, body) => {
  call.reply.resolve(json(status, body));
  await settle();
};

const open = async (state) => {
  await act(() => render(<StorageSettings active onChanged={onChanged} />, dom.root));
  await answer(gets()[0], 200, state);
};

beforeEach(() => {
  dom = fakeDom();
  calls = [];
  onChanged = vi.fn();
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("window", {});
  vi.stubGlobal("fetch", vi.fn((url) => {
    const reply = deferred();
    calls.push({ url, reply });
    return reply.promise;
  }));
});

afterEach(async () => {
  await act(() => render(null, dom.root));
  vi.unstubAllGlobals();
});

describe("Google Drive mientras trabaja", () => {
  it("conectar: spinner dentro y un solo POST, tambien mientras relee el estado", async () => {
    await open(info(false));
    await twice("Google Drive");
    expect(posts("connect")).toHaveLength(1);
    expect(spinners(button("Google Drive"))).toBe(1);
    expect(button("Google Drive").attrs.disabled).toBeDefined();

    await answer(posts("connect")[0], 200, { auth_url: "https://accounts.example/x" });
    /* El POST ya volvio; falta la relectura. Sigue sin admitir toques. */
    await act(() => tap(button("Google Drive")));
    expect(posts("connect")).toHaveLength(1);
    expect(spinners(button("Google Drive"))).toBe(1);
    expect(button("Google Drive").attrs.disabled).toBeDefined();

    await answer(gets()[1], 200, info(false));
    expect(spinners(button("Google Drive"))).toBe(0);
    expect(button("Google Drive").attrs.disabled).toBeUndefined();
  });

  it("desconectar: spinner dentro, un solo POST y el mismo orden de siempre", async () => {
    await open(info(true));
    await twice("Desconectar Google Drive");
    expect(posts("disconnect")).toHaveLength(1);
    expect(spinners(button("Desconectar Google Drive"))).toBe(1);
    expect(button("Desconectar Google Drive").attrs.disabled).toBeDefined();
    expect(spinners(button("Conectada"))).toBe(0);

    await answer(posts("disconnect")[0], 200, {});
    await act(() => tap(button("Desconectar Google Drive")));
    /* La tarjeta de Drive tampoco arranca otra operacion a medias. */
    await act(() => tap(button("Conectada")));
    expect(calls.filter((c) => c.url.includes("/storage/"))).toHaveLength(1);
    expect(onChanged).not.toHaveBeenCalled();

    await answer(gets()[1], 200, info(false));
    expect(onChanged.mock.calls).toEqual([[{ sameStorage: true }]]);
    expect(button("Desconectar Google Drive")).toBeUndefined();
    expect(spinners(dom.root)).toBe(0);
  });

  it("usar un Drive ya conectado tampoco admite otro toque hasta releer", async () => {
    await open(info(true));
    await twice("Conectada");
    await answer(posts("use")[0], 200, {});
    await act(() => tap(button("Google Drive")));
    expect(posts("use")).toHaveLength(1);
    await answer(gets()[1], 200, info(true, "google"));
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("si falla, vuelve a admitir toques y el error sale como hoy", async () => {
    await open(info(false));
    await act(() => tap(button("Google Drive")));
    await answer(posts("connect")[0], 500, {});
    expect(spinners(dom.root)).toBe(0);
    expect(button("Google Drive").attrs.disabled).toBeUndefined();
    expect(dom.root.find((n) => n.attrs.role === "alert")[0].textContent).toBe(
      "No se pudo completar. Vuelve a intentarlo."
    );
    await act(() => tap(button("Google Drive")));
    expect(posts("connect")).toHaveLength(2);
  });
});

describe("un consentimiento que llega tarde", () => {
  const reopen = (active) => act(() => render(<StorageSettings active={active} onChanged={onChanged} />, dom.root));

  it.each([
    ["cancelado", "cancelled"],
    ["que habia fallado", "error"],
    ["sin flujo", "idle"],
  ])("el token llega tras un connect %s: al releer, la biblioteca se recarga", async (_, before) => {
    await open(info(true, "google", { state: before, provider: "google", error: null }));
    expect(onChanged).not.toHaveBeenCalled();
    await reopen(false);
    await reopen(true);
    await answer(gets()[1], 200, info(true, "google", { state: "connected", provider: "google", error: null }));
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("releer con el mismo flujo ya conectado no recarga otra vez", async () => {
    await open(info(true, "google", { state: "connected", provider: "google", error: null }));
    await reopen(false);
    await reopen(true);
    await answer(gets()[1], 200, info(true, "google", { state: "connected", provider: "google", error: null }));
    expect(onChanged).not.toHaveBeenCalled();
  });
});

describe("si no se puede leer el almacenamiento", () => {
  const alert = () => dom.root.find((n) => n.attrs.role === "alert")[0];

  it("el error lleva «Reintentar», que vuelve a leerlo", async () => {
    await act(() => render(<StorageSettings active onChanged={onChanged} />, dom.root));
    await answer(gets()[0], 500, {});
    expect(alert().textContent).toContain("No se pudo leer dónde está tu biblioteca.");
    await act(() => tap(button("Reintentar")));
    expect(gets()).toHaveLength(2);
    await answer(gets()[1], 200, info(false));
    expect(alert()).toBeUndefined();
    expect(button("Google Drive")).toBeDefined();
  });

  it("un error al conectar no lleva «Reintentar»", async () => {
    await open(info(false));
    await act(() => tap(button("Google Drive")));
    await answer(posts("connect")[0], 500, {});
    expect(alert()).toBeDefined();
    expect(button("Reintentar")).toBeUndefined();
  });
});
