import { Suspense } from "react";
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import ListenProvider, { loadSongRow, useListen } from "./ListenProvider.jsx";
import { normalizeLibrary } from "./library.js";
import { fakeDom } from "../shared/fakeDom.testkit.js";

/* G2: la primera fila de la visita espera a su modulo. Si esa espera sube hasta
   la pantalla, la desmonta: el buscador perdia el texto y el foco en la primera
   letra. Cada fila espera en su sitio. */
vi.mock("./rows.jsx", () => ({ SongRow: ({ entry }) => <b>{entry.title}</b> }));
vi.mock("../player/engine.js", () => ({ prefetchKey() {}, engine: { getState: () => ({}) } }));

const files = [{ key: "Banda/Uno.mp3", kind: "audio", title: "Uno", artist: "Banda", album: "Disco" }];
const [entry] = normalizeLibrary(files);
let dom;

function Screen({ found }) {
  const { ctx } = useListen();
  return <div><input />{found && ctx.song(entry, [entry])}</div>;
}
const draw = (found) => act(() => render(
  <ListenProvider files={files} nav={{ stack: [], getStack: () => [] }} storage={null}>
    <Suspense fallback={<i>cargando</i>}><Screen found={found} /></Suspense>
  </ListenProvider>,
  dom.root
));

afterEach(() => {
  act(() => render(null, dom.root));
  vi.unstubAllGlobals();
});

it("la primera fila no desmonta el buscador mientras llega", async () => {
  dom = fakeDom();
  vi.stubGlobal("document", dom.document);
  await draw(false);
  const field = dom.root.tags("input")[0];
  await draw(true);
  expect(dom.root.tags("i")).toHaveLength(0);
  expect(dom.root.tags("input")[0]).toBe(field);
  await act(() => loadSongRow());
  expect(dom.root.textContent).toContain("Uno");
  expect(dom.root.tags("input")[0]).toBe(field);
});
