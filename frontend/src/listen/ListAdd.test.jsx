import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ListAdd, { addToList } from "./ListAdd.jsx";
import { buildIndex } from "./home.js";
import { normalizeLibrary } from "./library.js";
import { playlists } from "./playlists.js";
import { saveResults } from "./saveSong.js";
import { fakeDom, json, tap } from "../shared/fakeDom.testkit.js";

vi.mock("./saveSong.js", () => ({ saveResults: vi.fn() }));

const file = (track, title) => ({
  key: `ROSALÍA/${title}.mp3`, kind: "audio", title, artist: "ROSALÍA",
  album: "El mal querer", album_id: 777, track, duration_s: 200,
});
const entries = normalizeLibrary([file(1, "Malamente"), file(2, "Pienso")]);
const index = buildIndex(entries);
const byKey = new Map(entries.map((e) => [e.key, e]));
const LIST = { id: "p1", name: "Mi lista n.º 1", keys: [] };
/* Dos del catalogo: uno sin guardar (YouTube) y otro que ya esta en la biblioteca. */
const fresh = { source: "ytdlp", source_id: "abcdefghijk", title: "Bagdad", artist: "Rosalía", album: "Motomami", extra: {} };
const owned = { source: "ytdlp", source_id: "zzzzzzzzzzz", title: "Pienso en tu mirá", artist: "ROSALÍA", album: "El mal querer", extra: {} };

let dom, show;
const flush = async () => {
  for (let i = 0; i < 4; i++) await act(() => new Promise((r) => setTimeout(r, 0)));
};
const buttons = () => dom.root.tags("button");
const addButton = (title) => buttons().find((b) => b.attrs["aria-label"] === `Añadir ${title} a ${LIST.name}`);
const type = (text) => {
  const input = dom.root.tags("input")[0];
  return act(() => input.listeners.input.fn.call(input, { type: "input", target: { value: text } }));
};
const submit = () => {
  const form = dom.root.tags("form")[0];
  const { type, fn } = form.listeners.submit;
  return act(() => fn.call(form, { type, preventDefault() {} }));
};
const mount = async (props) => {
  await act(() =>
    render(<ListAdd pl={LIST} index={index} byKey={byKey} savedById={new Map()} show={show} {...props} />, dom.root)
  );
};

