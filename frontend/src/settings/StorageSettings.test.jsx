import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import StorageSettings from "./StorageSettings.jsx";
import { deferred, fakeDom, json, tap } from "../shared/fakeDom.testkit.js";

const info = (connected, active = "local", connect = null) => ({
  active,
  providers: [{ id: "google", configured: true, connected }],
  connect,
});

let dom, calls, onChanged;

const settle = () => act(() => new Promise((done) => setTimeout(done, 0)));
const button = (name) => dom.root.tags("button").find((b) => b.textContent.includes(name));
const spinners = (node) => node.find((n) => n.has("sp")).length;
const posts = (path) => calls.filter((c) => c.url.endsWith(`/storage/${path}`));
const gets = () => calls.filter((c) => c.url.endsWith("/storage"));
const twice = (name) =>
  act(() => {
    tap(button(name));
    tap(button(name));
  });
const answer = async (call, status, body) => {
  call.reply.resolve(json(status, body));
  await settle();
};

const open = async (state) => {
  await act(() => render(<StorageSettings active onChanged={onChanged} />, dom.root));
  await answer(gets()[0], 200, state);
};

beforeEach(() => {
  dom = fakeDom();
  calls = [];
  onChanged = vi.fn();
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("window", {});
  vi.stubGlobal("fetch", vi.fn((url) => {
    const reply = deferred();
    calls.push({ url, reply });
    return reply.promise;
  }));
});

afterEach(async () => {
  await act(() => render(null, dom.root));
  vi.unstubAllGlobals();
});

