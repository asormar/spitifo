import { render } from "preact";
import { act } from "preact/test-utils";
import toString from "preact-render-to-string";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DetailPage from "./Detail.jsx";
import { buildIndex } from "./home.js";
import { normalizeLibrary } from "./library.js";
import { deferred, fakeDom, json, tap } from "../shared/fakeDom.testkit.js";

/* R46: la ficha avisa de que carga (esqueleto, aria-busy, anuncio) y los vacios
   ofrecen una salida. */
const fake = vi.hoisted(() => ({ goTab: null }));

vi.mock("../player/useEngine.js", () => ({
  useEngine: (selector) => selector({ source: null, playing: false, shuffle: false, track: null }),
  useEngineTime: () => 0,
}));
vi.mock("../app/useNav.js", () => ({
  useNav: () => ({ stack: [], tab: "library", pageOf: () => null, open: () => {}, back: () => {}, goTab: fake.goTab }),
}));
vi.mock("../app/crossMode.js", () => ({ backToLabel: () => "Volver", crossGo: () => {}, jumpFromSheet: () => {} }));
vi.mock("./ListenProvider.jsx", () => ({ useListen: () => ({ model: null, ctx: {}, show: () => {} }) }));
vi.mock("./Notice.jsx", () => ({ useShow: () => () => {} }));
vi.mock("../shared/viewport.js", () => ({ usePc: () => false, isPc: () => false }));
vi.mock("./VirtualList.jsx", () => ({ default: () => null }));
vi.mock("./Pages.jsx", async (original) => ({ ...(await original()), useFocusBack: () => {} }));
vi.mock("./PlaylistSongs.jsx", () => ({ default: () => null }));
vi.mock("../download/ArtistPopulares.jsx", () => ({ default: () => null }));

const file = (track, title) => ({
  key: `ROSALÍA/${title}.mp3`, kind: "audio", title, artist: "ROSALÍA",
  album: "El mal querer", album_id: 777, track, duration_s: 930,
});
const entries = normalizeLibrary([file(1, "Malamente"), file(2, "Pienso")]);
const index = buildIndex(entries);
const byKey = new Map(entries.map((e) => [e.key, e]));
const albumView = (extra) => ({ type: "album", id: index.albums[0].id, ...extra });

const page = (view, idx = index) => (
  <DetailPage
    view={view} index={idx} byKey={byKey} savedById={new Map()}
    lists={[]} listsReady storage="este dispositivo" active ctx={{}}
  />
);

let dom = null;
const mount = async (view, idx) => {
  dom = fakeDom();
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { scrollY: 0 }));
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  await act(() => render(page(view, idx), dom.root));
};
const flush = async () => {
  for (let i = 0; i < 4; i++) await act(() => new Promise((r) => setTimeout(r, 0)));
};
const skels = (root) => root.find((n) => n.has("skel"));

beforeEach(() => {
  fake.goTab = vi.fn();
  vi.stubGlobal("fetch", () => new Promise(() => {}));
});
afterEach(async () => {
  if (dom) await act(() => render(null, dom.root));
  dom = null;
  vi.unstubAllGlobals();
});

describe("esqueleto mientras llegan las canciones", () => {
  it("con el fetch pendiente, la lista lleva aria-busy y 8 filas esqueleto como mucho", () => {
    const html = toString(page(albumView({ track_count: 20 })));
    expect(html).toMatch(/class="tcard[^"]*"[^>]*aria-busy="true"|aria-busy="true"[^>]*class="tcard[^"]*"/);
    expect((html.match(/class="lskel skel/g) ?? [])).toHaveLength(8);
  });

  it("tantas filas como canciones le faltan al disco", () => {
    const html = toString(page(albumView({ track_count: 5 })));
    expect((html.match(/class="lskel skel/g) ?? [])).toHaveLength(3);
  });

  it("sin saber cuantas hay, reserva tres", () => {
    expect((toString(page(albumView())).match(/class="lskel skel/g) ?? [])).toHaveLength(3);
  });

  it("anuncia «Cargando canciones…» solo a los lectores de pantalla", () => {
    const html = toString(page(albumView()));
    expect(html).toMatch(/<p[^>]*class="sr-only"[^>]*aria-live="polite"[^>]*>Cargando canciones…<\/p>|<p[^>]*aria-live="polite"[^>]*class="sr-only"[^>]*>Cargando canciones…<\/p>/);
  });

  it("al llegar las canciones se quita el esqueleto y el aviso", async () => {
    const gate = deferred();
    vi.stubGlobal("fetch", () => gate.promise);
    await mount(albumView({ track_count: 20 }));
    expect(skels(dom.root)).toHaveLength(8);
    gate.resolve(json(200, { album: { id: 777 }, tracks: [{ title: "Malamente", extra: { track_number: 1 } }] }));
    await flush();
    expect(skels(dom.root)).toHaveLength(0);
    expect(dom.root.find((n) => n.attrs?.["aria-busy"] === "true")).toHaveLength(0);
    expect(dom.root.textContent).not.toContain("Cargando canciones…");
  });

  it("si el pedido falla no se queda cargando para siempre", async () => {
    vi.stubGlobal("fetch", async () => json(502, {}));
    await mount(albumView({ track_count: 20 }));
    await flush();
    expect(skels(dom.root)).toHaveLength(0);
  });
});

describe("«No hay canciones.» ofrece una salida", () => {
  /* Un artista sin canciones: el texto de siempre y, debajo, el botón. */
  const emptyIndex = { ...index, artists: [{ id: "artista-vacio", name: "Vacío", entries: [] }] };

  it("el texto y el botón que abre Buscar", async () => {
    await mount({ type: "artist", id: "artista-vacio" }, emptyIndex);
    expect(dom.root.textContent).toContain("No hay canciones.");
    const button = dom.root.tags("button").find((b) => b.textContent === "Buscar canciones");
    expect(button).toBeTruthy();
    await act(() => tap(button));
    expect(fake.goTab).toHaveBeenCalledWith("search");
  });
});
