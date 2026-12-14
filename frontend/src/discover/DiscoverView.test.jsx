import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { fakeDom } from "../shared/fakeDom.testkit.js";

const seen = vi.hoisted(() => ({ map: null, notify: vi.fn() }));
vi.mock("./GenreMap.jsx", () => ({ default: (props) => ((seen.map = props), null) }));
vi.mock("./ForYouSlot.jsx", () => ({ default: () => null }));
vi.mock("./mapFile.js", () => ({ fetchMapFile: async () => ({}), forgetMapFile: () => {} }));
vi.mock("./map.js", async (real) => ({ ...(await real()), decodeMap: () => ({}), genreIndex: () => new Map(), exploreGenres: () => [] }));
vi.mock("./samples.js", () => ({
  fetchSamples: () => Promise.reject(new Error("sin red")),
  fetchArtistSamples: async () => [],
}));
vi.mock("./reco.js", () => ({ reco: { watch: () => {}, onError: () => {} }, useReco: () => [] }));
vi.mock("../listen/Notice.jsx", () => ({ useShow: () => seen.notify }));
vi.mock("../shared/viewport.js", () => ({ usePc: () => true, isPc: () => true }));

import DiscoverView from "./DiscoverView.jsx";

let dom;
afterEach(async () => {
  await act(() => render(null, dom.root));
  vi.unstubAllGlobals();
});

it("«Escuchar avance» sin red avisa, y el botón sigue sabiendo que falló", async () => {
  dom = fakeDom();
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} });
  await act(() => render(<DiscoverView />, dom.root));
  await act(() => new Promise((done) => setTimeout(done, 0)));
  await expect(seen.map.onPlaySample("salsa")).rejects.toThrow("sin red");
  expect(seen.notify).toHaveBeenCalledWith("No se pudo buscar el avance de salsa.");
});
