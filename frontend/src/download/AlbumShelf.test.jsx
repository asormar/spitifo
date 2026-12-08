import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDom } from "../shared/fakeDom.testkit.js";

/* Sin jsdom: el estante de álbumes en un DOM mínimo. */
let sounding = { source: null, playing: false };
vi.mock("../player/engine.js", () => ({
  engine: { subscribeState: () => () => {}, getState: () => sounding },
}));

import AlbumShelf from "./AlbumShelf.jsx";
import { albumSource } from "../listen/library.js";

const albums = [
  { id: 1, artist: "ROSALÍA", title: "MOTOMAMI" },
  { id: 2, artist: "ROSALÍA", title: "El mal querer" },
];

let root;
beforeEach(() => {
  const dom = fakeDom();
  vi.stubGlobal("document", dom.document);
  root = dom.root;
});
afterEach(async () => {
  await act(() => render(null, root));
  vi.unstubAllGlobals();
});

const marked = async (source, playing = true) => {
  sounding = { source, playing };
  await act(() => render(<AlbumShelf albums={albums} onOpen={() => {}} />, root));
  return root.find((n) => n.has("is-current")).map((n) => n.find((c) => c.has("alcard__t"))[0].textContent);
};

describe("discografía: el álbum que suena", () => {
  it("marca su tarjeta y ninguna otra", async () => {
    expect(await marked(albumSource("ROSALÍA", "MOTOMAMI"))).toEqual(["MOTOMAMI"]);
  });

  it("en pausa sigue marcada, y las tildes o mayúsculas no cuentan", async () => {
    expect(await marked(albumSource("Rosalia", "motomami"), false)).toEqual(["MOTOMAMI"]);
  });

  it("lleva el ecualizador sobre la portada, quieto en pausa", async () => {
    const eq = async (playing) => {
      await marked(albumSource("ROSALÍA", "MOTOMAMI"), playing);
      return root.find((n) => n.has("cv__now")).map((n) => "data-on" in n.find((c) => c.has("eq"))[0].attrs);
    };
    expect(await eq(true)).toEqual([true]);
    expect(await eq(false)).toEqual([false]);
  });

  it.each([null, "library:", albumSource("Otro", "MOTOMAMI")])("con «%s» no marca ninguna", async (source) => {
    expect(await marked(source)).toEqual([]);
  });
});
