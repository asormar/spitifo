import toString from "preact-render-to-string";
import { describe, expect, it, vi } from "vitest";
import DetailPage from "./Detail.jsx";
import { buildIndex } from "./home.js";
import { savedEntry } from "../player/savedTrack.js";
import { IMPORT_LIST_NOTE } from "./offline.js";

/* La lista traída de otra app lleva al pie el aviso de la maqueta. */
vi.mock("../player/useEngine.js", () => ({
  useEngine: (selector) => selector({ source: null, playing: false, shuffle: false, track: null }),
  useEngineTime: () => 0,
}));
vi.mock("../app/useNav.js", () => ({
  useNav: () => ({ stack: [], tab: "library", pageOf: () => null, open: () => {}, back: () => {}, goTab: () => {} }),
}));
vi.mock("../app/crossMode.js", () => ({ backToLabel: () => "Volver", crossGo: () => {}, jumpFromSheet: () => {} }));
vi.mock("./ListenProvider.jsx", () => ({ useListen: () => ({ model: null, ctx: {}, show: () => {} }) }));
vi.mock("./Notice.jsx", () => ({ useShow: () => () => {} }));
vi.mock("../shared/viewport.js", () => ({ usePc: () => false, isPc: () => false }));
vi.mock("./VirtualList.jsx", () => ({ default: () => null }));
vi.mock("./Pages.jsx", async (original) => ({ ...(await original()), useFocusBack: () => {} }));
vi.mock("./PlaylistSongs.jsx", () => ({ default: () => null }));
vi.mock("../download/ArtistPopulares.jsx", () => ({ default: () => null }));

const imported = {
  id: "imp:0123456789abcdef0123", title: "Luz de octubre", artist: "Los Faroles Azules",
  album: "Noches de Cobre", duration: 200, artwork_url: null, source: "import",
  source_id: "0123456789abcdef0123", file_key: null,
  imp: { batch: "b1", svc: "spotify", meta: "ok", src: "pending" },
};
const own = { id: "yt:dQw4w9WgXcQ", title: "Otra", artist: "Alguien", album: "", duration: 100,
  artwork_url: null, source: "youtube", source_id: "dQw4w9WgXcQ", file_key: null };

const page = (list, songs) => (
  <DetailPage
    view={{ type: "list", id: list.id }} index={buildIndex([])} byKey={new Map()}
    savedById={new Map(songs.map((s) => [s.id, s]))}
    lists={[list]} listsReady storage="este dispositivo" active ctx={{}}
  />
);
const list = (id, keys) => ({ id, name: "Para la carretera", keys, updated_at: 1, description: "" });

describe("pie de una lista importada", () => {
  it("lleva el aviso de la maqueta", () => {
    expect(savedEntry(imported)).toBeTruthy();
    const html = toString(page(list("imp1234567890ab", [imported.id]), [imported]));
    expect(html).toContain(IMPORT_LIST_NOTE.replace(/'/g, "&#39;"));
  });

  it("una lista con solo canciones de siempre no lo lleva", () => {
    const html = toString(page(list("mia", [own.id]), [own]));
    expect(html).not.toContain("Toca cualquier canción");
  });
});
