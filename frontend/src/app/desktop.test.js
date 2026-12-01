import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RAIL_COLLAPSED,
  RAIL_DEFAULT,
  RAIL_MAX,
  RAIL_MIN,
  clampPanel,
  clampRail,
  railWidth,
} from "./desktop.js";

describe("clampRail", () => {
  it("respeta el rango 200-320 y redondea", () => {
    expect(clampRail(100)).toBe(RAIL_MIN);
    expect(clampRail(9999)).toBe(RAIL_MAX);
    expect(clampRail(248.6)).toBe(249);
  });

  it("cae al ancho por defecto si no hay numero", () => {
    expect(clampRail(undefined)).toBe(RAIL_DEFAULT);
    expect(clampRail("no")).toBe(RAIL_DEFAULT);
  });
});

describe("clampPanel", () => {
  it("respeta el rango 280-520", () => {
    expect(clampPanel(100)).toBe(280);
    expect(clampPanel(9999)).toBe(520);
    expect(clampPanel(420)).toBe(420);
  });
});

describe("railWidth", () => {
  it("la compacta gana siempre, sin importar el ancho guardado", () => {
    expect(railWidth(true, RAIL_DEFAULT)).toBe(RAIL_COLLAPSED);
    expect(railWidth(true, 320)).toBe(RAIL_COLLAPSED);
    expect(railWidth(false, 260)).toBe(260);
  });
});

describe("los ajustes del escritorio se recuerdan al recargar", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  const loadWith = async (saved) => {
    vi.stubGlobal("localStorage", { getItem: (k) => saved[k] ?? null, setItem: () => {} });
    vi.resetModules();
    return import("./desktop.js");
  };

  it("lee el riel plegado y los dos anchos guardados al crearse", async () => {
    const d = await loadWith({
      "spitifo:rail-collapsed": "1",
      "spitifo:rail-width": "260",
      "spitifo:panel-width": "400",
    });
    expect(d.collapsedSetting.get()).toBe(true);
    expect(d.railSetting.get()).toBe(260);
    expect(d.panelSetting.get()).toBe(400);
  });

  it("sin nada guardado o con basura, vale el valor por defecto", async () => {
    const empty = await loadWith({});
    expect(empty.collapsedSetting.get()).toBe(false);
    expect(empty.railSetting.get()).toBe(RAIL_DEFAULT);
    expect(empty.panelSetting.get()).toBe(340);
    const junk = await loadWith({ "spitifo:rail-width": "ancho", "spitifo:panel-width": "x" });
    expect(junk.railSetting.get()).toBe(RAIL_DEFAULT);
    expect(junk.panelSetting.get()).toBe(340);
  });

  it("un almacen que lanza no rompe el arranque", async () => {
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("bloqueado"); } });
    vi.resetModules();
    const d = await import("./desktop.js");
    expect(d.collapsedSetting.get()).toBe(false);
    expect(d.railSetting.get()).toBe(RAIL_DEFAULT);
  });
});
