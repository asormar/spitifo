import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindAndroidMedia } from "./androidMedia.js";
import { forgetMissing, recentTracks, replayLast } from "./androidRecent.js";

const FILE = { key: "a.mp3", src: "/api/audio?key=a.mp3", title: "A", kind: "library" };
const OTHER = { key: "b.mp3", src: "/api/audio?key=b.mp3", title: "B", kind: "library" };
const STREAM = { key: "stream:x", src: "/api/stream?url=x", title: "X", kind: "stream" };

const fakeBridge = (tracks, over = {}) => ({
  mediaUpdate: vi.fn(),
  mediaClear: vi.fn(),
  recentTracks: vi.fn(() => JSON.stringify(tracks)),
  forgetTracks: vi.fn(),
  ...over,
});
const fakeEngine = (track = null) => {
  let state = { track, queue: track ? [track] : [], index: track ? 0 : -1, playing: false, time: 0, duration: 0 };
  const subs = new Set();
  return {
    getState: () => state,
    subscribe: (fn) => (subs.add(fn), () => subs.delete(fn)),
    set: (patch) => {
      state = { ...state, ...patch };
      subs.forEach((fn) => fn());
    },
    play: vi.fn(),
    resume: vi.fn(),
  };
};

let events;
beforeEach(() => {
  events = [];
  vi.stubGlobal("window", {
    addEventListener: (type, fn) => events.push(fn),
    removeEventListener: () => {},
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("volver a poner la ultima cancion", () => {
  it("pone la mas nueva cuando no hay nada cargado", () => {
    const engine = fakeEngine();
    expect(replayLast(engine, fakeBridge([FILE, STREAM]))).toBe(true);
    expect(engine.play).toHaveBeenCalledExactlyOnceWith(FILE);
  });

  it("con una sesion a medias la sigue, sin perder la cola", () => {
    const engine = fakeEngine(STREAM);
    expect(replayLast(engine, fakeBridge([FILE]))).toBe(true);
    expect(engine.resume).toHaveBeenCalledTimes(1);
    expect(engine.play).not.toHaveBeenCalled();
  });

  it("sin canciones, con datos rotos o con un shell anterior no hace nada", () => {
    const engine = fakeEngine();
    expect(replayLast(engine, fakeBridge([]))).toBe(false);
    expect(replayLast(engine, fakeBridge([], { recentTracks: () => "{roto" }))).toBe(false);
    expect(replayLast(engine, { mediaUpdate() {} })).toBe(false);
    expect(recentTracks(fakeBridge([{ key: "sin-src" }, null]))).toEqual([]);
    expect(engine.play).not.toHaveBeenCalled();
  });

  it.each(["replay", "play"])("la orden «%s» del widget la pone al abrir la app", (command) => {
    window.SpitifoAndroid = fakeBridge([FILE], { takeMediaCommand: vi.fn(() => command) });
    const engine = fakeEngine();
    bindAndroidMedia(engine);
    expect(engine.play).toHaveBeenCalledExactlyOnceWith(FILE);
  });
});

describe("la pista que se manda a Kotlin", () => {
  const sent = (bridge) => bridge.mediaUpdate.mock.calls.map(([json]) => JSON.parse(json));

  it("va entera al cambiar y no se repite en cada informe", () => {
    const bridge = (window.SpitifoAndroid = fakeBridge([]));
    const engine = fakeEngine(FILE);
    bindAndroidMedia(engine);
    engine.set({ playing: true });
    engine.set({ track: STREAM });
    expect(sent(bridge).map((p) => [p.id, p.track ?? null])).toEqual([
      ["a.mp3", FILE],
      ["a.mp3", null],
      ["stream:x", STREAM],
    ]);
  });

  it("vuelve a ir despues de quedarse sin pista", () => {
    const bridge = (window.SpitifoAndroid = fakeBridge([]));
    const engine = fakeEngine(FILE);
    bindAndroidMedia(engine);
    engine.set({ track: null });
    engine.set({ track: FILE });
    expect(sent(bridge).at(-1).track).toEqual(FILE);
  });
});

describe("olvidar lo que ya no esta", () => {
  it("olvida solo los archivos que faltan en la biblioteca", () => {
    const bridge = fakeBridge([FILE, STREAM, OTHER]);
    forgetMissing([{ key: "b.mp3" }], bridge);
    expect(bridge.forgetTracks).toHaveBeenCalledExactlyOnceWith(JSON.stringify(["a.mp3"]));
  });

  it("no llama a Kotlin si estan todas o no hay archivos", () => {
    const all = fakeBridge([FILE]);
    forgetMissing([{ key: "a.mp3" }], all);
    const streams = fakeBridge([STREAM]);
    forgetMissing([], streams);
    expect(all.forgetTracks).not.toHaveBeenCalled();
    expect(streams.forgetTracks).not.toHaveBeenCalled();
  });
});
