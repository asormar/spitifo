import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPendingDeletes } from "../listen/pending.js";
import { RETRY_LIMIT as RETRIES, createLibraryLoader } from "./loadLib.js";

const FIELDS = ["key", "bytes"];
const A = [["A/a.mp3", 1], ["A/b.mp3", 2]];
const B = [["A/c.mp3", 3]];

/* Una respuesta de /api/library tal como la ve fetch(): con un 304 revalidado
   el navegador entrega un 200 con el cuerpo y el ETag de su cache. */
const reply = ({ rows = A, etag = 'W/"a"', pending = false, progress, status = 200, body } = {}) => {
  const json = vi.fn(async () => body ?? { fields: FIELDS, rows });
  const arrayBuffer = vi.fn(async () => new ArrayBuffer(0));
  const headers = new Headers();
  if (etag) headers.set("etag", etag);
  if (pending) headers.set("x-spitifo-library-pending", "1");
  if (progress) headers.set("x-spitifo-library-progress", progress);
  return { ok: status < 400, status, headers, json, arrayBuffer };
};

/* El anfitrion hace de App.jsx: guarda la lista a la vista y el estado. */
const setup = (cached = null) => {
  const host = { shown: cached, status: [false, null, false, false], next: reply(), requests: [] };
  host.deletes = createPendingDeletes();
  host.apply = vi.fn((list) => {
    host.shown = list;
  });
  host.cache = vi.fn();
  host.after = vi.fn();
  vi.stubGlobal("fetch", async (url, init) => {
    host.requests.push(init);
    const n = typeof host.next === "function" ? host.next(init) : host.next;
    if (n instanceof Error) throw n;
    return n;
  });
  host.loader = createLibraryLoader({
    url: "/api/library?shape=compact",
    deletes: host.deletes,
    current: () => host.shown,
    apply: host.apply,
    cache: host.cache,
    after: host.after,
    status: (...s) => {
      host.status = s.slice(0, 4);
      host.progress = s[4];
    },
  });
  return host;
};

const keys = (list) => list.map((f) => f.key);

