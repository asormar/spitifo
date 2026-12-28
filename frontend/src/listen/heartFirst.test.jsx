import { render } from "preact";
import { useState } from "preact/hooks";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred, fakeDom, json, tap } from "../shared/fakeDom.testkit.js";

/* EL CORAZON PRIMERO: el toque se pinta sin juntar la biblioteca; se junta
   despues, una vez. Se cuentan las juntas, no el tiempo. */
const merges = vi.hoisted(() => ({ n: 0 }));
vi.mock("./mergedLibrary.js", async (original) => {
  const { mergeLibrary } = await original();
  return { mergeLibrary: (...a) => { merges.n += 1; return mergeLibrary(...a); } };
});
vi.mock("../player/engine.js", () => ({
  prefetchKey() {},
  engine: { getState: () => ({ track: null }), subscribe: () => () => {}, purge() {} },
}));
vi.mock("../settings/autoDownload.js", () => ({ autoDownload: { get: () => false } }));

import ListenProvider, { useListen } from "./ListenProvider.jsx";
import SaveHeart from "./SaveHeart.jsx";
import { createPendingDeletes } from "./pending.js";
import { saved } from "./saved.js";
import { useSaveTarget } from "./saveSong.js";

const yt = (id) => ({ source: "ytdlp", source_id: id, title: id, artist: "Nova", extra: {} });
const A = yt("aaaaaaaaaaa");
const B = yt("bbbbbbbbbbb");
const OLD = { id: "yt:ooooooooooo", title: "ooooooooooo", artist: "Nova", album: null, duration: null, artwork_url: null, source: "youtube", source_id: "ooooooooooo", itunes: {}, file_key: null, added_at: 5, updated_at: 5 };
const O = yt("ooooooooooo");
const FILES = [{ key: "Nova/Uno.mp3", kind: "audio", title: "Uno", artist: "Nova", album: "Disco" }];
const nav = { stack: [], getStack: () => [], open() {}, back() {}, replace() {} };

let dom, frames, server, delta, hold, calls, seen, model, setOthers;

/* Lo que hace App.jsx con un borrado que se puede deshacer. */
const pending = createPendingDeletes();
const reload = () => saved.load(true, (songs) => pending.filterSaved(songs));
const hideKeys = (keys) => {
  const songs = keys.map((k) => saved.getState().byId.get(k)).filter(Boolean);
  pending.hide(songs.map((s) => s.id));
  saved.hide(songs.map((s) => s.id));
  return songs.map((song) => ({ key: song.id, song }));
};
const restoreFiles = (rows) => {
  pending.release(rows.map((r) => r.key));
  saved.restore(rows.map((r) => r.song));
};
const refresh = async ({ release }) => {
  pending.release(release);
  await reload();
  return FILES;
};

function Probe({ t }) {
  const { filled } = useSaveTarget({ t });
  const all = (seen[t.source_id] ||= []);
  if (all.at(-1) !== filled) all.push(filled);
  model = useListen().model;
  return null;
}
function Shell({ rows, track }) {
  const [on, setOn] = useState(true);
  setOthers = setOn;
  return (
    <ListenProvider files={FILES} nav={nav} hideKeys={hideKeys} restoreFiles={restoreFiles} refresh={refresh}>
      {on && rows.map((t) => <SaveHeart key={t.source_id} t={t} />)}
      {track && <SaveHeart track={track} />}
      {rows.map((t) => <Probe key={t.source_id} t={t} />)}
    </ListenProvider>
  );
}

const hearts = () => dom.root.find((n) => n.localName === "button" && n.has("shrt"));
const pressed = () => hearts().map((h) => String(h.attrs["aria-pressed"]) === "true");
/* Sin pintar: lo que cambia aqui entra en el mismo cuadro que el toque. */
const press = (i = 0) => act(async () => { tap(hearts()[i]); await vi.advanceTimersByTimeAsync(0); });
const wait = (ms) => act(() => vi.advanceTimersByTimeAsync(ms));
/* El cuadro se pinta y luego corre lo que esperaba. */
const paint = async () => {
  await act(async () => frames.splice(0).forEach((fn) => fn()));
  await wait(1);
};
const count = (path) => calls.filter((c) => c.path === path).length;
const notices = () => dom.root.find((n) => n.has("ltoast")).map((n) => n.textContent);
const entries = () => model.entries.map((e) => e.key);

const mount = async (rows, track) => {
  await act(() => render(<Shell rows={rows} track={track} />, dom.root));
  await paint();
  merges.n = 0;
  Object.keys(seen).forEach((k) => (seen[k] = seen[k].slice(-1)));
};

