import { afterEach, describe, expect, it, vi } from "vitest";
import useNavController from "./useNav.js";
import { depthOf } from "./navigation.js";

/*
  El controlador real de useNav sobre un historial falso que se porta como el
  del navegador (y el del WebView): go(n) es asincrono, emite popstate solo si
  hay entrada a la que ir y no hace nada si no la hay. Los hooks son un
  minimo en memoria: no hay DOM.
*/
const runtime = vi.hoisted(() => ({ slots: [], at: 0, effects: [] }));

vi.mock("react", () => {
  const slot = (init) => {
    const i = runtime.at++;
    if (!(i in runtime.slots)) runtime.slots[i] = init();
    return runtime.slots[i];
  };
  const changed = (a, b) => !a || !b || a.length !== b.length || b.some((v, i) => !Object.is(v, a[i]));
  const effect = (fn, deps) => {
    const s = slot(() => ({}));
    if (!s.run || changed(s.deps, deps)) runtime.effects.push(fn);
    s.run = true;
    s.deps = deps;
  };
  return {
    createContext: () => ({}),
    useContext: () => null,
    useState(init) {
      const s = slot(() => ({ value: typeof init === "function" ? init() : init }));
      return [s.value, (v) => (s.value = v)];
    },
    useRef: (value) => slot(() => ({ current: value })),
    useMemo(fn, deps) {
      const s = slot(() => ({}));
      if (!s.deps || changed(s.deps, deps)) s.value = fn();
      s.deps = deps;
      return s.value;
    },
    useEffect: effect,
    useLayoutEffect: effect,
  };
});
vi.mock("./screenSwap.js", () => ({ swapScreens: (update) => update() }));

function browser(search, entries) {
  const list = entries ?? [{ state: null, url: search }];
  let at = list.length - 1;
  const pending = [];
  const listeners = new Set();
  const location = { pathname: "/", search: "", href: "" };
  const sync = () => {
    const url = list[at].url;
    location.search = url.startsWith("?") ? url : "";
    location.href = url || "/";
  };
  const resolve = (url) => (url === undefined ? list[at].url : url.startsWith("/") ? "" : url);
  sync();
  const history = {
    get state() {
      return list[at].state;
    },
    pushState(state, _title, url) {
      list.splice(at + 1, list.length, { state, url: resolve(url) });
      at += 1;
      sync();
    },
    replaceState(state, _title, url) {
      list[at] = { state, url: resolve(url) };
      sync();
    },
    go: (n) => pending.push(n),
  };
  return {
    window: {
      history,
      location,
      scrollY: 0,
      scrollTo() {},
      addEventListener: (_type, fn) => listeners.add(fn),
      removeEventListener: (_type, fn) => listeners.delete(fn),
    },
    entries: list,
    get at() {
      return at;
    },
    /* WebView.canGoBack(): MainActivity sale de la app cuando es falso. */
    canGoBack: () => at > 0,
    flush() {
      while (pending.length) {
        const next = at + pending.shift();
        if (next < 0 || next >= list.length) continue;
        at = next;
        sync();
        [...listeners].forEach((fn) => fn());
      }
    },
  };
}

