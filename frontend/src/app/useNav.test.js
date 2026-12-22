import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import useNavController from "./useNav.js";
import { depthOf, isNpEntry } from "./navigation.js";
import { createNpHistory } from "./npHistory.js";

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
  let held = false;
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
    /* Retiene los recorridos pedidos: sus popstate llegan tarde. */
    hold() {
      held = true;
    },
    release() {
      held = false;
      this.flush();
    },
    flush() {
      while (!held && pending.length) {
        const next = at + pending.shift();
        if (next < 0 || next >= list.length) continue;
        at = next;
        sync();
        [...listeners].forEach((fn) => fn());
      }
    },
  };
}

function start(search = "", entries, opts, prepare) {
  const web = browser(search, entries);
  prepare?.(web);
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
    /* El boton adelante del navegador. */
    forward(n = 1) {
      web.window.history.go(n);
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

describe("la guia («?»)", () => {
  const guide = { type: "guide" };

  it("se abre sobre una pagina y cerrarla la deja igual", () => {
    const s = start("?view=library");
    s.run((nav) => nav.open(album));
    const url = s.web.window.location.search;
    s.run((nav) => nav.openGuide());
    expectAligned(s, [album, guide]);
    expect(s.nav.settings).toBeNull();
    expect(s.nav.activeId).toBe("library");
    expect(s.nav.pageOf("library")).toEqual(album);
    expect(s.web.window.location.search).toBe(url);
    s.systemBack();
    expectAligned(s, [album]);
  });

  it("sobre Ajustes, Ajustes sigue a la vista debajo", () => {
    const s = start("?view=discover");
    s.run((nav) => nav.openSettings());
    const key = s.nav.getKey();
    s.run((nav) => nav.openGuide());
    expect(s.nav.activeId).toBe("settings");
    expect(s.nav.settings).not.toBeNull();
    expect(s.nav.getKey()).toBe(key);
    expect(s.web.window.location.search).toBe("?view=settings");
    s.run((nav) => nav.back());
    expect(s.nav.activeId).toBe("settings");
  });

  it("un paso la cierra y va a su sitio: no vuelve con la pestana", () => {
    const s = start("");
    s.run((nav) => nav.openGuide());
    s.run((nav) => {
      nav.back();
      nav.goTab("search", { root: true });
    });
    expect(s.nav.tab).toBe("search");
    s.run((nav) => nav.goTab("home"));
    expectAligned(s, []);
  });
});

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

  it("olvidar una lista borrada la saca de la pila de otra pestana", () => {
    const s = start("?view=library");
    const list = { type: "list", id: "p1" };
    s.run((nav) => nav.open(list));
    s.run((nav) => nav.open({ type: "lmenu", key: "p1" }));
    s.run((nav) => nav.open(artist));
    s.run((nav) => nav.goTab("search"));
    s.run((nav) => nav.open(album));
    s.run((nav) => nav.forget(list));
    expectAligned(s, [album]);
    s.run((nav) => nav.goTab("library"));
    expectAligned(s, [artist]);
  });

  it("olvidar una lista que esta debajo en la pestana activa: atras no vuelve a ella", () => {
    const s = start("?view=library");
    const list = { type: "list", id: "p1" };
    s.run((nav) => nav.open(list));
    s.run((nav) => nav.open(album));
    s.run((nav) => nav.open(artist));
    s.run((nav) => nav.forget(list));
    expectAligned(s, [album, artist]);
    s.systemBack();
    expectAligned(s, [album]);
    s.systemBack();
    expectAligned(s, []);
    expectResponsive(s);
  });

  it("borrar desde el menu del riel una lista que esta debajo de otra pagina", () => {
    const s = start("?view=library");
    const list = { type: "list", id: "p1" };
    s.run((nav) => nav.open(list));
    s.run((nav) => nav.open(album));
    s.run((nav) => nav.open({ type: "rlmenu", key: "p1" }));
    s.run((nav) => {
      nav.pop(1);
      nav.forget(list);
    });
    expectAligned(s, [album]);
    s.systemBack();
    expectAligned(s, []);
  });

  it("cambiar a una pestana que no se habia abierto la monta", () => {
    const s = start("?view=library");
    expect(s.nav.visited.has("home")).toBe(false);
    s.run((nav) => nav.goTab("home"));
    expect(s.nav.activeId).toBe("home");
    expect(s.nav.visited.has("home")).toBe(true);
  });

  it("el atras del navegador a la raiz de otra pestana la monta", () => {
    const s = start("", [
      { state: null, url: "?view=home" },
      { state: null, url: "?view=library" },
    ]);
    expect(s.nav.visited.has("home")).toBe(false);
    s.systemBack();
    expect(s.nav.activeId).toBe("home");
    expect(s.nav.visited.has("home")).toBe(true);
  });

  it("abrir Ajustes la monta aunque no se arrancara en ella", () => {
    const s = start("?view=library");
    expect(s.nav.visited.has("settings")).toBe(false);
    s.run((nav) => nav.openSettings());
    expect(s.nav.activeId).toBe("settings");
    expect(s.nav.visited.has("settings")).toBe(true);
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

  it("saltar sin pagina a la pestana en la que ya estas no suelta sus entradas", () => {
    const s = start("?view=search");
    s.run((nav) => nav.open(album));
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

describe("dos artistas apilados", () => {
  it("volver deja el primero debajo, con una entrada por cada uno", () => {
    const other = { type: "itunesartist", id: "78" };
    const s = start("?view=search");
    s.run((nav) => nav.open(catalog));
    s.run((nav) => nav.open(other));
    expectAligned(s, [catalog, other]);
    expect(s.web.window.location.search).toBe("?view=search&page=itunesartist%3A78");
    s.run((nav) => nav.back());
    expectAligned(s, [catalog]);
  });
});

/* La maquina real de "Ahora suena" sobre el mismo historial; su oyente va
   despues del de useNav, como en App. */
function openNowPlaying(s, closePanel = () => {}) {
  const { history } = s.web.window;
  const np = createNpHistory({
    history: {
      get state() {
        return history.state;
      },
      push: (state) => history.pushState(state, ""),
      go: (n) => history.go(n),
    },
    closePanel,
  });
  s.web.window.addEventListener("popstate", np.onPop);
  np.open(s.nav.getStack().length);
  np.pushNp();
  return np;
}

describe("tocar la pestana en la que ya estas", () => {
  it("vuelve a su raiz y el atras de Android sale de la app", () => {
    const s = start("?view=library");
    s.run((nav) => nav.open(album));
    s.run((nav) => nav.open(artist));
    s.run((nav) => nav.open({ type: "menu", key: "k" }));
    s.run((nav) => nav.goTab("library"));
    expectAligned(s, []);
    expect(s.web.window.location.search).toBe("?view=library");
    expectResponsive(s);
    s.run((nav) => nav.goTab("home"));
    s.run((nav) => nav.goTab("library"));
    expectAligned(s, []);
  });

  it("en la raiz sube al principio; el buscador de PC ({ root }) no", () => {
    const s = start("?view=library");
    const up = vi.spyOn(s.web.window, "scrollTo");
    s.run((nav) => nav.goTab("library", { root: true }));
    expect(up).not.toHaveBeenCalled();
    s.run((nav) => nav.goTab("library"));
    expect(up).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    s.run((nav) => nav.goTab("library"));
    expect(up).toHaveBeenLastCalledWith({ top: 0, behavior: "auto" });
  });

  it("con una pagina abierta vuelve a la raiz sin tirar de ese scroll", () => {
    const s = start("?view=library");
    s.run((nav) => nav.open(album));
    const up = vi.spyOn(s.web.window, "scrollTo");
    s.run((nav) => nav.goTab("library"));
    expect(up).not.toHaveBeenCalledWith(expect.objectContaining({ top: 0 }));
    expectAligned(s, []);
  });

  it("desde Ajustes de Inicio los cierra", () => {
    const s = start("");
    s.run((nav) => nav.openSettings());
    s.run((nav) => nav.goTab("home"));
    expect(s.nav.settings).toBeNull();
    expect(s.nav.activeId).toBe("home");
    expectAligned(s, []);
  });

  it("en la raiz no anade ni quita entradas", () => {
    const s = start("?view=library");
    s.run((nav) => nav.goTab("library"));
    expectAligned(s, []);
    expect(s.web.entries).toHaveLength(1);
  });

  it("lo pedido despues espera a que el retroceso aterrice", () => {
    const s = start("?view=library");
    s.run((nav) => nav.open(album));
    const nav = s.nav;
    nav.goTab("library");
    nav.open(artist);
    s.web.flush();
    expectAligned(s, [artist]);
  });

  it("con Ahora suena abierto cierra la vista y despues las paginas", () => {
    let np = null;
    const s = start("?view=library", undefined, { leaveNp: (then) => np?.leave(then) ?? false });
    const closePanel = vi.fn(({ then }) => then?.());
    s.run((nav) => nav.open(album));
    np = openNowPlaying(s, closePanel);
    s.run((nav) => nav.goTab("library"));
    expect(closePanel).toHaveBeenCalledTimes(1);
    expect(np.entry).toBe(0);
    expectAligned(s, []);
    expectResponsive(s);
  });
});

describe("el boton adelante sobre entradas que ya no existen", () => {
  it("no hace nada tras ir a una pestana sin paginas", () => {
    const s = start("?view=library");
    s.run((nav) => nav.open(album));
    s.run((nav) => nav.open(artist));
    s.run((nav) => nav.goTab("home"));
    s.forward();
    expect(s.nav.tab).toBe("home");
    expectAligned(s, []);
    expect(s.web.window.location.search).toBe("");
    s.forward(2);
    expectAligned(s, []);
    expectResponsive(s);
  });

  it("tampoco tras volver: no gasta un atras", () => {
    const s = start("?view=library");
    s.run((nav) => nav.open(album));
    s.run((nav) => nav.open(artist));
    s.systemBack();
    s.forward();
    expectAligned(s, [album]);
    expect(s.web.window.location.search).toBe("?view=library&page=album%3A168");
  });

  it("la entrada de Ahora suena ya cerrada no devuelve a la pestana vieja", () => {
    const s = start("?view=library");
    const np = openNowPlaying(s);
    np.close();
    s.web.flush();
    s.run((nav) => nav.goTab("home"));
    s.forward();
    expect(s.nav.tab).toBe("home");
    expectAligned(s, []);
  });

  it("con Ahora suena abierto, atras sobre un menu sigue cayendo en su entrada", () => {
    const s = start("?view=library");
    s.run((nav) => nav.open(album));
    const np = openNowPlaying(s);
    s.run((nav) => nav.open({ type: "npmenu" }));
    const inView = () => {
      expect(s.nav.stack).toEqual([album]);
      expect(np.entry).toBe(1);
      expect(isNpEntry(s.web.window.history.state)).toBe(true);
      expect(s.web.at).toBe(2);
    };
    s.systemBack();
    inView();
    /* Adelante hacia el menu ya cerrado: la maquina cierra la vista y el
       historial queda alineado con la pagina. */
    s.forward();
    expect(np.entry).toBe(0);
    expectAligned(s, [album]);
  });
});

describe("recargar con Ahora suena abierto", () => {
  /* La pagina nueva arranca sobre las entradas que dejo la anterior. */
  const reload = (previous) => {
    const s = start(previous.web.entries.at(-1).url, previous.web.entries);
    s.web.flush();
    return s;
  };

  it("retira su entrada: el primer atras ya cierra la pagina", () => {
    const first = start("?view=library");
    first.run((nav) => nav.open(album));
    openNowPlaying(first);
    const s = reload(first);
    expectAligned(s, [album]);
    expect(s.web.window.location.search).toBe("?view=library&page=album%3A168");
    s.systemBack();
    expectAligned(s, []);
  });

  it("en la raiz el atras sale de la app", () => {
    const first = start("?view=library");
    openNowPlaying(first);
    const s = reload(first);
    expectAligned(s, []);
    expectResponsive(s);
  });

  it("con mas paginas en el historial que en la URL, la que queda se alinea", () => {
    const first = start("?view=library");
    first.run((nav) => nav.open(album));
    first.run((nav) => nav.open(artist));
    openNowPlaying(first);
    const s = reload(first);
    expect(s.nav.stack).toEqual([artist]);
    expect(depthOf(s.web.window.history.state)).toBe(1);
    s.run((nav) => nav.back());
    expect(s.nav.stack).toEqual([]);
    expectResponsive(s);
  });
});

describe("el salto al catalogo apila sobre la pila de Buscar", () => {
  const first = { type: "itunesartist", id: "1" };
  const sheet = { type: "albumsheet", id: "5" };

  const withSearchStack = (...entries) => {
    const s = start("?view=search");
    for (const entry of entries) s.run((nav) => nav.open(entry));
    s.run((nav) => nav.goTab("library"));
    s.run((nav) => nav.goTo("search", catalog));
    return s;
  };

  it("conserva las paginas que Buscar tenia debajo", () => {
    const s = withSearchStack(first);
    expectAligned(s, [first, catalog]);
    s.run((nav) => nav.back());
    expectAligned(s, [first]);
    expect(s.web.window.location.search).toBe("?view=search&page=itunesartist%3A1");
  });

  it("las hojas, los menus y Ajustes no se quedan debajo", () => {
    const s = withSearchStack(first, sheet, { type: "downmenu" });
    expectAligned(s, [first, catalog]);
  });

  it("repetir el salto al mismo artista no lo duplica", () => {
    const s = withSearchStack(first);
    s.run((nav) => nav.goTo("library"));
    const again = { ...catalog, origin: { tab: "library", label: "y" } };
    s.run((nav) => nav.goTo("search", again));
    expectAligned(s, [first, again]);
  });

  it("desde una hoja de la propia Buscar apila sobre la pagina de debajo", () => {
    const s = start("?view=search");
    s.run((nav) => nav.open(first));
    s.run((nav) => nav.open(sheet));
    s.run((nav) => nav.goTo("search", catalog));
    expectAligned(s, [first, catalog]);
    s.run((nav) => nav.back());
    expectAligned(s, [first]);
  });

  it("un salto a Tu biblioteca sigue sustituyendo su pila", () => {
    const s = start("?view=library");
    s.run((nav) => nav.open(album));
    s.run((nav) => nav.goTo("library", { type: "list", id: "3" }));
    expectAligned(s, [{ type: "list", id: "3" }]);
  });
});

describe("sin popstate tras go(-n): el temporizador de rescate", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const npEntry = { state: { spitifo: "np", spitifoNav: 0 }, url: "?view=library" };
  /* Antes de rescatar, el historial falso descarta (o retiene) lo pedido. */
  const rescue = (s) => {
    s.web.flush();
    vi.advanceTimersByTime(1000);
    s.web.flush();
  };
  /* El recorrido numero `nth` se pierde: no se mueve ni avisa. */
  const lose = (s, nth = 1) => {
    const { history } = s.web.window;
    const go = history.go;
    let calls = 0;
    history.go = (n) => {
      calls += 1;
      if (calls !== nth) go(n);
    };
  };
  const stays = (s) => {
    expectResponsive(s);
    expect(depthOf(s.web.window.history.state)).toBe(s.nav.stack.length);
    expect(isNpEntry(s.web.window.history.state)).toBe(false);
  };

  it("arranque sobre Ahora suena sin nada debajo: lo pedido corre al rescatar", () => {
    const s = start("", [{ ...npEntry }]);
    s.run((nav) => nav.open(album));
    expect(s.nav.stack).toEqual([]);
    rescue(s);
    expect(s.nav.stack).toEqual([album]);
    s.run((nav) => nav.back());
    stays(s);
  });

  it("arranque sobre Ahora suena con una pagina: queda con su entrada y la raiz", () => {
    const url = "?view=library&page=album%3A168";
    const s = start("", [{ state: { spitifo: "np", spitifoNav: 1 }, url }]);
    rescue(s);
    expectAligned(s, [album]);
    stays(s);
  });

  it("settle: la entrada de Ahora suena de la que no se puede bajar", () => {
    const s = start("?view=library");
    const { history } = s.web.window;
    history.pushState({ spitifo: "np", spitifoNav: 0 }, "");
    history.pushState({ spitifoNav: 1 }, "");
    history.go(-2);
    s.web.flush();
    /* 1: adelante; 2: saltar la muerta; 3: bajar de la de Ahora suena. */
    lose(s, 3);
    s.forward(2);
    rescue(s);
    /* No reintenta sin fin. */
    expect(vi.getTimerCount()).toBe(0);
    stays(s);
  });

  it("adelante hacia una entrada muerta", () => {
    const s = start("?view=library");
    s.run((nav) => nav.open(album));
    s.run((nav) => nav.goTab("home"));
    lose(s, 2);
    s.forward();
    rescue(s);
    expect(s.nav.tab).toBe("home");
    stays(s);
  });

  it.each([
    ["«Volver»", (nav) => nav.back()],
    ["cambiar de pestana", (nav) => nav.goTab("home")],
    ["saltar a otra pestana", (nav) => nav.goTo("search", catalog)],
  ])("%s", (_, leave) => {
    const s = start("?view=library");
    s.run((nav) => nav.open(album));
    lose(s);
    s.run(leave);
    const depth = s.nav.stack.length;
    s.run((nav) => nav.open(artist));
    rescue(s);
    expect(s.nav.stack).toHaveLength(depth + 1);
    stays(s);
  });

  it("un popstate que llega a tiempo desarma el temporizador", () => {
    const s = start("?view=library");
    s.run((nav) => nav.open(album));
    s.run((nav) => nav.back());
    expect(vi.getTimerCount()).toBe(0);
  });

  describe("con la pantalla nueva tardando en pintarse", () => {
    afterEach(() => vi.restoreAllMocks());

    const list = { type: "list", id: "3" };
    /* Inicio con una pagina a la vista y Biblioteca con otra guardada; los
       popstate quedan retenidos. */
    const withSavedPages = () => {
      const s = start("?view=library");
      s.run((nav) => nav.open(artist));
      s.run((nav) => nav.goTab("home"));
      s.run((nav) => nav.open(album));
      s.web.hold();
      return s;
    };
    /* El reloj se adelanta sin correr temporizadores: el hilo ocupado hace
       que salten con retraso. */
    const clock = () => {
      const now = performance.now.bind(performance);
      let lag = 0;
      vi.spyOn(performance, "now").mockImplementation(() => now() + lag);
      return { block: (ms) => (lag += ms) };
    };

    it("el popstate de los 600 ms no cierra las paginas de la pestana restaurada", () => {
      const s = withSavedPages();
      s.run((nav) => nav.goTab("library"));
      vi.advanceTimersByTime(600);
      s.web.release();
      expect(s.nav.tab).toBe("library");
      expectAligned(s, [artist]);
    });

    it("cruzado con otro retroceso, cada uno cierra solo su pagina", () => {
      const s = start("?view=library");
      for (const page of [album, artist, list]) s.run((nav) => nav.open(page));
      s.web.hold();
      s.run((nav) => nav.back());
      vi.advanceTimersByTime(600);
      s.run((nav) => nav.back());
      s.web.release();
      expectAligned(s, [album]);
      stays(s);
    });

    it("si el temporizador salta con retraso, espera una vez mas al popstate", () => {
      const s = withSavedPages();
      const time = clock();
      s.run((nav) => nav.goTab("library"));
      time.block(1500);
      vi.advanceTimersByTime(1000);
      expect(vi.getTimerCount()).toBe(1);
      s.web.release();
      expect(vi.getTimerCount()).toBe(0);
      expectAligned(s, [artist]);
    });

    it("solo una vez: si vuelve a saltar tarde, rescata", () => {
      const s = start("?view=library");
      s.run((nav) => nav.open(album));
      lose(s);
      const time = clock();
      s.run((nav) => nav.back());
      s.run((nav) => nav.open(artist));
      time.block(1500);
      vi.advanceTimersByTime(1000);
      expect(s.nav.stack).toEqual([]);
      time.block(1500);
      vi.advanceTimersByTime(1000);
      expect(s.nav.stack).toEqual([artist]);
      expect(vi.getTimerCount()).toBe(0);
      stays(s);
    });

    it("a su hora, el que no llega se rescata al cumplir el plazo", () => {
      const s = start("?view=library");
      s.run((nav) => nav.open(album));
      lose(s);
      s.run((nav) => nav.back());
      s.run((nav) => nav.open(artist));
      vi.advanceTimersByTime(999);
      expect(s.nav.stack).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(s.nav.stack).toEqual([artist]);
    });
  });

  it("tras un rescate, el primer popstate sin pedir consume la marca", () => {
    const s = start("?view=library");
    s.run((nav) => nav.open(album));
    lose(s);
    s.run((nav) => nav.back());
    rescue(s);
    s.web.window.history.pushState(null, "", "?view=home");
    /* Cae en la raiz de la propia pestana: no hay nada que hacer. */
    s.systemBack();
    expect(s.nav.tab).toBe("library");
    s.forward();
    expect(s.nav.tab).toBe("home");
  });

  describe("y el popstate llega tarde", () => {
    it("tras el arranque", () => {
      const root = { state: null, url: "?view=library" };
      const s = start("", [root, { ...npEntry }], undefined, (web) => web.hold());
      rescue(s);
      s.web.release();
      expectAligned(s, []);
      stays(s);
    });

    it("tras «Volver»: la pagina de debajo sigue a la vista", () => {
      const s = start("?view=library");
      s.run((nav) => nav.open(album));
      s.run((nav) => nav.open(artist));
      s.web.hold();
      s.run((nav) => nav.back());
      rescue(s);
      s.web.release();
      expectAligned(s, [album]);
      stays(s);
    });

    it("tras abrir otra pagina: como mucho la cierra", () => {
      const s = start("?view=library");
      s.run((nav) => nav.open(album));
      s.web.hold();
      s.run((nav) => nav.back());
      rescue(s);
      s.run((nav) => nav.open(artist));
      s.web.release();
      stays(s);
    });

    it("tras cambiar de pestana", () => {
      const s = start("?view=library");
      s.run((nav) => nav.open(album));
      s.web.hold();
      s.run((nav) => nav.goTab("home"));
      rescue(s);
      s.web.release();
      expect(s.nav.tab).toBe("home");
      stays(s);
    });
  });
});

describe("la barra de PC pide Buscar en su raiz", () => {
  const page = { type: "itunesartist", id: "1" };
  const toRoot = (nav) => nav.goTab("search", { root: true });
  const fromHome = (opts) => {
    const s = start("?view=search", undefined, opts);
    s.run((nav) => nav.open(page));
    s.run((nav) => nav.goTab("home"));
    return s;
  };

  it.each([1, 3])("desde otra pestana, con %i teclas queda en la raiz", (keys) => {
    const s = fromHome();
    for (let i = 0; i < keys; i++) {
      toRoot(s.nav);
      /* Ni un cuadro con la pagina que Buscar tenia abierta. */
      expect(s.nav.stackOf("search")).toEqual([]);
    }
    s.web.flush();
    expect(s.nav.tab).toBe("search");
    expectAligned(s, []);
    expectResponsive(s);
  });

  it("desde una pagina de otra pestana la deja guardada", () => {
    const s = fromHome();
    s.run((nav) => nav.open(album));
    s.run(toRoot);
    expectAligned(s, []);
    s.run((nav) => nav.goTab("home"));
    expectAligned(s, [album]);
  });

  it("dentro de Buscar cierra la pagina abierta", () => {
    const s = start("?view=search");
    s.run((nav) => nav.open(page));
    s.run(toRoot);
    expectAligned(s, []);
    expectResponsive(s);
  });

  it("con Ahora suena abierto conserva la peticion de raiz", () => {
    let open = false;
    let pending = null;
    const s = fromHome({
      leaveNp: (then) => {
        if (!open) return false;
        open = false;
        pending = then;
        return true;
      },
    });
    open = true;
    s.run(toRoot);
    s.run(() => pending());
    expectAligned(s, []);
    expect(s.nav.tab).toBe("search");
  });
});