describe("Google Drive mientras trabaja", () => {
  it("conectar: spinner dentro y un solo POST, tambien mientras relee el estado", async () => {
    await open(info(false));
    await twice("Google Drive");
    expect(posts("connect")).toHaveLength(1);
    expect(spinners(button("Google Drive"))).toBe(1);
    expect(button("Google Drive").attrs.disabled).toBeDefined();

    await answer(posts("connect")[0], 200, { auth_url: "https://accounts.example/x" });
    /* El POST ya volvio; falta la relectura. Sigue sin admitir toques. */
    await act(() => tap(button("Google Drive")));
    expect(posts("connect")).toHaveLength(1);
    expect(spinners(button("Google Drive"))).toBe(1);
    expect(button("Google Drive").attrs.disabled).toBeDefined();

    await answer(gets()[1], 200, info(false));
    expect(spinners(button("Google Drive"))).toBe(0);
    expect(button("Google Drive").attrs.disabled).toBeUndefined();
  });

  it("desconectar: spinner dentro, un solo POST y el mismo orden de siempre", async () => {
    await open(info(true));
    await twice("Desconectar Google Drive");
    expect(posts("disconnect")).toHaveLength(1);
    expect(spinners(button("Desconectar Google Drive"))).toBe(1);
    expect(button("Desconectar Google Drive").attrs.disabled).toBeDefined();
    expect(spinners(button("Conectada"))).toBe(0);

    await answer(posts("disconnect")[0], 200, {});
    await act(() => tap(button("Desconectar Google Drive")));
    /* La tarjeta de Drive tampoco arranca otra operacion a medias. */
    await act(() => tap(button("Conectada")));
    expect(calls.filter((c) => c.url.includes("/storage/"))).toHaveLength(1);
    expect(onChanged).not.toHaveBeenCalled();

    await answer(gets()[1], 200, info(false));
    expect(onChanged.mock.calls).toEqual([[{ sameStorage: true }]]);
    expect(button("Desconectar Google Drive")).toBeUndefined();
    expect(spinners(dom.root)).toBe(0);
  });

  it("usar un Drive ya conectado tampoco admite otro toque hasta releer", async () => {
    await open(info(true));
    await twice("Conectada");
    await answer(posts("use")[0], 200, {});
    await act(() => tap(button("Google Drive")));
    expect(posts("use")).toHaveLength(1);
    await answer(gets()[1], 200, info(true, "google"));
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("si falla, vuelve a admitir toques y el error sale como hoy", async () => {
    await open(info(false));
    await act(() => tap(button("Google Drive")));
    await answer(posts("connect")[0], 500, {});
    expect(spinners(dom.root)).toBe(0);
    expect(button("Google Drive").attrs.disabled).toBeUndefined();
    expect(dom.root.find((n) => n.attrs.role === "alert")[0].textContent).toBe(
      "No se pudo completar. Vuelve a intentarlo."
    );
    await act(() => tap(button("Google Drive")));
    expect(posts("connect")).toHaveLength(2);
  });
});

describe("un consentimiento que llega tarde", () => {
  const reopen = (active) => act(() => render(<StorageSettings active={active} onChanged={onChanged} />, dom.root));

  it.each([
    ["cancelado", "cancelled"],
    ["que habia fallado", "error"],
    ["sin flujo", "idle"],
  ])("el token llega tras un connect %s: al releer, la biblioteca se recarga", async (_, before) => {
    await open(info(true, "google", { state: before, provider: "google", error: null }));
    expect(onChanged).not.toHaveBeenCalled();
    await reopen(false);
    await reopen(true);
    await answer(gets()[1], 200, info(true, "google", { state: "connected", provider: "google", error: null }));
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("releer con el mismo flujo ya conectado no recarga otra vez", async () => {
    await open(info(true, "google", { state: "connected", provider: "google", error: null }));
    await reopen(false);
    await reopen(true);
    await answer(gets()[1], 200, info(true, "google", { state: "connected", provider: "google", error: null }));
    expect(onChanged).not.toHaveBeenCalled();
  });
});

describe("si no se puede leer el almacenamiento", () => {
  const alert = () => dom.root.find((n) => n.attrs.role === "alert")[0];

  it("el error lleva «Reintentar», que vuelve a leerlo", async () => {
    await act(() => render(<StorageSettings active onChanged={onChanged} />, dom.root));
    await answer(gets()[0], 500, {});
    expect(alert().textContent).toContain("No se pudo leer dónde está tu biblioteca.");
    await act(() => tap(button("Reintentar")));
    expect(gets()).toHaveLength(2);
    await answer(gets()[1], 200, info(false));
    expect(alert()).toBeUndefined();
    expect(button("Google Drive")).toBeDefined();
  });

  it("marca el ultimo sitio conocido y lo dice; sin ninguno, no marca nada", async () => {
    const data = new Map();
    vi.stubGlobal("localStorage", { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) });
    const marked = () => dom.root.find((n) => n.attrs.role === "radio" && n.attrs["aria-checked"] === "true");
    const fail = async () => {
      calls = [];
      await act(() => render(null, dom.root));
      await act(() => render(<StorageSettings active onChanged={onChanged} />, dom.root));
      await answer(gets()[0], 500, {});
    };
    await fail();
    expect(marked()).toHaveLength(0);
    expect(alert().textContent).not.toContain("último sitio");

    calls = [];
    await act(() => render(null, dom.root));
    await open(info(true, "google"));
    await fail();
    expect(marked()).toHaveLength(1);
    expect(marked()[0].textContent).toContain("Google Drive");
    expect(alert().textContent).toContain("Se marca el último sitio conocido.");
  });

  it("un error al conectar no lleva «Reintentar»", async () => {
    await open(info(false));
    await act(() => tap(button("Google Drive")));
    await answer(posts("connect")[0], 500, {});
    expect(alert()).toBeDefined();
    expect(button("Reintentar")).toBeUndefined();
  });
});

describe("dos carpetas «Spitifo» en Drive", () => {
  const counts = { songs: 12, playlists: 2, saved: 3, repeated: 0, moved: 0, total: 0, error: null };
  const drive = (merge) => ({ ...info(true, "google"), merge: merge && { ...counts, ...merge } });
  const card = () => dom.root.find((n) => n.has("merge"))[0];
  const text = () => card().textContent;
  const heading = () => card().tags("h3")[0].textContent;
  const press = (name) => act(() => tap(button(name)));
  const reread = async (state) => {
    await act(() => new Promise((done) => setTimeout(done, 1600)));
    await answer(gets().at(-1), 200, state);
  };

  it("sin división no hay aviso, ni con otro almacenamiento activo", async () => {
    await open(drive(null));
    expect(card()).toBeUndefined();
    await act(() => render(null, dom.root));
    calls = [];
    await open({ ...drive({ state: "split" }), active: "local" });
    expect(card()).toBeUndefined();
  });

  it("el aviso cuenta lo que no se ve y «Ahora no» vuelve a él", async () => {
    await open(drive({ state: "split" }));
    expect(heading()).toBe("Tienes dos carpetas «Spitifo» en Drive");
    expect(text()).toContain(
      "Parte de tu música está en una carpeta que este dispositivo ya no usa: 12 canciones, 2 listas y 3 guardadas no se ven aquí. Puedes juntarlo todo en una sola carpeta."
    );
    expect(card().tags("b")[0].textContent).toBe("12 canciones, 2 listas y 3 guardadas");

    await press("Juntar carpetas");
    expect(heading()).toBe("¿Juntar las dos carpetas?");
    expect(text()).toContain(
      "Se moverá todo a la carpeta que ya usas. No se borra nada: la carpeta vieja, vacía, irá a la papelera de Drive, donde puedes recuperarla durante 30 días."
    );
    expect(text()).toContain("Antes, abre spitifo en tus otros dispositivos para que se actualicen.");
    await press("Ahora no");
    expect(heading()).toBe("Tienes dos carpetas «Spitifo» en Drive");
    expect(posts("merge")).toHaveLength(0);
  });

  it.each([
    [{ songs: 1, playlists: 0, saved: 0 }, "1 canción no se ve aquí"],
    [{ songs: 0, playlists: 1, saved: 1 }, "1 lista y 1 guardada no se ven aquí"],
    [{ songs: 2, playlists: 0, saved: 1 }, "2 canciones y 1 guardada no se ven aquí"],
    [{ songs: 0, playlists: 0, saved: 4 }, "4 guardadas no se ven aquí"],
  ])("plurales y sin las partes que valen 0: %o", async (given, expected) => {
    await open(drive({ state: "split", ...given }));
    expect(text()).toContain(expected);
  });

  it("sin nada oculto (solo repetidas o historial) avisa sin cifras", async () => {
    await open(drive({ state: "split", songs: 0, playlists: 0, saved: 0 }));
    expect(heading()).toBe("Tienes dos carpetas «Spitifo» en Drive");
    expect(text()).toContain(
      "Hay otra carpeta con archivos que este dispositivo ya no usa. Puedes juntarlo todo en una sola carpeta."
    );
    expect(card().tags("b")).toHaveLength(0);
    await press("Juntar carpetas");
    expect(heading()).toBe("¿Juntar las dos carpetas?");
  });

  it("«Juntar» manda un solo POST, muestra el avance y al terminar recarga la biblioteca", async () => {
    await open(drive({ state: "split" }));
    await press("Juntar carpetas");
    await act(() => {
      const go = dom.root.tags("button").find((b) => b.textContent === "Juntar");
      tap(go);
      tap(go);
    });
    expect(posts("merge")).toHaveLength(1);
    await answer(posts("merge")[0], 202, {});
    await answer(gets()[1], 200, drive({ state: "running", moved: 3, total: 40 }));

    expect(heading()).toBe("Juntando carpetas…");
    expect(spinners(card())).toBe(1);
    expect(text()).toContain("3 de 40 archivos. Puedes seguir usando la app; si la cierras, seguirá la próxima vez.");
    const bar = card().find((n) => n.attrs.role === "progressbar")[0];
    expect([bar.attrs["aria-valuenow"], bar.attrs["aria-valuemax"]].map(Number)).toEqual([3, 40]);
    expect(onChanged).not.toHaveBeenCalled();

    await reread(drive({ state: "done", moved: 40, total: 40 }));
    expect(onChanged.mock.calls).toEqual([[{ sameStorage: true }]]);
    expect(heading()).toBe("✓Listo: todo está en una sola carpeta");
    expect(text()).toContain(
      "Ya ves aquí 12 canciones, 2 listas y 3 guardadas. La carpeta vieja está en la papelera de Drive durante 30 días."
    );

    await press("Entendido");
    await answer(posts("merge/dismiss")[0], 200, {});
    await answer(gets().at(-1), 200, drive(null));
    expect(card()).toBeUndefined();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("contando todavía no hay cifras de archivos", async () => {
    await open(drive({ state: "running" }));
    expect(text()).toContain("Puedes seguir usando la app; si la cierras, seguirá la próxima vez.");
    expect(text()).not.toContain("0 de 0");
  });

  it.each([
    [1, "1 canción estaba en las dos carpetas"],
    [5, "5 canciones estaban en las dos carpetas"],
  ])("con %i repetidas, en vez de la papelera se dice dónde sigue la copia", async (repeated, first) => {
    await open(drive({ state: "done", repeated }));
    expect(card().tags("b")[0].textContent).toBe(first);
    expect(text()).toContain(
      `${first}: se usa una y la otra copia sigue en tu Drive, en la carpeta «Spitifo», por si la quieres borrar.`
    );
    expect(text()).not.toContain("papelera");
  });

  it("hecho sin nada que contar no deja la frase a medias", async () => {
    await open(drive({ state: "done", songs: 0, playlists: 0, saved: 0 }));
    expect(text()).not.toContain("Ya ves aquí");
    expect(text()).toContain("La carpeta vieja está en la papelera de Drive durante 30 días.");
  });

  it.each([
    [{ moved: 3, total: 40 }, "Faltan 37 archivos."],
    [{ moved: 39, total: 40 }, "Falta 1 archivo."],
  ])("si se corta, dice cuánto falta y deja seguir: %o", async (given, left) => {
    await open(drive({ state: "error", error: "offline", ...given }));
    expect(heading()).toBe("!No se pudo terminar");
    expect(card().has("merge--bad")).toBe(true);
    expect(card().attrs.role).toBe("alert");
    expect(text()).toContain(
      `Se perdió la conexión con Drive a mitad. Lo ya movido está a salvo y no hay nada repetido. ${left}`
    );
    await press("Seguir juntando");
    expect(posts("merge")).toHaveLength(1);
  });

  it("cortado antes de contar no dice «Faltan 0»", async () => {
    await open(drive({ state: "error", error: "offline" }));
    expect(text()).not.toContain("Falta");
  });

  it("otro error lleva el mensaje habitual de Ajustes", async () => {
    await open(drive({ state: "error", error: "other", moved: 3, total: 40 }));
    expect(heading()).toBe("!No se pudo terminar");
    expect(text()).toContain("No se pudo completar. Vuelve a intentarlo.");
    expect(text()).not.toContain("Se perdió");
    expect(button("Seguir juntando")).toBeDefined();
  });
});