function start(search = "", entries, opts) {
  const web = browser(search, entries);
  vi.stubGlobal("window", web.window);
  runtime.slots = [];
  const render = () => {
    runtime.at = 0;
    const api = useNavController(opts);
    runtime.effects.splice(0).forEach((fn) => fn());
    return api;
  };
  render();
  const run = (fn) => {
    fn(render());
    web.flush();
  };
  return {
    web,
    run,
    get nav() {
      return render();
    },
    /* El atras del sistema o del navegador. */
    systemBack() {
      expect(web.canGoBack()).toBe(true);
      web.window.history.go(-1);
      web.flush();
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

const album = { type: "album", id: "168" };
const artist = { type: "artist", id: "9" };
const catalog = { type: "itunesartist", id: "77", origin: { tab: "library", label: "x" } };

/* Una entrada por pagina, la raiz debajo, y la navegacion sigue viva. */
function expectAligned(s, stack) {
  expect(s.nav.stack).toEqual(stack);
  expect(s.web.at).toBe(stack.length);
  expect(depthOf(s.web.window.history.state)).toBe(stack.length);
  expect(s.web.canGoBack()).toBe(stack.length > 0);
}

function expectResponsive(s) {
  s.run((nav) => nav.open(artist));
  expect(s.nav.stack.at(-1)).toEqual(artist);
  const depth = s.nav.stack.length;
  s.run((nav) => nav.back());
  expect(s.nav.stack).toHaveLength(depth - 1);
}

describe("volver a una pestana con paginas abiertas", () => {
  const leaveAndReturn = (...pages) => {
    const s = start("?view=library");
    for (const page of pages) s.run((nav) => nav.open(page));
    s.run((nav) => nav.goTab("home"));
    expectAligned(s, []);
    s.run((nav) => nav.goTab("library"));
    return s;
  };

  it("«Volver» vacia la pila y la navegacion sigue respondiendo", () => {
    const s = leaveAndReturn(album);
    s.run((nav) => nav.back());
    expectResponsive(s);
    expectAligned(s, []);
    s.run((nav) => nav.goTab("home"));
    expect(s.nav.tab).toBe("home");
  });

  it("el atras del sistema cierra las paginas de una en una", () => {
    const s = leaveAndReturn(album, artist);
    expectAligned(s, [album, artist]);
    s.systemBack();
    expectAligned(s, [album]);
    expect(s.web.window.location.search).toBe("?view=library&page=album%3A168");
    s.systemBack();
    expectAligned(s, []);
    expect(s.web.window.location.search).toBe("?view=library");
  });

  it("Ajustes tambien recupera su entrada", () => {
    const s = start("?view=library");
    s.run((nav) => nav.open(album));
    s.run((nav) => nav.openSettings());
    s.run((nav) => nav.goTab("home"));
    s.run((nav) => nav.goTab("library"));
    expect(s.nav.activeId).toBe("settings");
    s.run((nav) => nav.back());
    expectAligned(s, [album]);
  });

  it("quitar dos paginas de una vez cae en la raiz", () => {
    const s = leaveAndReturn(album, { type: "menu", key: "k" });
    s.run((nav) => nav.pop(2));
    expectAligned(s, []);
    expectResponsive(s);
  });

  it("lo pedido con el retroceso en vuelo corre despues", () => {
    const s = leaveAndReturn(album);
    s.run((nav) => nav.goTab("home"));
    s.run((nav) => nav.open(artist));
    const nav = s.nav;
    nav.goTab("library");
    nav.back();
    s.web.flush();
    expectAligned(s, []);
    expect(s.nav.tab).toBe("library");
  });

  it("tocar la pestana en la que ya estas no suelta sus entradas", () => {
    const s = start("?view=search");
    s.run((nav) => nav.open(album));
    s.run((nav) => nav.goTab("search"));
    s.run((nav) => nav.goTo("search"));
    expectAligned(s, [album]);
    s.run((nav) => nav.back());
    expectAligned(s, []);
    expectResponsive(s);
  });

  it("un popstate que cae en la raiz de otra pestana repone sus entradas", () => {
    const s = start("?view=home", [
      { state: null, url: "?view=library" },
      { state: null, url: "?view=home" },
    ]);
    /* La pila de Biblioteca queda guardada sin entradas propias debajo. */
    s.run((nav) => nav.goTab("library"));
    s.run((nav) => nav.open(album));
    s.run((nav) => nav.goTab("home"));
    s.systemBack();
    expect(s.nav.tab).toBe("library");
    expect(s.nav.stack).toEqual([album]);
    expect(depthOf(s.web.window.history.state)).toBe(1);
    s.run((nav) => nav.back());
    expect(s.nav.stack).toEqual([]);
    expectResponsive(s);
  });
});

describe("la migaja «Volver a…»", () => {
  const jump = () => {
    const s = start("?view=library");
    s.run((nav) => nav.open(album));
    s.run((nav) => nav.goTo("search", catalog));
    expectAligned(s, [catalog]);
    s.run((nav) => nav.goTo("library"));
    return s;
  };

  it("devuelve la pila de origen con sus entradas", () => {
    const s = jump();
    expect(s.nav.tab).toBe("library");
    expectAligned(s, [album]);
    s.run((nav) => nav.back());
    expectAligned(s, []);
    expectResponsive(s);
  });

  it("el atras del sistema funciona igual despues", () => {
    const s = jump();
    s.systemBack();
    expectAligned(s, []);
  });
});

describe("arrancar con ?page=", () => {
  it("«Volver» cierra la pagina del enlace", () => {
    const s = start("?view=library&page=album%3A168");
    expectAligned(s, [album]);
    s.run((nav) => nav.back());
    expectAligned(s, []);
    expect(s.web.window.location.search).toBe("?view=library");
    expectResponsive(s);
  });

  it("el atras del sistema tambien", () => {
    const s = start("?page=album%3A168");
    s.systemBack();
    expectAligned(s, []);
  });

  it("con Ajustes encima de la pagina hay una entrada por cada una", () => {
    const s = start("?view=settings&page=album%3A168");
    expect(s.web.at).toBe(2);
    s.run((nav) => nav.back());
    expectAligned(s, [album]);
    s.run((nav) => nav.back());
    expectAligned(s, []);
  });

  it("recargar no duplica las entradas que ya estaban", () => {
    const first = start("?view=library");
    first.run((nav) => nav.open(album));
    const s = start("", first.web.entries);
    expect(s.web.entries).toHaveLength(2);
    expectAligned(s, [album]);
  });

  it("una profundidad vieja en la raiz se descarta", () => {
    const s = start("", [{ state: { spitifoNav: 3 }, url: "?view=library" }]);
    expectAligned(s, []);
  });
});

describe("goTab con Ahora suena abierto", () => {
  it("cierra primero Ahora suena y luego cambia de pestana", () => {
    let pending = null;
    const leaveNp = vi.fn((then) => {
      if (pending) return false;
      pending = then;
      return true;
    });
    const s = start("", undefined, { leaveNp });
    s.run((nav) => nav.goTab("discover"));
    expect(leaveNp).toHaveBeenCalledTimes(1);
    expect(s.nav.tab).not.toBe("discover");
    s.run(() => pending());
    expect(s.nav.tab).toBe("discover");
  });
});