beforeEach(async () => {
  vi.useFakeTimers();
  dom = fakeDom();
  frames = [];
  calls = [];
  seen = {};
  delta = false;
  hold = null;
  server = new Map([[OLD.id, OLD]]);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("requestAnimationFrame", (fn) => frames.push(fn));
  vi.stubGlobal("fetch", vi.fn(async (url, init = {}) => {
    const path = url.replace("/api", "").split("?")[0];
    const body = init.body && JSON.parse(init.body);
    if (init.method) calls.push({ path, body });
    if (path === "/resolve") {
      await hold?.promise;
      return json(200, { ...body, extra: { webpage_url: `https://www.youtube.com/watch?v=${body.source_id}` } });
    }
    if (path === "/saved" && body) {
      const mine = hold;
      if (mine && (await mine.promise) === "fail") return json(500, {});
      const now = Date.now() / 1000;
      const fresh = body.songs.map((s) => ({ ...s, added_at: now, updated_at: now }));
      fresh.forEach((s) => server.set(s.id, s));
      return json(200, { songs: delta ? fresh : [...server.values()] });
    }
    if (path === "/saved/remove") {
      body.ids.forEach((id) => server.delete(id));
      return json(200, { songs: delta ? [] : [...server.values()] });
    }
    if (path === "/saved") return json(200, { songs: structuredClone([...server.values()]) });
    return json(200, {});
  }));
  await saved.load(true);
});

