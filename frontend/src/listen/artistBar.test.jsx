import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DetailPage from "./Detail.jsx";
import { buildIndex } from "./home.js";
import { normalizeLibrary } from "./library.js";
import { takeSearch } from "../download/searchRequest.js";
import { deferred, fakeDom, tap } from "../shared/fakeDom.testkit.js";

/* R49: la ficha de artista tiene la barra fija de las listas con volver, el
   nombre y un play; «Ver todo» de Álbumes enseña solo los de ese artista. */
const fake = vi.hoisted(() => ({ engine: {}, open: null, playGroup: null, link: undefined, crossGo: null, goTab: null, artistLink: null }));

vi.mock("../player/useEngine.js", () => ({
  useEngine: (selector) => selector(fake.engine),
  useEngineTime: () => 0,
}));
vi.mock("../app/useNav.js", () => ({
  useNav: () => ({ stack: [], tab: "library", pageOf: () => null, open: () => {}, back: () => {}, goTab: (...a) => fake.goTab(...a) }),
}));
vi.mock("../app/crossMode.js", () => ({
  backToLabel: () => "Volver",
  crossGo: (_, view, origin) => fake.crossGo(view, origin),
  jumpFromSheet: () => {},
}));
vi.mock("../download/artistLink.js", () => ({
  peekArtistLink: () => fake.link,
  artistLinkFor: (...args) => fake.artistLink(...args),
}));
vi.mock("../download/artistChunk.js", () => ({
  loadArtistChunk: () => Promise.reject(new Error("sin chunk")),
}));
vi.mock("./ListenProvider.jsx", () => ({ useListen: () => ({ model: null, ctx: {}, show: () => {} }) }));
vi.mock("./Notice.jsx", () => ({ useShow: () => () => {} }));
vi.mock("../shared/viewport.js", () => ({ usePc: () => false, isPc: () => false }));
vi.mock("./VirtualList.jsx", () => ({ default: () => null }));
vi.mock("./Pages.jsx", async (original) => ({ ...(await original()), useFocusBack: () => {} }));
vi.mock("./PlaylistSongs.jsx", () => ({ default: () => null }));
vi.mock("../download/ArtistPopulares.jsx", () => ({ default: () => null }));

const file = (artist, album, title) => ({
  key: `${artist}/${title}.mp3`, kind: "audio", title, artist, album, track: 1, duration_s: 200,
});
const entries = normalizeLibrary([
  file("ROSALÍA", "El mal querer", "Malamente"),
  file("ROSALÍA", "Motomami", "Saoko"),
  file("Bad Bunny", "Un verano sin ti", "Titi"),
]);
const index = buildIndex(entries);
const byKey = new Map(entries.map((e) => [e.key, e]));
const rosalia = index.artists.find((a) => a.name === "ROSALÍA");

let dom = null;
beforeEach(() => {
  fake.engine = { source: null, playing: false, shuffle: false, track: null };
  fake.open = vi.fn();
  fake.playGroup = vi.fn();
  fake.link = undefined;
  fake.crossGo = vi.fn();
  fake.goTab = vi.fn();
  fake.artistLink = () => Promise.resolve(null);
  dom = fakeDom();
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("window", Object.assign(new EventTarget(), { scrollY: 0 }));
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal("fetch", () => new Promise(() => {}));
});
afterEach(async () => {
  await act(() => render(null, dom.root));
  dom = null;
  vi.unstubAllGlobals();
});

const ctx = () => ({
  open: fake.open, playGroup: fake.playGroup, back() {}, show() {}, song: () => null, hideKeys() {},
});
const detail = (view, active = true) =>
  render(
    <DetailPage view={view} index={index} byKey={byKey} savedById={new Map()}
      lists={[]} listsReady storage="este dispositivo" active={active} ctx={ctx()} />,
    dom.root
  );
const scrollTo = (y) => act(() => {
  window.scrollY = y;
  window.dispatchEvent(new Event("scroll"));
});
const buttons = () => dom.root.tags("button");
const barPlay = () => dom.root.find((n) => n.has("dbar")).flatMap((bar) =>
  bar.tags("button").filter((b) => (b.attrs["aria-label"] || "").startsWith("Reproducir ROSALÍA")));

