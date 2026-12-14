import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import PlaybackSettings from "./PlaybackSettings.jsx";
import { SKIP_SILENCE_KEY, skipSilence } from "./playbackSettings.js";
import { fakeDom, tap } from "../shared/fakeDom.testkit.js";

let dom, storage;

const switchEl = () =>
  dom.root.find((n) => n.attrs.role === "switch" && n.attrs["aria-label"] === "Saltar silencios")[0];

beforeEach(() => {
  const data = new Map();
  storage = {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, String(v)),
  };
  vi.stubGlobal("localStorage", storage);
  skipSilence.set(true);
  dom = fakeDom();
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("window", {});
});

afterEach(async () => {
  skipSilence.set(true);
  await act(() => render(null, dom.root));
  vi.unstubAllGlobals();
});

describe("PlaybackSettings: Saltar silencios", () => {
  it("renderiza el interruptor encendido, bajo Crossfade y sobre «Reproducción sin cortes»", async () => {
    await act(() => render(<PlaybackSettings />, dom.root));

    const sw = switchEl();
    expect(sw).toBeDefined();
    expect(sw.attrs["aria-checked"]).toBe("true");
    expect(dom.root.textContent).toContain("Saltar silencios");
    expect(dom.root.textContent).toContain(
      "Salta el silencio del principio y del final de cada canción. No cambia tus archivos.",
    );
    const text = dom.root.textContent;
    expect(text.indexOf("Crossfade")).toBeLessThan(text.indexOf("Saltar silencios"));
    expect(text.indexOf("Saltar silencios")).toBeLessThan(text.indexOf("Reproducción sin cortes"));
  });

  it("la fila entera es el interruptor: el texto va dentro y no hay otro control", async () => {
    await act(() => render(<PlaybackSettings />, dom.root));
    const sw = switchEl();
    expect(sw.localName).toBe("button");
    expect(sw.textContent).toContain("Salta el silencio del principio");
    expect(sw.tags("button")).toHaveLength(1);
    expect(dom.root.find((n) => n.attrs.role === "switch")).toHaveLength(2);
  });

  it("alternar el interruptor escribe «false»/«true» en la clave", async () => {
    await act(() => render(<PlaybackSettings />, dom.root));

    await act(() => tap(switchEl()));
    expect(storage.getItem(SKIP_SILENCE_KEY)).toBe("false");
    expect(switchEl().attrs["aria-checked"]).toBe("false");

    await act(() => tap(switchEl()));
    expect(storage.getItem(SKIP_SILENCE_KEY)).toBe("true");
    expect(switchEl().attrs["aria-checked"]).toBe("true");
  });
});
