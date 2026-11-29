import { createElement as h, render, useState } from "react";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import useSearchRun from "./useSearchRun.js";
import { rowKey } from "../shared/api.js";
import { needsProgress } from "./searchProgress.js";
import { searchDraft } from "./searchDraft.js";
import { takeSearch } from "./searchRequest.js";

/* Sin jsdom: lo minimo para montar el hook con su <ul> y que el observador
   encuentre las filas. La pantalla real solo pinta la lista si hay
   resultados: el arnes hace lo mismo. */
class Node {
  constructor(nodeType, localName = "", data = "") {
    Object.assign(this, { nodeType, localName, data, childNodes: [], parentNode: null, attributes: [], attrs: {}, style: {} });
  }
  get firstChild() { return this.childNodes[0] || null; }
  get nextSibling() {
    const list = this.parentNode?.childNodes;
    return list?.[list.indexOf(this) + 1] || null;
  }
  get dataset() { return { k: this.attrs["data-k"] }; }
  insertBefore(node, ref) {
    node.parentNode?.removeChild(node);
    const at = ref ? this.childNodes.indexOf(ref) : this.childNodes.length;
    this.childNodes.splice(at, 0, node);
    node.parentNode = this;
    return node;
  }
  appendChild(node) { return this.insertBefore(node, null); }
  removeChild(node) {
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
    return node;
  }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  removeAttribute(name) { delete this.attrs[name]; }
  addEventListener() {}
  removeEventListener() {}
  find(test) {
    const own = test(this) ? [this] : [];
    return own.concat(...this.childNodes.map((n) => n.find(test)));
  }
  querySelectorAll(sel) {
    const wave = /\[data-wave="(\w+)"\]/.exec(sel)[1];
    return this.find((n) => n.attrs["data-wave"] === wave);
  }
}

let observers;
class Observer {
  constructor(callback) {
    this.callback = callback;
    this.targets = new Set();
    observers.push(this);
  }
  observe(el) { this.targets.add(el); }
  unobserve(el) { this.targets.delete(el); }
  disconnect() { this.targets.clear(); this.dead = true; }
}

const live = () => observers.filter((o) => !o.dead);
const observed = () => live().flatMap((o) => [...o.targets]).map((el) => el.dataset.k).sort();
/* Todo lo observado entra en pantalla. */
const scrollIntoView = () =>
  act(() => live().forEach((o) => {
    const entries = [...o.targets].map((target) => ({ target, isIntersecting: true }));
    if (entries.length) o.callback(entries);
  }));

const row = (id, state) => ({
  source: "itunes", source_id: id, title: id, extra: { match_state: state },
});
const ndjson = (events) =>
  new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n", {
    headers: { "content-type": "application/x-ndjson" },
  });
const catalog = (rows) => ({ type: "catalog", catalog: "match", results: rows, artists: [], albums: [] });

let events;
let answers;
let frames;
let root;
let run;
let hook;
let renders;
let hideRows;

function Harness() {
  const [hidden, setHidden] = useState(false);
  hideRows = setHidden;
  hook = useSearchRun();
  renders++;
  if (!hook.results.length) return null;
  return h("ul", { ref: hook.listRef }, hidden ? null : hook.results.map((t) =>
    h("li", {
      key: t.source_id,
      "data-k": rowKey(t),
      "data-wave": t.extra.match_state,
    })));
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await act(() => new Promise((r) => setTimeout(r, 0)));
};
const frame = () => act(() => frames.splice(0).forEach((f) => f?.()));
const search = async (text = "queen") => {
  run = act(() => hook.run(text, "matched"));
  await run;
  await flush();
};
const states = () => hook.results.map((t) => t.extra.match_state);
/* Responde a los pedidos de match que estan en vuelo. */
const answer = async (...ids) => {
  for (const id of ids) answers.get(id)({ track: row(id, "full") });
  await flush();
};

beforeEach(async () => {
  observers = [];
  frames = [];
  answers = new Map();
  renders = 0;
  events = [catalog([row("a", "lazy"), row("b", "lazy"), row("c", "lazy")]), { type: "done" }];
  vi.stubGlobal("document", {
    createElementNS: (_, name) => new Node(1, name),
    createElement: (name) => new Node(1, name),
    createTextNode: (data) => new Node(3, "", data),
  });
  vi.stubGlobal("window", {
    location: { search: "", pathname: "/" },
    history: { state: null, replaceState() {} },
  });
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.stubGlobal("requestAnimationFrame", (f) => frames.push(f));
  vi.stubGlobal("cancelAnimationFrame", (id) => { frames[id - 1] = null; });
  vi.stubGlobal("fetch", (url) => {
    const id = /\/search\/match\/(\w+)/.exec(url)?.[1];
    if (id) {
      return new Promise((resolve) => answers.set(id, (body) =>
        resolve({ ok: true, json: () => Promise.resolve(body) })));
    }
    return Promise.resolve(ndjson(events));
  });
  searchDraft.set("");
  takeSearch();
  root = new Node(1, "div");
  await act(() => render(h(Harness), root));
});