afterEach(async () => {
  await act(() => render(null, dom.root));
  await vi.advanceTimersByTimeAsync(20000);
  pending.release([...server.keys(), "yt:aaaaaaaaaaa", "yt:bbbbbbbbbbb"]);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe.each([["la lista entera", false], ["solo lo cambiado", true]])("el servidor contesta %s", (_, only) => {
  beforeEach(() => { delta = only; });

  it("guardar: el corazón se llena sin juntar la biblioteca, que se junta una vez", async () => {
    await mount([A]);
    hold = deferred();
    await press();
    expect(pressed()).toEqual([true]);
    expect(merges.n).toBe(0);
    await paint();
    expect(merges.n).toBe(1);
    expect(entries()).toContain("yt:aaaaaaaaaaa");
    hold.resolve();
    await wait(1);
    await paint();
    expect(merges.n).toBe(1);
    expect(seen.aaaaaaaaaaa).toEqual([false, true]);
    expect(saved.getState().byId.get("yt:aaaaaaaaaaa")).toEqual(server.get("yt:aaaaaaaaaaa"));
  });

  it("quitar: se vacía sin juntar la biblioteca y no vuelve ni al confirmarse", async () => {
    await mount([O]);
    await press();
    expect(pressed()).toEqual([false]);
    expect(merges.n).toBe(0);
    await paint();
    expect(merges.n).toBe(1);
    expect(entries()).toEqual(["Nova/Uno.mp3"]);
    await wait(9000);
    await paint();
    expect(server.has(OLD.id)).toBe(false);
    expect(merges.n).toBe(1);
    expect(seen.ooooooooooo).toEqual([true, false]);
  });

  it("guardar, quitar y guardar deprisa: manda el último toque", async () => {
    await mount([A]);
    hold = deferred();
    await press();
    await press();
    expect(pressed()).toEqual([false]);
    await press();
    hold.resolve();
    await wait(1);
    await paint();
    await wait(9000);
    await paint();
    expect(seen.aaaaaaaaaaa).toEqual([false, true, false, true]);
    expect(server.has("yt:aaaaaaaaaaa")).toBe(true);
    expect(entries()).toContain("yt:aaaaaaaaaaa");
  });

  it("quitar mientras aún se guarda: el borrado sale después y queda quitada", async () => {
    await mount([A]);
    hold = deferred();
    await press();
    await press();
    await wait(9000);
    expect(count("/saved/remove")).toBe(0);
    hold.resolve();
    await wait(1);
    await paint();
    expect(server.has("yt:aaaaaaaaaaa")).toBe(false);
    expect(seen.aaaaaaaaaaa).toEqual([false, true, false]);
  });

  it("quitar, guardar y quitar: el primer aviso ya no decide y Deshacer sigue valiendo", async () => {
    await mount([O]);
    await press();
    await wait(3000);
    await press();
    await wait(1000);
    await press();
    await wait(5000);
    expect(count("/saved/remove")).toBe(0);
    await act(async () => tap(dom.root.find((n) => n.has("ltoast__act")).at(-1)));
    await wait(9000);
    await paint();
    expect(server.has(OLD.id)).toBe(true);
    expect(pressed()).toEqual([true]);
  });

  it("varias seguidas y una falla: solo vuelve esa", async () => {
    await mount([A, B]);
    const first = (hold = deferred());
    await press(0);
    const second = (hold = deferred());
    await press(1);
    second.resolve();
    await wait(1);
    first.resolve("fail");
    await wait(1);
    await paint();
    expect(pressed()).toEqual([false, true]);
    expect(notices()).toContain("No se pudo guardar «aaaaaaaaaaa»");
    expect(entries()).toEqual(["Nova/Uno.mp3", OLD.id, "yt:bbbbbbbbbbb"]);
    expect(seen.bbbbbbbbbbb).toEqual([false, true]);
  });

  it("guardar otra no trae de vuelta la que se está quitando", async () => {
    await mount([O, A]);
    await press(0);
    await press(1);
    await wait(100);
    await paint();
    expect(pressed()).toEqual([false, true]);
    expect(seen.ooooooooooo).toEqual([true, false]);
  });
});

it("sin conexión: el corazón vuelve a su estado con el aviso de siempre", async () => {
  await mount([A]);
  hold = { promise: Promise.resolve().then(() => { throw new TypeError("Failed to fetch"); }) };
  hold.promise.catch(() => {});
  await press();
  await wait(1);
  await paint();
  expect(pressed()).toEqual([false]);
  expect(notices()).toContain("No se pudo guardar «aaaaaaaaaaa»");
  expect(entries()).not.toContain("yt:aaaaaaaaaaa");
});

it("todos los corazones de la canción y la biblioteca coinciden; lo cambiado en otro sitio llega", async () => {
  await mount([A], { key: "stream:a", kind: "stream", sid: "yt:aaaaaaaaaaa", title: "aaaaaaaaaaa", result: A });
  hold = deferred();
  await press(0);
  expect(pressed()).toEqual([true, true]);
  await press(1);
  expect(pressed()).toEqual([false, false]);
  await press(0);
  hold.resolve();
  await wait(1);
  await paint();
  expect(pressed()).toEqual([true, true]);
  expect(model.savedById.has("yt:aaaaaaaaaaa")).toBe(true);

  server.delete("yt:aaaaaaaaaaa");
  await act(() => reload());
  expect(pressed()).toEqual([false, false]);
  expect(entries()).not.toContain("yt:aaaaaaaaaaa");
});

it("una canción sin id se llena al tocar y, si se quita antes de saber cuál es, no se queda", async () => {
  const t = { source: "itunes", source_id: "ccccccccccc", title: "C", artist: "Nova", extra: { needs_resolve: true } };
  await mount([t]);
  hold = deferred();
  await press();
  expect(pressed()).toEqual([true]);
  await press();
  expect(pressed()).toEqual([false]);
  hold.resolve();
  await wait(1);
  await paint();
  await wait(9000);
  await paint();
  expect(pressed()).toEqual([false]);
  expect(server.has("yt:ccccccccccc")).toBe(false);

  await press();
  await wait(1);
  await paint();
  expect(pressed()).toEqual([true]);
  expect(server.has("yt:ccccccccccc")).toBe(true);
});

it("salir de la pantalla justo tras el toque: el guardado ya salió, igual que siempre", async () => {
  await mount([A]);
  await press();
  await act(() => setOthers(false));
  expect(count("/saved")).toBe(1);
  expect(Object.keys(calls.at(-1).body.songs[0])).not.toContain("added_at");
  await wait(1);
  expect(server.has("yt:aaaaaaaaaaa")).toBe(true);
});

it("con la página oculta (sin cuadros) la biblioteca se junta igual", async () => {
  await mount([A]);
  await press();
  await wait(500);
  expect(merges.n).toBe(0);
  await wait(600);
  expect(frames.length).toBeGreaterThan(0);
  expect(entries()).toContain("yt:aaaaaaaaaaa");
});

it("una recarga pedida antes del toque no lo deshace", async () => {
  await mount([A]);
  const late = deferred();
  const real = fetch.getMockImplementation();
  fetch.mockImplementationOnce(async () => { await late.promise; return json(200, { songs: [OLD] }); });
  const loading = reload();
  fetch.mockImplementation(real);
  await press();
  await act(async () => { late.resolve(); await loading; });
  await paint();
  expect(seen.aaaaaaaaaaa).toEqual([false, true]);
  expect(entries()).toContain("yt:aaaaaaaaaaa");
});

it("una recarga pedida antes de confirmarse el borrado no trae la canción de vuelta", async () => {
  await mount([O]);
  await press();
  await wait(7000);
  const late = deferred();
  fetch.mockImplementationOnce(async () => { await late.promise; return json(200, { songs: [OLD] }); });
  const loading = reload();
  await wait(2000);
  expect(server.has(OLD.id)).toBe(false);
  await act(async () => { late.resolve(); await loading; });
  await paint();
  expect(seen.ooooooooooo).toEqual([true, false]);
  expect(entries()).toEqual(["Nova/Uno.mp3"]);
});
