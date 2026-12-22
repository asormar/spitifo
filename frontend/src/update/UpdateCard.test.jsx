import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDom, json, tap } from "../shared/fakeDom.testkit.js";
import UpdateCard, { AGAIN_MS, SKIP_KEY } from "./UpdateCard.jsx";
import { EVENT, install } from "./bridge.js";

const INFO = {
  available: true,
  current: "0.13.0",
  latest: "0.14.0",
  notes_url: "https://github.com/asormar/spitifo/releases/tag/v0.14.0",
  asset: { url: "https://github.com/asormar/spitifo/releases/download/v0.14.0/x.apk", sha256: "a".repeat(64), size: 30_400_000 },
};

let dom, store, reply, android;
const settle = () => act(() => new Promise((done) => setTimeout(done, 0)));
const text = () => dom.root.textContent;
const button = (name) => dom.root.tags("button").find((b) => b.textContent === name);
const progress = (detail) => act(() => window.dispatchEvent(new CustomEvent(EVENT, { detail })));

async function mount() {
  await act(() => render(<UpdateCard delay={0} />, dom.root));
  await settle();
  await settle();
}

beforeEach(() => {
  dom = fakeDom();
  store = new Map();
  reply = INFO;
  android = { installUpdate: vi.fn() };
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { SpitifoAndroid: android }));
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("localStorage", {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
  });
  vi.stubGlobal("fetch", vi.fn(async () => json(200, reply)));
});

afterEach(() => {
  render(null, dom.root);
  vi.unstubAllGlobals();
});

describe("la tarjeta de version nueva", () => {
  it("sin `available` no pinta nada", async () => {
    reply = { available: false, current: "0.13.0" };
    await mount();
    expect(text()).toBe("");
    expect(fetch).toHaveBeenCalledWith("/api/update");
  });

  it("con `available` avisa con la version y el tamano", async () => {
    await mount();
    expect(text()).toContain("Hay una versión nueva");
    expect(text()).toContain("spitifo 0.14.0 · 30,4 MB");
    expect(text()).toContain("Tu música y tus ajustes se conservan.");
  });

  it("con datos moviles avisa de lo que gasta la descarga", async () => {
    vi.stubGlobal("navigator", { connection: { type: "cellular" } });
    await mount();
    expect(text()).toContain("Estás usando datos móviles: la descarga gasta 30,4 MB.");
  });

  it("«Ahora no» la calla hasta la version siguiente", async () => {
    await mount();
    await act(() => tap(button("Ahora no")));
    expect(text()).toBe("");
    expect(store.get(SKIP_KEY)).toBe("0.14.0");

    render(null, dom.root);
    await mount();
    expect(text()).toBe("");

    render(null, dom.root);
    reply = { ...INFO, latest: "0.15.0" };
    await mount();
    expect(text()).toContain("Hay una versión nueva");
  });

  it("el progreso sigue los eventos spitifo:update", async () => {
    await mount();
    await act(() => tap(button("Actualizar")));
    expect(android.installUpdate).toHaveBeenCalledWith(INFO.asset.url, INFO.asset.sha256, "0.14.0");
    expect(text()).toContain("Descargando la versión 0.14.0");

    await progress({ phase: "download", progress: 0.44 });
    expect(text()).toContain("13,4 de 30,4 MB");
    expect(text()).toContain("44 %");
    expect(button("Ahora no")).toBeUndefined();

    await progress({ phase: "verify", progress: 1 });
    expect(text()).toContain("Comprobando la descarga");

    await progress({ phase: "install", progress: 1 });
    expect(text()).toContain("Lista para instalar");
    expect(text()).toContain("Android te pedirá confirmación");
  });

  it("un error de red se puede reintentar", async () => {
    await mount();
    await act(() => tap(button("Actualizar")));
    await progress({ phase: "error", progress: 0, error: "network" });
    expect(text()).toContain("No se pudo descargar");
    await act(() => tap(button("Reintentar")));
    expect(android.installUpdate).toHaveBeenCalledTimes(2);
    expect(text()).toContain("Descargando la versión 0.14.0");
  });

  it("solo la oferta se aparta del aviso de reproducción", async () => {
    await mount();
    const card = () => dom.root.find((n) => n.has?.("upd"))[0];
    expect(card().has("upd--offer")).toBe(true);
    await act(() => tap(button("Actualizar")));
    expect(card().has("upd--offer")).toBe(false);
  });

  it("un fallo que no es de la red no culpa a la conexión", async () => {
    await mount();
    await progress({ phase: "error", progress: 0, error: "other" });
    expect(text()).toContain("No se pudo actualizar");
    expect(text()).toContain("Sigues en la versión 0.13.0.");
    expect(text()).not.toContain("conexión");
    expect(button("Reintentar")).toBeTruthy();
  });

  it("un archivo que no coincide se borra y se puede descargar de nuevo", async () => {
    await mount();
    await progress({ phase: "error", progress: 0, error: "checksum" });
    expect(text()).toContain("No instalamos el archivo");
    expect(text()).toContain("Sigues en la versión 0.13.0.");
    await act(() => tap(button("Descargar de nuevo")));
    expect(android.installUpdate).toHaveBeenCalledTimes(1);
  });

  it("una confirmación pendiente se vuelve a abrir sin descargar", async () => {
    await mount();
    await act(() => tap(button("Actualizar")));
    await progress({ phase: "confirm", progress: 0.5 });
    expect(text()).toContain("Falta tu confirmación");
    await act(() => tap(button("Instalar")));
    expect(android.installUpdate).toHaveBeenCalledTimes(2);
    expect(text()).toContain("Lista para instalar");
    expect(text()).not.toContain("Descargando");
  });

  it("cancelar en Android vuelve al aviso", async () => {
    await mount();
    await act(() => tap(button("Actualizar")));
    await progress({ phase: "error", progress: 0, error: "cancelled" });
    expect(text()).toContain("Hay una versión nueva");
  });
});