afterEach(async () => {
  await act(() => render(null, root));
  vi.unstubAllGlobals();
});

describe("filas lazy", () => {
  it("la primera busqueda observa las filas lazy", async () => {
    await search();
    expect(live()).toHaveLength(1);
    expect(observed()).toEqual(["itunesa", "itunesb", "itunesc"]);
  });

  it("tras limpiar, la siguiente busqueda tambien las observa", async () => {
    await search();
    await act(() => hook.reset());
    await flush();
    expect(live()).toHaveLength(0);
    await search("abba");
    expect(live()).toHaveLength(1);
    expect(observed()).toHaveLength(3);
  });

  it("la segunda busqueda sigue con un solo observador", async () => {
    await search();
    await search("abba");
    expect(live()).toHaveLength(1);
    expect(observed()).toHaveLength(3);
  });

  it("una fila visible se completa", async () => {
    await search();
    await scrollIntoView();
    await answer("a");
    await frame();
    expect(states()).toEqual(["full", "lazy", "lazy"]);
  });

  it("las filas que vuelven a pintarse sin cambiar los resultados se observan", async () => {
    await search();
    await act(() => hideRows(true));
    live().forEach((o) => o.targets.clear());
    await act(() => hideRows(false));
    await flush();
    expect(observed()).toHaveLength(3);
  });

  it("los match del mismo fotograma pintan una sola vez", async () => {
    await search();
    await scrollIntoView();
    const before = renders;
    await answer("a", "b", "c");
    expect(renders).toBe(before);
    await frame();
    expect(renders).toBe(before + 1);
    expect(states()).toEqual(["full", "full", "full"]);
  });

  it("un match que llega tras limpiar no resucita la fila", async () => {
    await search();
    await scrollIntoView();
    await act(() => hook.reset());
    await answer("a");
    await frame();
    expect(hook.results).toEqual([]);
  });

  it("un match de la lista anterior no se cuela en la nueva", async () => {
    await search();
    let release;
    const fetchNow = globalThis.fetch;
    vi.stubGlobal("fetch", (url) => (url.includes("/search/match/")
      ? fetchNow(url)
      : new Promise((resolve) => { release = () => resolve(ndjson(events)); })));
    events = [catalog([row("z", "full")]), { type: "done" }];
    await act(() => { hook.run("abba", "matched"); });
    await flush();
    await scrollIntoView();
    await act(() => release());
    await flush();
    await answer("a");
    await frame();
    expect(hook.results.map((t) => t.source_id)).toEqual(["z"]);
  });
});

describe("estantes fallidos", () => {
  it("un catalogo que trae failed enciende el aviso de estantes", async () => {
    events = [{ ...catalog([row("a", "full")]), failed: true }, { type: "done" }];
    await search();
    expect(hook.shelfFailed).toBe(true);
  });

  it("un catalogo vacio de verdad no enciende el aviso", async () => {
    events = [catalog([row("a", "full")]), { type: "done" }];
    await search();
    expect(hook.shelfFailed).toBe(false);
  });

  it("los estantes pedidos aparte tambien dicen failed", async () => {
    const fetchNow = globalThis.fetch;
    vi.stubGlobal("fetch", (url) => {
      if (url.includes("/albums/search")) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ albums: [], failed: true }) });
      }
      if (url.includes("/artists/search")) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ results: [] }) });
      }
      return fetchNow(url);
    });
    events = [{ type: "catalog", catalog: "match", results: [row("a", "full")] }, { type: "done" }];
    await search();
    expect(hook.shelfFailed).toBe(true);
  });
});

describe("el avance termina", () => {
  it("con el stream terminado, las filas lazy no lo mantienen", async () => {
    events = [catalog([row("a", "full"), row("b", "lazy")]), { type: "done" }];
    await search();
    expect(hook.streamDone).toBe(true);
    expect(needsProgress(hook.results, hook.streamDone)).toBe(false);
  });

  it("un stream cortado deja las pendientes como lazy y se completan", async () => {
    events = [catalog([row("a", "full"), row("b", "pending")])];
    await search();
    expect(states()).toEqual(["full", "lazy"]);
    expect(needsProgress(hook.results, hook.streamDone)).toBe(false);
    expect(observed()).toEqual(["itunesb"]);
  });
});