beforeEach(() => {
  dom = fakeDom();
  show = vi.fn();
  vi.mocked(saveResults).mockReset();
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("fetch", vi.fn(async (url) =>
    url.includes("/search")
      ? json(200, { results: [fresh, owned] })
      : json(200, { playlists: [structuredClone(LIST)] })));
  vi.spyOn(playlists, "addKeys").mockReturnValue(1);
});
afterEach(async () => {
  await act(() => render(null, dom.root));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("addToList", () => {
  it("una canción ya guardada entra por su clave, sin pasar por guardar", async () => {
    const ok = await addToList(LIST, { entry: entries[0], title: "Malamente" }, { show });
    expect(ok).toBe(true);
    expect(saveResults).not.toHaveBeenCalled();
    expect(playlists.addKeys).toHaveBeenCalledWith("p1", [entries[0].key]);
    expect(show).not.toHaveBeenCalled();
  });

  it("una del catálogo sin guardar se guarda con saveResults y luego se añade", async () => {
    vi.mocked(saveResults).mockResolvedValue({ keys: ["yt:abcdefghijk"], fresh: ["yt:abcdefghijk"], skipped: 0 });
    const lib = { entries, byKey };
    const ok = await addToList(LIST, { result: fresh, title: "Bagdad" }, { query: "bagdad", lib, show });
    expect(ok).toBe(true);
    expect(saveResults).toHaveBeenCalledWith([fresh], "bagdad", lib);
    expect(playlists.addKeys).toHaveBeenCalledWith("p1", ["yt:abcdefghijk"]);
    expect(show).toHaveBeenCalledWith("«Bagdad» guardada en tu biblioteca y añadida a «Mi lista n.º 1»");
  });

  it("una del catálogo que ya estaba guardada se añade sin avisar de que se guardó", async () => {
    vi.mocked(saveResults).mockResolvedValue({ keys: [entries[1].key], fresh: [], skipped: 0 });
    expect(await addToList(LIST, { result: owned, title: "Pienso" }, { show })).toBe(true);
    expect(playlists.addKeys).toHaveBeenCalledWith("p1", [entries[1].key]);
    expect(show).not.toHaveBeenCalled();
  });

  it("si no se puede guardar, avisa y no toca la lista", async () => {
    vi.mocked(saveResults).mockResolvedValue(null);
    expect(await addToList(LIST, { result: fresh, title: "Bagdad" }, { show })).toBe(false);
    expect(playlists.addKeys).not.toHaveBeenCalled();
    expect(show).toHaveBeenCalledWith(expect.stringContaining("No se pudo guardar «Bagdad»"));
  });

  it("un avance de 30 s se dice y no se añade", async () => {
    vi.mocked(saveResults).mockResolvedValue({ keys: [], fresh: [], skipped: 1 });
    expect(await addToList(LIST, { result: fresh, title: "Bagdad" }, { show })).toBe(false);
    expect(show).toHaveBeenCalledWith(expect.stringContaining("30 s"));
  });
});

describe("el buscador de la lista", () => {
  it("al abrir enfoca el campo y no consulta nada", async () => {
    await mount({});
    expect(dom.root.tags("input")[0]).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
    expect(dom.root.textContent).toContain("Escribe para buscar en tu biblioteca");
    /* En el teléfono no hay tecla Intro que pulsar. */
    expect(dom.root.textContent).not.toContain("Intro");
  });

  it("escribir enseña tu biblioteca sin tocar la red y «Añadir» la pone en ESTA lista", async () => {
    await mount({});
    await type("malamente");
    expect(fetch).not.toHaveBeenCalled();
    expect(dom.root.textContent).toContain("En tu biblioteca");
    await act(() => tap(addButton("Malamente")));
    await flush();
    expect(playlists.addKeys).toHaveBeenCalledWith("p1", [entries[0].key]);
    expect(saveResults).not.toHaveBeenCalled();
    expect(addButton("Malamente")).toBeUndefined();
    expect(dom.root.textContent).toContain("Añadida");
  });

  it("Intro busca en el catálogo y una canción sin guardar se guarda al añadirla, sin salir", async () => {
    vi.mocked(saveResults).mockResolvedValue({ keys: ["yt:abcdefghijk"], fresh: ["yt:abcdefghijk"], skipped: 0 });
    await mount({});
    await type("bagdad");
    await submit();
    await flush();
    expect(fetch.mock.calls[0][0]).toMatch(/^\/api\/search\?.*q=bagdad.*mode=matched/);
    expect(dom.root.textContent).toContain("Del catálogo");
    await act(() => tap(addButton("Bagdad")));
    await flush();
    expect(saveResults).toHaveBeenCalledTimes(1);
    expect(saveResults.mock.calls[0][0]).toEqual([fresh]);
    expect(playlists.addKeys).toHaveBeenCalledWith("p1", ["yt:abcdefghijk"]);
    expect(addButton("Bagdad")).toBeUndefined();
    expect(dom.root.textContent).toContain("Añadida");
    /* La otra sigue pendiente: se pueden añadir varias seguidas. */
    expect(addButton("Pienso en tu mirá")).toBeTruthy();
  });

  it("un segundo toque mientras guarda no la añade dos veces", async () => {
    let finish;
    vi.mocked(saveResults).mockReturnValue(new Promise((r) => { finish = r; }));
    await mount({});
    await type("bagdad");
    await submit();
    await flush();
    await act(() => {
      tap(addButton("Bagdad"));
      tap(addButton("Bagdad"));
    });
    finish({ keys: ["yt:abcdefghijk"], fresh: [], skipped: 0 });
    await flush();
    expect(saveResults).toHaveBeenCalledTimes(1);
    expect(playlists.addKeys).toHaveBeenCalledTimes(1);
  });

  it("lo que ya está en la lista sale como añadido, no como botón", async () => {
    await mount({ pl: { ...LIST, keys: [entries[0].key] } });
    await type("malamente");
    expect(dom.root.textContent).toContain("Añadida");
    expect(addButton("Malamente")).toBeUndefined();
  });

  it("si falla el catálogo lo dice y tu biblioteca sigue ahí", async () => {
    fetch.mockImplementation(async () => json(502, {}));
    await mount({});
    await type("malamente");
    await submit();
    await flush();
    expect(dom.root.textContent).toContain("No se pudo buscar en el catálogo");
    expect(addButton("Malamente")).toBeTruthy();
  });

  it("«Listo» solo está si hay a dónde volver", async () => {
    await mount({});
    expect(buttons().some((b) => b.textContent === "Listo")).toBe(false);
    const onClose = vi.fn();
    await mount({ onClose });
    await act(() => tap(buttons().find((b) => b.textContent === "Listo")));
    expect(onClose).toHaveBeenCalled();
  });
});