describe("la ficha de artista tiene barra fija con play", () => {
  it("la barra de las listas, con volver y el nombre", async () => {
    await act(() => detail({ type: "artist", id: rosalia.id }));
    const bar = dom.root.find((n) => n.has("dbar"));
    expect(bar).toHaveLength(1);
    expect(bar[0].find((n) => n.has("dbar__title"))[0].textContent).toBe("ROSALÍA");
    expect(bar[0].tags("button")[0].attrs["aria-label"]).toBe("Volver");
  });

  it("al desplazarse (is-scrolled) aparece el play redondo que reproduce lo mismo que el botón grande", async () => {
    await act(() => detail({ type: "artist", id: rosalia.id }));
    expect(barPlay()).toHaveLength(0);
    await scrollTo(400);
    expect(dom.root.find((n) => n.has("dbar"))[0].has("is-scrolled")).toBe(true);
    const [play] = barPlay();
    expect(play).toBeTruthy();
    expect(play.has("pk")).toBe(true);
    act(() => tap(play));
    const bar = fake.playGroup.mock.calls.at(-1);
    fake.playGroup.mockClear();
    act(() => tap(buttons().find((b) => b.textContent.trim() === "Reproducir")));
    expect(fake.playGroup.mock.calls.at(-1)).toEqual(bar);
    expect(bar[2]).toBe("artist:ROSALÍA");
  });

  it("al volver arriba el play de la barra se va", async () => {
    await act(() => detail({ type: "artist", id: rosalia.id }));
    await scrollTo(400);
    await scrollTo(0);
    expect(barPlay()).toHaveLength(0);
  });

  it("las listas y los álbumes no ganan play en la barra", async () => {
    await act(() => detail({ type: "album", id: index.albums[0].id }));
    await scrollTo(400);
    expect(dom.root.find((n) => n.has("dbar"))[0].tags("button").some((b) => /^(Reproducir|Pausar) /.test(b.attrs["aria-label"] || ""))).toBe(false);
  });

  it("«Ver todo» de Álbumes pide solo los álbumes de ese artista", async () => {
    await act(() => detail({ type: "artist", id: rosalia.id }));
    const all = buttons().find((b) => b.attrs["aria-label"] === "Ver todos los álbumes");
    act(() => tap(all));
    expect(fake.open).toHaveBeenCalledWith({ type: "all", what: "albums", artist: rosalia.id });
  });

  it("«Ver en el catálogo» sin enlace resuelto busca el nombre en Buscar", async () => {
    fake.artistLink = () => Promise.resolve(null);
    await act(() => detail({ type: "artist", id: rosalia.id }));
    takeSearch();
    const btn = buttons().find((b) => b.textContent.trim() === "Ver en el catálogo");
    expect(btn).toBeTruthy();
    await act(async () => {
      tap(btn);
      await Promise.resolve();
    });
    expect(fake.goTab).toHaveBeenCalledWith("search", { root: true });
    expect(takeSearch()).toEqual({ text: "ROSALÍA", remember: false });
    expect(fake.crossGo).not.toHaveBeenCalled();
  });

  it("«Ver en el catálogo» con enlace resuelto abre la página del catálogo", async () => {
    const asked = [];
    fake.artistLink = (...args) => { asked.push(args); return Promise.resolve(null); };
    fake.link = { type: "itunesartist", id: 7, name: "ROSALÍA" };
    await act(() => detail({ type: "artist", id: rosalia.id }));
    const btn = buttons().find((b) => b.textContent.trim() === "Ver en el catálogo");
    act(() => tap(btn));
    expect(fake.crossGo).toHaveBeenCalledWith(fake.link, { tab: "library", label: "ROSALÍA" });
    expect(fake.goTab).not.toHaveBeenCalled();
    expect(asked).toEqual([]);
  });

  it("«Ver en el catálogo» espera al enlace con el botón ocupado y abre el catálogo", async () => {
    const pending = deferred();
    const asked = [];
    fake.artistLink = (...args) => { asked.push(args); return pending.promise; };
    await act(() => detail({ type: "artist", id: rosalia.id }));
    const btn = buttons().find((b) => b.textContent.trim() === "Ver en el catálogo");
    act(() => tap(btn));
    expect(asked).toHaveLength(1);
    expect(asked[0][0]).toBe("ROSALÍA");
    const busy = buttons().find((b) => b.textContent.trim() === "Ver en el catálogo");
    expect(busy.attrs.disabled).toBeDefined();
    expect(busy.attrs["aria-busy"]).toBe("true");
    const view = { type: "itunesartist", id: 9, name: "ROSALÍA" };
    await act(async () => {
      pending.resolve(view);
      await pending.promise;
    });
    expect(fake.crossGo).toHaveBeenCalledWith(view, { tab: "library", label: "ROSALÍA" });
    expect(fake.goTab).not.toHaveBeenCalled();
    const done = buttons().find((b) => b.textContent.trim() === "Ver en el catálogo");
    expect(done.attrs.disabled).toBeUndefined();
    expect(done.attrs["aria-busy"]).toBeUndefined();
  });

  it("«Ver en el catálogo» va a Buscar si el enlace no llega en 6 s", async () => {
    fake.artistLink = () => new Promise(() => {});
    await act(() => detail({ type: "artist", id: rosalia.id }));
    vi.useFakeTimers();
    act(() => tap(buttons().find((b) => b.textContent.trim() === "Ver en el catálogo")));
    await act(() => vi.advanceTimersByTimeAsync(6000));
    vi.useRealTimers();
    expect(fake.goTab).toHaveBeenCalledWith("search", { root: true });
    const done = buttons().find((b) => b.textContent.trim() === "Ver en el catálogo");
    expect(done.attrs.disabled).toBeUndefined();
  });

  it("ignores a late link response if the tab is no longer active", async () => {
    const pending = deferred();
    fake.artistLink = () => pending.promise;
    await act(() => detail({ type: "artist", id: rosalia.id }));
    const btn = buttons().find((b) => b.textContent.trim() === "Ver en el catálogo");
    act(() => tap(btn));
    await act(() => detail({ type: "artist", id: rosalia.id }, false));
    await act(async () => {
      pending.resolve({ type: "itunesartist", id: 9, name: "ROSALÍA" });
      await pending.promise;
    });
    expect(fake.crossGo).not.toHaveBeenCalled();
    expect(fake.goTab).not.toHaveBeenCalled();
  });

  it("ignores a late link response if the page changed to another artist", async () => {
    const pending = deferred();
    fake.artistLink = () => pending.promise;
    await act(() => detail({ type: "artist", id: rosalia.id }));
    const btn = buttons().find((b) => b.textContent.trim() === "Ver en el catálogo");
    act(() => tap(btn));
    const bad = index.artists.find((a) => a.name === "Bad Bunny");
    await act(() => detail({ type: "artist", id: bad.id }));
    await act(async () => {
      pending.resolve(null);
      await pending.promise;
    });
    expect(fake.crossGo).not.toHaveBeenCalled();
    expect(fake.goTab).not.toHaveBeenCalled();
    const done = buttons().find((b) => b.textContent.trim() === "Ver en el catálogo");
    expect(done.attrs.disabled).toBeUndefined();
  });
});
