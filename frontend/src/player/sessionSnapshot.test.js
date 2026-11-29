import { afterEach, describe, expect, it, vi } from "vitest";
import { createEngine } from "./engine.js";
import { clearSnapshot, readSnapshot, writeSnapshot } from "./sessionSnapshot.js";

const fakeStorage = (values = {}) => ({
  getItem: (k) => (k in values ? values[k] : null),
  setItem: (k, v) => { values[k] = v; },
  removeItem: (k) => { delete values[k]; },
});

const track = (key) => ({ key, src: `/audio/${key}`, title: key, kind: "library" });

const fakeAudio = () => ({ addEventListener() {} });

describe("sessionSnapshot", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("guarda y lee la pista, la cola y la posicion", () => {
    vi.stubGlobal("localStorage", fakeStorage());
    const A = track("a");
    const B = track("b");
    writeSnapshot(A, [A, B], 42.5);
    const snap = readSnapshot();
    expect(snap.track).toEqual(A);
    expect(snap.queue).toEqual([A, B]);
    expect(snap.index).toBe(0);
    expect(snap.time).toBe(42.5);
  });

  it("sin pista, borra el snapshot en vez de guardar uno vacio", () => {
    const values = {};
    vi.stubGlobal("localStorage", fakeStorage(values));
    writeSnapshot(track("a"), [track("a")], 0);
    expect(readSnapshot()).not.toBeNull();
    writeSnapshot(null, [], 0);
    expect(values["spitifo:session"]).toBeUndefined();
    expect(readSnapshot()).toBeNull();
  });

  it("una cola enorme se recorta: el snapshot se queda ligero", () => {
    vi.stubGlobal("localStorage", fakeStorage());
    const many = Array.from({ length: 500 }, (_, i) => track(`t${i}`));
    writeSnapshot(many[300], many, 10);
    const snap = readSnapshot();
    expect(snap.queue.length).toBeLessThanOrEqual(200);
    /* La pista que sonaba sigue en la cola recortada, con su indice correcto. */
    expect(snap.queue[snap.index].key).toBe("t300");
  });

  it("sin almacenamiento (lleno o bloqueado), no rompe: simplemente no hay nada que leer", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("bloqueado"); },
      setItem: () => { throw new Error("bloqueado"); },
      removeItem: () => { throw new Error("bloqueado"); },
    });
    expect(() => writeSnapshot(track("a"), [track("a")], 0)).not.toThrow();
    expect(readSnapshot()).toBeNull();
    expect(() => clearSnapshot()).not.toThrow();
  });

  it("una version distinta o una pista incompleta no se usan para retomar", () => {
    const values = { "spitifo:session": JSON.stringify({ v: 999, track: track("a"), queue: [], time: 0 }) };
    vi.stubGlobal("localStorage", fakeStorage(values));
    expect(readSnapshot()).toBeNull();

    values["spitifo:session"] = JSON.stringify({ v: 1, track: { key: "a" }, queue: [], time: 0 });
    expect(readSnapshot()).toBeNull();

    values["spitifo:session"] = "{not json";
    expect(readSnapshot()).toBeNull();
  });

  it("conserva aleatorio y repetir, y restaurar no vuelve a barajar", () => {
    vi.stubGlobal("localStorage", fakeStorage());
    const queue = ["c", "a", "b"].map(track);
    writeSnapshot(queue[1], queue, 7, { shuffle: true, repeat: "one" });
    const snap = readSnapshot();
    const engine = createEngine({ createAudio: fakeAudio, random: () => 0 });
    engine.restore(snap.track, snap.queue, snap.index, snap.time, snap);
    const state = engine.getState();
    expect(state.shuffle).toBe(true);
    expect(state.repeat).toBe("one");
    expect(state.queue.map((t) => t.key)).toEqual(["c", "a", "b"]);
    expect(state.index).toBe(1);
    expect(state.track.key).toBe("a");
  });

  /* Motor real, guardado y vuelta a abrir: lo que queda tras apagar el
     aleatorio en el motor restaurado. */
  const reopen = (engine) => {
    const s = engine.getState();
    writeSnapshot(s.track, s.queue, 0, s, engine.getOriginal?.());
    const snap = readSnapshot();
    const next = createEngine({ createAudio: fakeAudio });
    next.restore(snap.track, snap.queue, snap.index, snap.time, snap);
    return next;
  };
  const player = () =>
    createEngine({
      createAudio: () => ({ addEventListener() {}, pause() {}, load() {}, play() {} }),
      fetchFn: () => Promise.resolve(),
      random: () => 0.5,
    });
  const keys = (engine) => engine.getState().queue.map((t) => t.key).join("");

  it("apagar aleatorio tras restaurar devuelve el orden de usuario", () => {
    vi.stubGlobal("localStorage", fakeStorage());
    const queue = ["a", "b", "c", "d"].map(track);
    const engine = player();
    engine.setShuffle(true);
    engine.play(queue[0], { queue });
    expect(keys(engine)).not.toBe("abcd");
    const shuffled = keys(engine);

    /* Dos reaperturas seguidas: el orden no se pierde al volver a guardar. */
    const again = reopen(reopen(engine));
    expect(keys(again)).toBe(shuffled);
    /* Solo posiciones, no las pistas repetidas. */
    const { order } = readSnapshot();
    again.setShuffle(false);
    expect(keys(again)).toBe("abcd");
    expect(again.getState().index).toBe(0);
    expect(order.map((i) => shuffled[i]).join("")).toBe("abcd");
  });

  it("con la cola recortada, el orden de usuario es el de las pistas guardadas", () => {
    vi.stubGlobal("localStorage", fakeStorage());
    const many = Array.from({ length: 500 }, (_, i) => track(`t${i}`));
    const engine = player();
    engine.setShuffle(true);
    engine.play(many[300], { queue: many });
    const again = reopen(engine);
    const kept = new Set(again.getState().queue.map((t) => t.key));
    again.setShuffle(false);
    expect(again.getState().queue.map((t) => t.key)).toEqual(
      many.map((t) => t.key).filter((k) => kept.has(k))
    );
    expect(kept.size).toBe(200);
  });

  it("una pista repetida en la cola no se pierde al restaurar", () => {
    vi.stubGlobal("localStorage", fakeStorage());
    const queue = ["a", "b", "c", "b"].map(track);
    const engine = player();
    engine.setShuffle(true);
    engine.play(queue[0], { queue });
    const again = reopen(engine);
    again.setShuffle(false);
    expect(keys(again)).toBe("abcb");
  });

  it("sin aleatorio no se guarda ningun orden", () => {
    vi.stubGlobal("localStorage", fakeStorage());
    const engine = player();
    engine.play(track("a"), { queue: [track("a"), track("b")] });
    reopen(engine);
    expect(readSnapshot()).not.toHaveProperty("order");
  });

  it.each([
    ["no es una lista", "3210"],
    ["es un objeto", { length: 4 }],
    ["le faltan posiciones", [1, 0]],
    ["le sobran posiciones", [3, 2, 1, 0, 0]],
    ["repite una posicion", [0, 0, 1, 2]],
    ["se sale de la cola", [0, 1, 2, 9]],
    ["trae texto", ["length", 1, 2, 3]],
    ["trae nulos", [null, 1, 2, 3]],
  ])("un orden guardado que %s se ignora", (_, order) => {
    const queue = ["c", "a", "d", "b"].map(track);
    const engine = player();
    engine.restore(queue[0], queue, 0, 0, { shuffle: true, order });
    expect(engine.getState().shuffle).toBe(true);
    engine.setShuffle(false);
    expect(keys(engine)).toBe("cadb");
  });

  it("una sesion antigua sin esos campos carga con los valores por defecto", () => {
    const old = { v: 1, track: track("a"), queue: [track("a")], index: 0, time: 3 };
    vi.stubGlobal("localStorage", fakeStorage({ "spitifo:session": JSON.stringify(old) }));
    const snap = readSnapshot();
    expect(snap).not.toBeNull();
    const engine = createEngine({ createAudio: fakeAudio });
    engine.restore(snap.track, snap.queue, snap.index, snap.time, snap);
    expect(engine.getState()).toMatchObject({ shuffle: false, repeat: "off", time: 3 });
  });

  it("clearSnapshot quita el snapshot guardado", () => {
    const values = {};
    vi.stubGlobal("localStorage", fakeStorage(values));
    writeSnapshot(track("a"), [track("a")], 0);
    clearSnapshot();
    expect(readSnapshot()).toBeNull();
  });
});
