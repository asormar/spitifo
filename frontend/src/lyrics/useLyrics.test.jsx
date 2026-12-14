import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred, fakeDom, json, tap } from "../shared/fakeDom.testkit.js";
import LyricsView, { useLyrics } from "./LyricsView.jsx";

/* X07: al cambiar de pista, el primer pintado de la nueva no puede traer la
   letra de la anterior (antes se vaciaba en un efecto, un pintado tarde). */
const seen = [];
function Probe({ track }) {
  seen.push([track?.title ?? null, useLyrics(track)]);
  return null;
}

const track = (title) => ({ kind: "library", title, artist: "Artista", key: `${title}.mp3` });
const LETRA_A = { plain: "la letra de A" };
/* Suelta una respuesta y espera a que su cadena de promesas llegue al estado. */
const answer = (title, body) => act(async () => {
  pending.get(title).resolve(json(200, body));
  await new Promise((done) => setTimeout(done, 0));
});

let root;
let pending;
beforeEach(() => {
  seen.length = 0;
  const dom = fakeDom();
  vi.stubGlobal("document", dom.document);
  root = dom.root;
  pending = new Map();
  vi.stubGlobal("fetch", vi.fn((url) => {
    const d = deferred();
    pending.set(new URL(url, "http://x").searchParams.get("title"), d);
    return d.promise;
  }));
});
afterEach(() => {
  render(null, root);
  vi.unstubAllGlobals();
});

describe("useLyrics", () => {
  it("no enseña la letra de la pista anterior al cambiar de pista", async () => {
    await act(async () => { render(<Probe track={track("A")} />, root); });
    await answer("A", LETRA_A);
    expect(seen.at(-1)).toEqual(["A", LETRA_A]);

    await act(async () => { render(<Probe track={track("B")} />, root); });
    const deB = seen.filter(([title]) => title === "B").map(([, data]) => data);
    expect(deB.length).toBeGreaterThan(0);
    expect(deB).not.toContainEqual(LETRA_A);
  });

  it("sin pista no devuelve la letra de la última", async () => {
    await act(async () => { render(<Probe track={track("A")} />, root); });
    await answer("A", LETRA_A);
    await act(async () => { render(<Probe track={null} />, root); });
    expect(seen.at(-1)).toEqual([null, null]);
  });

  it("una respuesta que llega tarde de la anterior no pisa la nueva", async () => {
    await act(async () => { render(<Probe track={track("A")} />, root); });
    await act(async () => { render(<Probe track={track("B")} />, root); });
    await answer("B", { plain: "B" });
    await answer("A", LETRA_A);
    expect(seen.at(-1)).toEqual(["B", { plain: "B" }]);
  });
});

/* L1: el fallo se puede reintentar sin salir de la letra. */
it("«Reintentar» vuelve a pedir la letra que falló", async () => {
  const open = () => act(async () => { render(<LyricsView track={track("A")} onClose={() => {}} onSeek={() => {}} />, root); });
  await open();
  await act(async () => {
    pending.get("A").resolve(json(500, {}));
    await new Promise((done) => setTimeout(done, 0));
  });
  expect(root.textContent).toContain("Letra no disponible ahora");
  const retry = root.tags("button").find((b) => b.textContent === "Reintentar");
  await act(async () => { tap(retry); });
  expect(fetch).toHaveBeenCalledTimes(2);
  await answer("A", LETRA_A);
  expect(root.textContent).toContain("la letra de A");
  expect(root.textContent).not.toContain("Reintentar");
});