/* Una respuesta que llega cuando el test quiere. */
const held = () => {
  let send;
  let drop;
  const promise = new Promise((ok, ko) => {
    send = ok;
    drop = ko;
  });
  return { promise, send, drop };
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("recargar sin cambios", () => {
  it("dos cargas con el mismo ETag conservan la identidad de files y no expanden", async () => {
    const h = setup();
    const first = await h.loader.load();
    const shown = h.shown;
    h.next = reply();
    const second = await h.loader.load();

    expect(h.shown).toBe(shown);
    expect(second).toBe(first);
    expect(h.apply).toHaveBeenCalledTimes(1);
    expect(h.cache).toHaveBeenCalledTimes(1);
    expect(h.next.json).not.toHaveBeenCalled();
    /* El cuerpo se consume igual: la cache HTTP no se queda a medias. */
    expect(h.next.arrayBuffer).toHaveBeenCalled();
    /* Guardadas y portadas se siguen pidiendo en cada recarga. */
    expect(h.after).toHaveBeenCalledTimes(2);
  });

  it("la lista del espejo local se reemplaza en la primera carga", async () => {
    const h = setup([{ key: "vieja" }]);
    await h.loader.load();
    expect(keys(h.shown)).toEqual(["A/a.mp3", "A/b.mp3"]);
  });

  it.each([
    ["otro ETag", 'W/"b"'],
    ["sin ETag", null],
  ])("con %s se aplica la lista nueva", async (_, etag) => {
    const h = setup();
    await h.loader.load();
    h.next = reply({ rows: B, etag });
    await h.loader.load();
    expect(keys(h.shown)).toEqual(["A/c.mp3"]);
  });

  it("dos respuestas sin ETag nunca se dan por iguales", async () => {
    const h = setup();
    h.next = reply({ etag: null });
    await h.loader.load();
    h.next = reply({ rows: B, etag: null });
    await h.loader.load();
    expect(keys(h.shown)).toEqual(["A/c.mp3"]);
  });

  /* hideKeys, restoreFiles o un cambio de storage que vacie la lista: lo que
     hay a la vista ya no es lo que dejo la carga. */
  it.each([
    ["se oculto una fila", (h) => (h.shown = h.shown.slice(1))],
    ["se oculto todo", (h) => (h.shown = [])],
  ])("si %s, el mismo ETag se vuelve a aplicar", async (_, change) => {
    const h = setup();
    await h.loader.load();
    change(h);
    await h.loader.load();
    expect(keys(h.shown)).toEqual(["A/a.mp3", "A/b.mp3"]);
  });

  it("con un borrado pendiente se aplica filtrada aunque el ETag coincida", async () => {
    const h = setup();
    await h.loader.load();
    h.deletes.hide(["A/a.mp3"]);
    const raw = await h.loader.load();
    expect(keys(h.shown)).toEqual(["A/b.mp3"]);
    expect(keys(raw)).toEqual(["A/a.mp3", "A/b.mp3"]);
  });

  it("al soltar las claves (borrado que no ocurrio) la fila vuelve con el mismo ETag", async () => {
    const h = setup();
    await h.loader.load();
    h.deletes.hide(["A/a.mp3"]);
    await h.loader.load();
    const raw = await h.loader.load({ release: ["A/a.mp3"] });
    expect(keys(h.shown)).toEqual(["A/a.mp3", "A/b.mp3"]);
    expect(keys(raw)).toEqual(["A/a.mp3", "A/b.mp3"]);
  });

  it("deshacer y recargar vuelve al orden del servidor", async () => {
    const h = setup();
    await h.loader.load();
    h.deletes.hide(["A/a.mp3"]);
    const [gone, ...rest] = h.shown;
    h.deletes.release([gone.key]);
    h.shown = [...rest, gone];
    await h.loader.load();
    expect(keys(h.shown)).toEqual(["A/a.mp3", "A/b.mp3"]);
  });

  /* Desconectar Drive puede devolver el mismo ETag: sin aplicar, el esqueleto
     se quedaria para siempre. Aqui sin `reset`: basta con la lista en null. */
  it("con la lista en null se aplica siempre, aunque el ETag coincida", async () => {
    const h = setup();
    await h.loader.load();
    h.shown = null;
    h.next = reply();
    await h.loader.load();
    expect(keys(h.shown)).toEqual(["A/a.mp3", "A/b.mp3"]);
    expect(h.next.json).toHaveBeenCalled();
  });
});

describe("reintento de una respuesta pendiente", () => {
  const forever = () => reply({ pending: true });
  const runAll = async () => {
    for (let i = 0; i < 100; i += 1) await vi.advanceTimersToNextTimerAsync();
  };

  it("un pending eterno para tras N intentos y acaba en error", async () => {
    const h = setup();
    h.next = forever;
    await h.loader.load();
    expect(h.status).toEqual([false, null, true, false]);
    await runAll();
    expect(h.requests).toHaveLength(1 + RETRIES);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.status).toEqual([true, null, false, true]);
    expect(h.apply).toHaveBeenCalledTimes(1);
  });

  it("la espera crece desde 1,2 s hasta un maximo de 15 s", async () => {
    const h = setup();
    h.next = forever;
    await h.loader.load();
    const waits = [];
    for (let i = 0; i < 6; i += 1) {
      const t = Date.now();
      await vi.advanceTimersToNextTimerAsync();
      waits.push(Date.now() - t);
    }
    expect(waits).toEqual([1200, 2400, 4800, 9600, 15000, 15000]);
  });

  /* Un 304 sin la cabecera no la borra de la cache del navegador: el
     reintento tiene que saltarsela para ver el estado real. */
  it("el reintento no revalida: pide la respuesta entera", async () => {
    const h = setup();
    h.next = forever;
    await h.loader.load();
    await vi.advanceTimersToNextTimerAsync();
    expect(h.requests).toEqual([undefined, { cache: "reload" }]);
  });

  it("cuando deja de estar pendiente no reintenta mas", async () => {
    const h = setup();
    h.next = forever;
    await h.loader.load();
    h.next = reply({ rows: B, etag: 'W/"b"' });
    await runAll();
    expect(h.requests).toHaveLength(2);
    expect(keys(h.shown)).toEqual(["A/c.mp3"]);
    expect(h.status).toEqual([false, null, false, false]);
  });

  /* Los reintentos son las peticiones que no revalidan. */
  const retries = (h) => h.requests.filter((init) => init?.cache === "reload").length;

  it("una carga pedida desde fuera no reinicia la cuenta ni duplica el temporizador", async () => {
    const h = setup();
    h.next = forever;
    await h.loader.load();
    for (let i = 0; i < 5; i += 1) await vi.advanceTimersToNextTimerAsync();
    await h.loader.load();
    expect(vi.getTimerCount()).toBe(1);
    h.requests.length = 0;
    await runAll();
    expect(h.requests).toHaveLength(RETRIES - 5);
    expect(h.status).toEqual([true, null, false, true]);
  });

  it("con una tanda de cargas ajenas el tope se alcanza igual", async () => {
    const h = setup();
    h.next = forever;
    await h.loader.load();
    for (let i = 0; i < 100 && !h.status[3]; i += 1) {
      await vi.advanceTimersByTimeAsync(5000);
      if (!h.status[3]) await h.loader.load();
    }
    expect(h.status).toEqual([true, null, false, true]);
    expect(retries(h)).toBe(RETRIES);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rendido el reintento, otra carga empieza una cuenta nueva", async () => {
    const h = setup();
    h.next = forever;
    await h.loader.load();
    await runAll();
    h.requests.length = 0;
    await h.loader.load();
    expect(h.status).toEqual([false, null, true, false]);
    await runAll();
    expect(retries(h)).toBe(RETRIES);
  });

  it("una respuesta al dia cierra la cuenta", async () => {
    const h = setup();
    h.next = forever;
    await h.loader.load();
    for (let i = 0; i < 5; i += 1) await vi.advanceTimersToNextTimerAsync();
    h.next = reply();
    await h.loader.load();
    expect(vi.getTimerCount()).toBe(0);
    h.next = forever;
    await h.loader.load();
    const t = Date.now();
    await vi.advanceTimersToNextTimerAsync();
    expect(Date.now() - t).toBe(1200);
  });

  it("una carga pedida desde fuera cancela el reintento programado", async () => {
    const h = setup();
    h.next = forever;
    await h.loader.load();
    for (let i = 0; i < 5; i += 1) await vi.advanceTimersToNextTimerAsync();
    const outside = held();
    h.next = outside.promise;
    h.requests.length = 0;
    const load = h.loader.load();
    await vi.advanceTimersByTimeAsync(15000);
    expect(h.requests).toHaveLength(1);
    h.next = forever;
    outside.send(reply({ pending: true }));
    await load;
    /* La hora del reintento ya paso: sale en cuanto contesta. */
    const t = Date.now();
    await vi.advanceTimersToNextTimerAsync();
    expect(Date.now() - t).toBeLessThanOrEqual(1);
    expect(h.requests.at(-1)).toEqual({ cache: "reload" });
  });

  const cut = () => new TypeError("Failed to fetch");

  it("un corte de red en un reintento cuenta como intento y la espera sigue creciendo", async () => {
    const h = setup();
    h.next = forever;
    await h.loader.load();
    h.next = cut();
    await vi.advanceTimersToNextTimerAsync();
    expect(h.status).toEqual([false, null, true, false]);
    h.next = reply({ rows: B, etag: 'W/"b"' });
    const t = Date.now();
    await vi.advanceTimersToNextTimerAsync();
    expect(Date.now() - t).toBe(2400);
    expect(keys(h.shown)).toEqual(["A/c.mp3"]);
    expect(h.status).toEqual([false, null, false, false]);
  });

  it("si la red no vuelve, para al llegar al tope y acaba en error visible", async () => {
    const h = setup();
    h.next = forever;
    await h.loader.load();
    h.next = cut();
    await runAll();
    expect(h.requests).toHaveLength(1 + RETRIES);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.status).toEqual([true, null, false, true]);
  });

  it("un corte en una carga ajena no detiene el reintento en curso", async () => {
    const h = setup();
    h.next = forever;
    await h.loader.load();
    h.next = cut();
    await h.loader.load();
    expect(h.status).toEqual([false, null, true, false]);
    expect(vi.getTimerCount()).toBe(1);
    h.next = reply();
    await runAll();
    expect(h.status).toEqual([false, null, false, false]);
  });

  it.each([
    ["responde 500", () => reply({ status: 500, body: {} }), null],
    ["caduco Drive", () => reply({ status: 503, body: { code: "reconnect_required" } }), "reconnect_required"],
  ])("si un reintento falla porque %s, acaba en error visible", async (_, fail, code) => {
    const h = setup();
    h.next = forever;
    await h.loader.load();
    h.next = fail();
    await runAll();
    expect(h.requests).toHaveLength(2);
    expect(h.status).toEqual([true, code, false, true]);
  });

  /* El escaneo del servidor supero su tope (X08): error visible con
     Reintentar, nunca un esqueleto eterno ni un reintento automatico. */
  it("un 503 library_scan_slow es un error visible sin reintento automatico", async () => {
    const h = setup();
    h.next = reply({ status: 503, body: { detail: "library_scan_slow", code: "library_scan_slow" } });
    await h.loader.load();
    expect(h.status).toEqual([true, "library_scan_slow", false, false]);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.shown).toBe(null);
    h.next = reply();
    await h.loader.load();
    expect(h.status).toEqual([false, null, false, false]);
    expect(keys(h.shown)).toEqual(["A/a.mp3", "A/b.mp3"]);
  });

  it("un fallo ajeno del servidor corta la cadena y queda como rendida", async () => {
    const h = setup();
    h.next = forever;
    await h.loader.load();
    h.next = reply({ status: 500, body: {} });
    await h.loader.load();
    expect(vi.getTimerCount()).toBe(0);
    expect(h.status).toEqual([true, null, false, true]);
  });

  it("un Reintentar que vuelve a fallar sigue en error; uno que responde lo quita", async () => {
    const h = setup();
    h.next = forever;
    await h.loader.load();
    await runAll();
    h.next = new TypeError("Failed to fetch");
    await h.loader.load();
    expect(h.status).toEqual([true, null, false, true]);
    h.next = reply();
    await h.loader.load();
    expect(h.status).toEqual([false, null, false, false]);
  });

  it("un fallo de la carga normal no es el error del reintento", async () => {
    const h = setup();
    h.next = new TypeError("Failed to fetch");
    await h.loader.load();
    expect(h.status).toEqual([true, null, false, false]);
    expect(h.shown).toBe(null);
  });

  it("reset() cancela el reintento y olvida la cuenta", async () => {
    const h = setup();
    h.next = forever;
    await h.loader.load();
    for (let i = 0; i < 5; i += 1) await vi.advanceTimersToNextTimerAsync();
    h.loader.reset();
    expect(vi.getTimerCount()).toBe(0);
    await h.loader.load();
    const t = Date.now();
    await vi.advanceTimersToNextTimerAsync();
    expect(Date.now() - t).toBe(1200);
  });
});