describe("volver a mirar sin que nadie lo pida", () => {
  let onVisible, now;
  const comeBack = async () => {
    await act(() => onVisible());
    await settle();
    await settle();
  };

  beforeEach(() => {
    now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    dom.document.addEventListener = (type, fn) => type === "visibilitychange" && (onVisible = fn);
    reply = { available: false, current: "0.13.0" };
  });
  afterEach(() => vi.restoreAllMocks());

  it("al volver a la app encuentra la version que salio mientras tanto", async () => {
    await mount();
    expect(text()).toBe("");
    reply = INFO;
    now += AGAIN_MS;
    await comeBack();
    expect(text()).toContain("Hay una versión nueva");
  });

  it("no repite si se miro hace poco ni con la app en segundo plano", async () => {
    await mount();
    await comeBack();
    expect(fetch).toHaveBeenCalledTimes(1);
    now += AGAIN_MS;
    dom.document.visibilityState = "hidden";
    await comeBack();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("no cambia de version con una descarga en marcha", async () => {
    reply = INFO;
    await mount();
    await act(() => tap(button("Actualizar")));
    reply = { ...INFO, latest: "0.15.0" };
    now += AGAIN_MS;
    await comeBack();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(text()).toContain("Descargando la versión 0.14.0");
  });
});

describe("bridge en Windows", () => {
  beforeEach(() => {
    vi.stubGlobal("window", new EventTarget());
  });

  it("pide la instalacion por version y convierte el estado en eventos", async () => {
    vi.useFakeTimers();
    const seen = [];
    window.addEventListener(EVENT, (e) => seen.push(e.detail));
    const status = [{ phase: "download", progress: 0.5 }, { phase: "error", progress: 0, error: "checksum" }];
    fetch.mockImplementation(async (url) => json(200, url.endsWith("/status") ? status.shift() : { ok: true }));

    await install(INFO);
    expect(fetch).toHaveBeenNthCalledWith(1, "/api/update/install", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ version: "0.14.0" }),
    }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(seen).toEqual([{ phase: "download", progress: 0.5 }, { phase: "error", progress: 0, error: "checksum" }]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetch).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  it("si el backend rechaza la instalacion, es un error", async () => {
    const seen = [];
    window.addEventListener(EVENT, (e) => seen.push(e.detail));
    fetch.mockImplementation(async () => json(409, {}));
    await install(INFO);
    expect(seen).toEqual([{ phase: "error", progress: 0, error: "other" }]);
  });
});
