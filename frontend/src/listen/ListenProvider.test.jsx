import { beforeEach, describe, expect, it, vi } from "vitest";
import render from "preact-render-to-string";
import ListenProvider, { useListen } from "./ListenProvider.jsx";
import { normalizeLibrary } from "./library.js";

/* Sin DOM no hay clics: se pinta el proveedor, se saca su `ctx` y se llama a
   las acciones. `calls` guarda el orden entre el adelanto y el reproductor. */
const calls = vi.hoisted(() => []);

vi.mock("../player/engine.js", () => ({
  prefetchKey: (key) => calls.push(["prefetch", key]),
  engine: {
    getState: () => ({ track: null, shuffle: false }),
    setShuffle: () => {},
    toggle: () => {},
    play: (track) => calls.push(["play", track.key]),
  },
}));

const file = (title) => ({
  key: `Banda/${title}.mp3`, kind: "audio", title, artist: "Banda", album: "Disco",
});
const files = [file("Uno"), file("Dos")];

function listen() {
  let api;
  function Grab() {
    api = useListen();
    return null;
  }
  const nav = { stack: [], getStack: () => [] };
  render(
    <ListenProvider files={files} nav={nav} storage={null}>
      <Grab />
    </ListenProvider>
  );
  return api;
}

/* La peticion de la pista que va a sonar sale justo antes de ponerla, y es la
   misma clave: el backend las junta en una sola bajada. */
const warmedThenPlayed = () => {
  expect(calls.map((c) => c[0])).toEqual(["prefetch", "play"]);
  expect(calls[0][1]).toBe(calls[1][1]);
};

describe("adelanto de la pista que se va a tocar", () => {
  const entries = normalizeLibrary(files);
  beforeEach(() => {
    calls.length = 0;
  });

  it("play", () => {
    listen().ctx.play(entries[1], null, entries, "library:");
    warmedThenPlayed();
  });

  it.each([false, true])("playGroup (shuffle %s)", (shuffle) => {
    listen().ctx.playGroup(entries, shuffle, "library:");
    warmedThenPlayed();
  });

  it("playMix", () => {
    listen().ctx.playMix("all");
    warmedThenPlayed();
  });

  it("resume from the start", () => {
    const items = entries.map((entry) => ({ entry, at: 0 }));
    listen().ctx.resume(items[1], items, "resume:");
    warmedThenPlayed();
    expect(calls[0][1]).toBe(entries[1].key);
  });

  /* A mitad, el reproductor pide su rango: el archivo entero competiria. */
  it("does not prefetch the whole file when resuming halfway", () => {
    const items = entries.map((entry) => ({ entry, at: 30 }));
    listen().ctx.resume(items[1], items, "resume:");
    expect(calls).toEqual([["play", entries[1].key]]);
  });

  it("does not prefetch a saved song without a file", () => {
    const stream = {
      key: "yt:abc", sid: "yt:abc", kind: "stream", title: "Nube", artist: "Banda",
      song: { id: "yt:abc", title: "Nube", artist: "Banda" },
    };
    listen().ctx.playGroup([stream], false, "library:");
    expect(calls.map((c) => c[0])).toEqual(["play"]);
  });
});