describe("cambio de cuenta a mitad de la carga", () => {
  const switched = () => reply({ status: 503, body: { code: "account_changed" } });

  it("un 503 account_changed se repite una vez y la biblioteca llega sin error", async () => {
    const h = setup();
    h.next = vi.fn().mockReturnValueOnce(switched()).mockReturnValue(reply({ rows: B, etag: 'W/"b"' }));
    await h.loader.load();
    expect(h.requests).toHaveLength(2);
    expect(keys(h.shown)).toEqual(["A/c.mp3"]);
    expect(h.status).toEqual([false, null, false, false]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("si la repeticion tambien cae en el cambio, acaba en error y no repite mas", async () => {
    const h = setup();
    h.next = () => switched();
    await h.loader.load();
    expect(h.requests).toHaveLength(2);
    expect(h.status).toEqual([true, "account_changed", false, false]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("un Reintentar posterior vuelve a tener su repeticion", async () => {
    const h = setup();
    h.next = () => switched();
    await h.loader.load();
    h.next = vi.fn().mockReturnValueOnce(switched()).mockReturnValue(reply());
    await h.loader.load();
    expect(h.requests).toHaveLength(4);
    expect(h.status).toEqual([false, null, false, false]);
  });

  it("un reset() entre medias deja la repeticion sin efecto", async () => {
    const h = setup();
    h.next = vi.fn().mockReturnValueOnce(switched()).mockReturnValue(reply());
    const pending = h.loader.load();
    h.loader.reset();
    h.shown = null;
    await pending;
    expect(h.shown).toBe(null);
    expect(h.requests).toHaveLength(1);
  });
});

describe("respuestas viejas", () => {
  /* Lo que hace App al cambiar de storage. */
  const switchStorage = (h) => {
    h.loader.reset();
    h.shown = null;
  };
  const untouched = (h) => {
    h.apply.mockClear();
    h.cache.mockClear();
    h.after.mockClear();
    h.status = "intacto";
  };
  const expectUntouched = (h) => {
    expect(h.apply).not.toHaveBeenCalled();
    expect(h.cache).not.toHaveBeenCalled();
    expect(h.after).not.toHaveBeenCalled();
    expect(h.status).toBe("intacto");
    expect(vi.getTimerCount()).toBe(0);
  };

  it.each([
    ["una lista", () => reply({ pending: true })],
    ["un 500", () => reply({ status: 500, body: {} })],
    ["un corte de red", null],
  ])("pedida antes del cambio de storage, %s no toca nada", async (_, answer) => {
    const h = setup();
    const old = held();
    h.next = old.promise;
    const load = h.loader.load();
    switchStorage(h);
    untouched(h);
    if (answer) old.send(answer());
    else old.drop(new TypeError("Failed to fetch"));
    await load;
    expect(h.shown).toBe(null);
    expectUntouched(h);
  });

  it.each([
    ["una lista", () => reply()],
    ["un 500", () => reply({ status: 500, body: {} })],
    ["un corte de red", null],
  ])("si llega despues de una carga mas nueva, %s no la pisa", async (_, answer) => {
    const h = setup();
    const old = held();
    h.next = old.promise;
    const first = h.loader.load();
    h.next = reply({ rows: B, etag: 'W/"b"' });
    await h.loader.load();
    untouched(h);
    if (answer) old.send(answer());
    else old.drop(new TypeError("Failed to fetch"));
    await first;
    expect(keys(h.shown)).toEqual(["A/c.mp3"]);
    expectUntouched(h);
  });

  it("no se aplica aunque llegue antes que la mas nueva", async () => {
    const h = setup();
    const old = held();
    const fresh = held();
    h.next = old.promise;
    const first = h.loader.load();
    h.next = fresh.promise;
    const second = h.loader.load();
    untouched(h);
    old.send(reply());
    await first;
    expectUntouched(h);
    fresh.send(reply({ rows: B, etag: 'W/"b"' }));
    await second;
    expect(keys(h.shown)).toEqual(["A/c.mp3"]);
  });

  it.each([
    ["una lista nueva", 'W/"b"', "json"],
    ["el mismo ETag", 'W/"a"', "arrayBuffer"],
  ])("el cambio mientras se lee el cuerpo de %s tambien la descarta", async (_, etag, read) => {
    const h = setup();
    await h.loader.load();
    const body = held();
    const answer = reply({ etag, pending: true });
    answer[read] = () => body.promise;
    h.next = answer;
    const load = h.loader.load();
    await vi.advanceTimersByTimeAsync(0);
    switchStorage(h);
    untouched(h);
    body.send({ fields: FIELDS, rows: B });
    await load;
    expect(h.shown).toBe(null);
    expectUntouched(h);
  });

  it("el reintento en vuelo al cambiar de storage no repinta la lista anterior", async () => {
    const h = setup();
    h.next = reply({ pending: true });
    await h.loader.load();
    const retry = held();
    h.next = retry.promise;
    await vi.advanceTimersToNextTimerAsync();
    switchStorage(h);
    untouched(h);
    retry.send(reply({ pending: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.shown).toBe(null);
    expectUntouched(h);
  });

  /* deleteSong.js decide con esta lista que se borro de verdad. */
  it("quien la pidio sigue recibiendo sus filas", async () => {
    const h = setup();
    const old = held();
    h.next = old.promise;
    const first = h.loader.load();
    h.next = reply({ rows: B, etag: 'W/"b"' });
    await h.loader.load();
    old.send(reply());
    expect(keys(await first)).toEqual(["A/a.mp3", "A/b.mp3"]);
  });

  it("tras el cambio de storage, un fallo no hereda el reintento rendido", async () => {
    const h = setup();
    h.next = reply({ pending: true });
    await h.loader.load();
    h.next = reply({ status: 500, body: {} });
    await vi.advanceTimersToNextTimerAsync();
    expect(h.status).toEqual([true, null, false, true]);
    switchStorage(h);
    h.next = new TypeError("Failed to fetch");
    await h.loader.load();
    expect(h.status).toEqual([true, null, false, false]);
  });
});

describe("primer escaneo de una carpeta nueva (T85)", () => {
  const partial = (read, rows = A) => reply({ rows, etag: `W/"p${read}"`, pending: true, progress: `${read}/20` });

  it("pide cada ~1,2 s mientras las leidas suben y no gasta reintentos", async () => {
    const h = setup();
    h.next = partial(0);
    await h.loader.load();
    expect(h.progress).toEqual({ read: 0, total: 20 });
    expect(h.status).toEqual([false, null, true, false]);
    for (let n = 1; n <= RETRIES + 5; n += 1) {
      h.next = partial(n);
      const t = Date.now();
      await vi.advanceTimersToNextTimerAsync();
      expect(Date.now() - t).toBe(1200);
      expect(h.progress).toEqual({ read: n, total: 20 });
    }
    expect(h.requests.length).toBe(RETRIES + 6);
    expect(h.status).toEqual([false, null, true, false]);
  });

  it("si las leidas se quedan quietas, acaba en error como cualquier pendiente", async () => {
    const h = setup();
    h.next = () => partial(7);
    await h.loader.load();
    for (let i = 0; i < 100; i += 1) await vi.advanceTimersToNextTimerAsync();
    expect(h.requests.length).toBeLessThanOrEqual(RETRIES + 3);
    expect(h.status).toEqual([true, null, false, true]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("las filas parciales se aplican pero no van al espejo", async () => {
    const h = setup();
    h.next = partial(3);
    await h.loader.load();
    expect(keys(h.shown)).toEqual(["A/a.mp3", "A/b.mp3"]);
    expect(h.apply).toHaveBeenCalledTimes(1);
    expect(h.cache).not.toHaveBeenCalled();
  });

  it("las filas no cambian de sitio al completarse y la final si va al espejo", async () => {
    const h = setup();
    h.next = partial(0);
    await h.loader.load();
    const before = keys(h.shown);
    h.next = partial(2);
    await vi.advanceTimersToNextTimerAsync();
    expect(keys(h.shown)).toEqual(before);
    h.next = reply({ etag: 'W/"final"' });
    await vi.advanceTimersToNextTimerAsync();
    expect(keys(h.shown)).toEqual(before);
    expect(h.progress).toBeNull();
    expect(h.status).toEqual([false, null, false, false]);
    expect(h.cache).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sin cabecera de progreso (un servidor viejo) todo sigue igual", async () => {
    const h = setup();
    h.next = reply({ pending: true });
    await h.loader.load();
    expect(h.progress).toBeNull();
    expect(h.cache).toHaveBeenCalledTimes(1);
    await vi.advanceTimersToNextTimerAsync();
    expect(h.requests.at(-1)).toEqual({ cache: "reload" });
  });
});
