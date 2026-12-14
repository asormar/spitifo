import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { activeGroup, backoffDelay, createQueueStore, groupItems, groupSummary, jobPatch, networkPayload, pollDelay, POLL_ACTIVE_MS, POLL_IDLE_MS, POLL_QUEUED_MS } from "./queueStore.js";
import { noticeFromJob } from "./searchPlan.js";
import { JOB_DISMISS_MS } from "./constants.js";
import { dismissJob, jobsStore } from "./jobsStore.js";
import { ProgressStack } from "./progress.jsx";
import { verdictStore } from "./verdict.js";
import { __setScreenOff } from "../shared/screenState.js";

const track = (n) => ({ source: "itunes", source_id: `t${n}`, title: `Canción ${n}` });
const item = (id, status, extra = {}) => ({
  id: String(id),
  track: track(id),
  source: "itunes",
  fmt: "m4a",
  media: "audio",
  status,
  progress: 0,
  query: "q",
  created_at: 1,
  ...extra,
});
const ok = (items) => ({ ok: true, json: async () => ({ items, running: 0, queued: 0 }) });
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
};

afterEach(() => {
  for (const key of Object.keys(jobsStore.getJobs())) {
    jobsStore.setJobFor(key, { status: "error" });
    dismissJob(key);
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  __setScreenOff(false);
});

describe("cola: espera ante un corte de red", () => {
  it("la espera crece hasta 15 s", () => {
    expect([0, 1, 2, 3, 4, 5, 8].map(backoffDelay)).toEqual([1000, 2000, 4000, 8000, 15000, 15000, 15000]);
  });
});

describe("cola: sondeo adaptativo (P-downloads-pipeline-7)", () => {
  it("rapido con trabajo activo, lento en cola, parado al estar quieto", () => {
    expect(pollDelay({ active: true, busy: true })).toBe(POLL_ACTIVE_MS);
    expect(pollDelay({ busy: true })).toBe(POLL_QUEUED_MS);
    expect(pollDelay({ sheetOpen: true, items: 3 })).toBe(POLL_IDLE_MS);
    expect(pollDelay({})).toBe(null);
    expect(pollDelay({ offline: true, busy: true, retryDelay: 4000 })).toBe(4000);
    expect(pollDelay({ offline: true, capHits: 2 })).toBe(null);
  });
});

describe("cola: fases de red y subida (R2 / P-downloads-pipeline-3)", () => {
  it("publica la fase de espera de Wi-Fi", () => {
    expect(jobPatch(item(40, "queued", { phase: "waiting_wifi" }))).toMatchObject({
      status: "queued", phase: "waiting_wifi", progress: 0,
    });
  });

  it("la subida lleva su propio porcentaje en vez de un 100 falso", () => {
    expect(jobPatch(item(41, "saving", { phase: "uploading", progress: 37 }))).toMatchObject({
      status: "processing", phase: "uploading", progress: 37,
    });
    expect(jobPatch(item(42, "saving")).progress).toBe(100);
  });
});

describe("cola: descargas directas (M12)", () => {
  it("sin tamaño conocido el avance es null, no un 0 %, y los bytes nuevos repintan", () => {
    const s = createQueueStore();
    s.applyPayload({ items: [item(43, "downloading", { progress: null, downloaded_bytes: 10 })] });
    expect(jobsStore.getJobs().itunest43).toMatchObject({ status: "downloading", progress: null });
    const before = s.getState();
    s.applyPayload({ items: [item(43, "downloading", { progress: null, downloaded_bytes: 900 })] });
    expect(s.getState()).not.toBe(before);
  });

  it("cancelRow para la descarga en curso de esa fila, y sin ninguna no pide nada", async () => {
    const fetcher = vi.fn(async () => ok([]));
    const s = createQueueStore(fetcher);
    s.applyPayload({ items: [item(44, "done"), item(45, "downloading")] });
    fetcher.mockClear();
    await s.cancelRow("itunest44");
    expect(fetcher).not.toHaveBeenCalled();
    await s.cancelRow("itunest45");
    expect(fetcher.mock.calls[0][0]).toContain("/downloads/45/cancel");
    expect(fetcher.mock.calls[0][1].method).toBe("POST");
  });
});

describe("cola: espejo de GET /api/downloads", () => {
  it("no emite un snapshot nuevo si el sondeo no trajo cambios (P-render-main-thread-6)", () => {
    const s = createQueueStore();
    let emissions = 0;
    s.subscribe(() => { emissions += 1; });
    const payload = { items: [item(1, "processing", { progress: 40, phase: "processing" })], running: 1, queued: 0 };
    s.applyPayload(payload);
    expect(emissions).toBe(1);
    s.applyPayload(payload);
    s.applyPayload(payload);
    expect(emissions).toBe(1);
    /* El avance real si publica. */
    s.applyPayload({ ...payload, items: [item(1, "processing", { progress: 55, phase: "processing" })] });
    expect(emissions).toBe(2);
    s.dispose();
  });

  it("agrupa por grupo y deja cada item sin grupo en el suyo", () => {
    const s = createQueueStore();
    s.applyPayload({
      items: [
        item(1, "downloading", { group: { id: "album:1", title: "Dynamo", artwork_url: "u" } }),
        item(2, "queued", { group: { id: "album:1", title: "Dynamo" } }),
        item(3, "done"),
      ],
    });
    const groups = s.getState().groups;
    expect(groups.map((g) => g.id)).toEqual(["album:1", "single:3"]);
    expect(groups[0].title).toBe("Dynamo");
    expect(groups[0].items.map((i) => i.id)).toEqual(["1", "2"]);
    expect(groups[1].title).toBe("Canción 3");
    expect(groupSummary(groups[0])).toMatchObject({
      total: 2, done: 0, running: 1, queued: 1, ended: false,
    });
    expect(groupSummary(groups[1])).toMatchObject({ total: 1, done: 1, ended: true });
    s.dispose();
  });

  it("publica cada item en jobsStore con la clave de su fila", () => {
    const s = createQueueStore();
    s.applyPayload({ items: [item(4, "downloading", { progress: 62.4, phase: "downloading" })] });
    expect(jobsStore.getJobs().itunest4).toMatchObject({
      status: "downloading", phase: "downloading", progress: 62, title: "Canción 4", key: "itunest4",
    });
    s.dispose();
  });

  it("traduce 'saving' a la fase que entiende el anillo", () => {
    const s = createQueueStore();
    s.applyPayload({ items: [item(5, "saving")] });
    expect(jobsStore.getJobs().itunest5).toMatchObject({ status: "processing", phase: "saving" });
    s.dispose();
  });

  it("el veredicto y el refresco de biblioteca corren UNA vez por pista terminada", () => {
    const s = createQueueStore();
    const onLibrary = vi.fn();
    const onToast = vi.fn();
    const verdict = vi.spyOn(verdictStore, "setFromDownload").mockImplementation(() => {});
    s.setHooks({ onLibrary, onToast });
    const queued = item(6, "queued", {
      group: { id: "album:2", title: "Dynamo" }, match: "match", real_title: "Real",
    });
    const done = { ...queued, status: "done", filename: "x.mp3", size_mb: 4 };
    s.applyPayload({ items: [queued] });
    s.applyPayload({ items: [done] });
    s.applyPayload({ items: [done] });
    expect(verdict).toHaveBeenCalledTimes(1);
    expect(verdict).toHaveBeenCalledWith(queued.track, "q", { match: "match", real_title: "Real" });
    expect(onLibrary).toHaveBeenCalledTimes(1);
    expect(onToast).not.toHaveBeenCalled();
    expect(jobsStore.getJobs()["album:2"]).toMatchObject({
      status: "done",
      summary: "Dynamo: 1 canción descargada",
    });
    s.dispose();
  });

  it("un album de 15 pistas refresca la biblioteca UNA vez, al terminar la ultima (P-downloads-pipeline-2)", () => {
    const s = createQueueStore();
    const onLibrary = vi.fn();
    s.setHooks({ onLibrary });
    const group = { id: "album:big", title: "Un album grande" };
    const ids = Array.from({ length: 15 }, (_, i) => String(i + 100));

    // Encolado: las 15 en "queued", ninguna termino todavia.
    s.applyPayload({ items: ids.map((id) => item(id, "queued", { group })) });
    expect(onLibrary).not.toHaveBeenCalled();

    // Van terminando de a una, en cualquier orden, menos la ultima.
    for (const id of ids.slice(0, -1)) {
      s.applyPayload({
        items: ids.map((i) => item(i, i === id || ids.indexOf(i) < ids.indexOf(id) ? "done" : "queued", { group })),
      });
    }
    expect(onLibrary).not.toHaveBeenCalled();

    // La ultima pista del grupo termina: el grupo esta "ended" recien ahora.
    s.applyPayload({ items: ids.map((id) => item(id, "done", { group })) });
    expect(onLibrary).toHaveBeenCalledTimes(1);
    s.dispose();
  });

  it("una descarga suelta (sin grupo) sigue refrescando apenas termina", () => {
    const s = createQueueStore();
    const onLibrary = vi.fn();
    s.setHooks({ onLibrary });
    s.applyPayload({ items: [item(50, "queued")] });
    s.applyPayload({ items: [item(50, "done")] });
    expect(onLibrary).toHaveBeenCalledTimes(1);
    s.dispose();
  });

  it.each(["error", "cancelled"])("un grupo que cierra con la ultima en %s refresca una vez lo ya bajado", (last) => {
    const s = createQueueStore();
    const onLibrary = vi.fn();
    s.setHooks({ onLibrary });
    const group = { id: `album:${last}`, title: "Dynamo" };
    const poll = (a, b) => s.applyPayload({ items: [item(60, a, { group }), item(61, b, { group })] });
    poll("queued", "queued");
    poll("done", "downloading");
    expect(onLibrary).not.toHaveBeenCalled();
    poll("done", last);
    poll("done", last);
    expect(onLibrary).toHaveBeenCalledTimes(1);
    s.dispose();
  });

  it("reintentar la fallida sin que baje nada nuevo no vuelve a refrescar", () => {
    const s = createQueueStore();
    const onLibrary = vi.fn();
    s.setHooks({ onLibrary });
    const group = { id: "album:retry", title: "Dynamo" };
    const poll = (b) => s.applyPayload({ items: [item(62, "done", { group }), item(63, b, { group })] });
    s.applyPayload({ items: [item(62, "queued", { group }), item(63, "queued", { group })] });
    poll("error");
    poll("queued");
    poll("error");
    expect(onLibrary).toHaveBeenCalledTimes(1);
    s.dispose();
  });

  it("un grupo que sale de la cola sin verse cerrar refresca una vez", () => {
    const s = createQueueStore();
    const onLibrary = vi.fn();
    s.setHooks({ onLibrary });
    const group = { id: "album:gone", title: "Dynamo" };
    s.applyPayload({ items: [item(65, "queued", { group }), item(66, "queued", { group })] });
    s.applyPayload({ items: [item(65, "done", { group }), item(66, "downloading", { group })] });
    s.applyPayload({ items: [] });
    s.applyPayload({ items: [] });
    expect(onLibrary).toHaveBeenCalledTimes(1);
    s.dispose();
  });

  it("un grupo sin ninguna pista bajada no refresca", () => {
    const s = createQueueStore();
    const onLibrary = vi.fn();
    s.setHooks({ onLibrary });
    const group = { id: "album:none", title: "Dynamo" };
    s.applyPayload({ items: [item(64, "queued", { group })] });
    s.applyPayload({ items: [item(64, "cancelled", { group })] });
    expect(onLibrary).not.toHaveBeenCalled();
    s.dispose();
  });

  it("no avisa al terminar un grupo de una sola pista", () => {
    const s = createQueueStore();
    const onToast = vi.fn();
    s.setHooks({ onToast });
    s.applyPayload({ items: [item(7, "queued")] });
    s.applyPayload({ items: [item(7, "done")] });
    expect(onToast).not.toHaveBeenCalled();
    s.dispose();
  });

  it("resuelve a quien espera el resultado cuando el item llega a done", async () => {
    const s = createQueueStore();
    const p = s.waitForItem("8");
    s.applyPayload({ items: [item(8, "done", { filename: "y.mp3", size_mb: 3, match: "partial" })] });
    await expect(p).resolves.toEqual({ filename: "y.mp3", size_mb: 3, match: "partial", real_title: undefined });
    s.dispose();
  });

  it("dos esperas al mismo item terminan las dos", async () => {
    const s = createQueueStore();
    const p1 = s.waitForItem("94");
    const p2 = s.waitForItem("94");
    s.applyPayload({ items: [item(94, "done", { filename: "y.mp3", size_mb: 3 })] });
    await expect(p1).resolves.toEqual({ filename: "y.mp3", size_mb: 3, match: undefined, real_title: undefined });
    await expect(p2).resolves.toEqual({ filename: "y.mp3", size_mb: 3, match: undefined, real_title: undefined });
    s.dispose();
  });

  it("un item cancelado rechaza con .cancelled", async () => {
    const s = createQueueStore();
    const p = s.waitForItem("9");
    s.applyPayload({ items: [item(9, "cancelled")] });
    await expect(p).rejects.toMatchObject({ cancelled: true });
    s.dispose();
  });
});

describe("cola: red y reenganche", () => {
  it("marca offline en un fallo y lo quita con la primera respuesta", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce(ok([]));
    const s = createQueueStore(fetchImpl);
    await s.pollNow();
    expect(s.getOffline()).toBe(true);
    expect(s.getState().groups).toEqual([]);
    await s.pollNow();
    expect(s.getOffline()).toBe(false);
    s.dispose();
  });

  it("el primer reintento tras un corte es a 1 s, no a 2", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn().mockRejectedValue(new Error("Failed to fetch"));
    const s = createQueueStore(fetchImpl);
    await s.pollNow();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    s.dispose();
  });

  it("un error de red no borra el ultimo estado conocido", async () => {
    vi.useFakeTimers();
    const busy = item(10, "downloading", { progress: 44 });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(ok([busy]))
      .mockRejectedValueOnce(new Error("Failed to fetch"));
    const s = createQueueStore(fetchImpl);
    await s.pollNow();
    await s.pollNow();
    expect(s.getOffline()).toBe(true);
    expect(s.getState().items[0]).toMatchObject({ status: "downloading", progress: 44 });
    s.dispose();
  });

  it("resumed se poda cuando el item desaparece: no queda colgado para siempre", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(ok([item(70, "downloading", { progress: 40 })]))
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce(ok([item(70, "downloading", { progress: 40 })]))
      .mockResolvedValueOnce(ok([]))
      .mockResolvedValueOnce(ok([item(70, "downloading", { progress: 40 })]));
    const s = createQueueStore(fetchImpl);
    await s.pollNow(); // en marcha al 40 %
    await s.pollNow(); // corte de red: el 40 % sigue siendo el ultimo conocido
    await s.pollNow(); // vuelve: markResumed guarda el 40 % antes de leer la respuesta
    expect(s.getState().items[0]).toMatchObject({ resumedFrom: 40 });
    await s.pollNow(); // el item desaparece del todo
    await s.pollNow(); // "reaparece" (mismo id): sin poda arrastraria el 40 % de antes
    expect(s.getState().items[0].resumedFrom).toBeUndefined();
    s.dispose();
  });

  it("al abrir avisa una sola vez con las descargas que venian andando", async () => {
    vi.useFakeTimers();
    const onToast = vi.fn();
    const s = createQueueStore(vi.fn().mockResolvedValue(ok([
      item(11, "downloading"),
      item(12, "queued"),
      item(13, "done"),
    ])));
    s.setHooks({ onToast });
    await s.hydrate();
    expect(onToast).toHaveBeenCalledTimes(1);
    expect(onToast).toHaveBeenCalledWith("Seguimos con 2 descargas que dejaste en marcha.");
    s.dispose();
  });

  it("sin nada pendiente, abrir no deja un sondeo corriendo", async () => {
    vi.useFakeTimers();
    const s = createQueueStore(vi.fn().mockResolvedValue(ok([])));
    await s.hydrate();
    expect(vi.getTimerCount()).toBe(0);
    s.dispose();
  });

  it("hydrate con payload aplica el GET del arranque sin repetirlo", async () => {
    vi.useFakeTimers();
    const onToast = vi.fn();
    const fetchImpl = vi.fn().mockResolvedValue(ok([]));
    const s = createQueueStore(fetchImpl);
    s.setHooks({ onToast });
    await s.hydrate({ items: [item(30, "downloading")], running: 1, queued: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(onToast).toHaveBeenCalledTimes(1);
    expect(onToast).toHaveBeenCalledWith("Seguimos con la descarga que dejaste en marcha.");
    expect(s.getState().items[0]).toMatchObject({ id: "30", status: "downloading" });
    s.dispose();
  });
});

describe("cola: un solo sondeo en vuelo", () => {
  it("dos llamadas durante el vuelo hacen dos GET en orden y gana el payload nuevo", async () => {
    const old = deferred();
    const fresh = deferred();
    const fetchImpl = vi.fn().mockImplementationOnce(() => old.promise).mockImplementationOnce(() => fresh.promise);
    const s = createQueueStore(fetchImpl);
    const p1 = s.pollNow();
    const p2 = s.pollNow();
    /* La segunda peticion no sale: se queda con la promesa que ya corre. */
    expect(p2).toBe(p1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    old.resolve(ok([item(40, "queued")]));
    await p1;
    /* Al terminar la primera, el `again` lanza exactamente una pasada mas. */
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    fresh.resolve(ok([item(41, "downloading", { progress: 70 })]));
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(s.getState().items.map((i) => i.id)).toEqual(["41"]);
    expect(s.getState().items[0]).toMatchObject({ status: "downloading", progress: 70 });
    s.dispose();
  });

  it("sin red, sin trabajo y sin hoja deja de reintentar tras dos topes de 15 s", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn().mockRejectedValue(new Error("Failed to fetch"));
    const s = createQueueStore(fetchImpl);
    await s.pollNow();
    for (const ms of [1000, 2000, 4000, 8000, 15000, 15000, 60000]) {
      await vi.advanceTimersByTimeAsync(ms);
    }
    /* 1, 2, 4, 8, 15 y 15: la segunda espera larga no vuelve a programar. */
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    expect(vi.getTimerCount()).toBe(0);
    expect(s.getOffline()).toBe(true);
    /* La siguiente accion del usuario vuelve a sondear. */
    await s.pollNow();
    expect(fetchImpl).toHaveBeenCalledTimes(7);
    s.dispose();
  });
});

describe("groupItems con datos del servidor", () => {
  it("mantiene el orden y el id del grupo entre sondeos", () => {
    const a = item(1, "queued", { group: { id: "album:1", title: "A" } });
    expect(groupItems([a])[0].id).toBe(groupItems([a, item(2, "done")])[0].id);
  });
});

describe("cola: la pildora", () => {
  it("muestra el grupo que esta bajando, no el mas nuevo que espera turno", () => {
    const it = (id, group, status) => ({ id, status, title: id, group: { id: group, title: group } });
    const groups = groupItems([it("a", "Doble vida", "queued"), it("b", "Signos", "downloading"), it("c", "Signos", "queued")]);
    expect(activeGroup(groups).title).toBe("Signos");
    expect(activeGroup(groupItems([it("a", "Doble vida", "queued")])).title).toBe("Doble vida");
    expect(activeGroup(groupItems([it("a", "Doble vida", "done")]))).toBe(null);
  });
});

/* Node no tiene document: el test lo simula para probar visibilitychange. */
const fakeDocument = (state, listeners) => ({
  get visibilityState() {
    return state.value;
  },
  addEventListener: vi.fn((type, fn) => {
    listeners[type] = fn;
  }),
});

describe("cola: pantalla oculta", () => {
  it("con trabajo pendiente y la pantalla apagada no arma el sondeo", async () => {
    vi.useFakeTimers();
    const state = { value: "hidden" };
    const listeners = {};
    vi.stubGlobal("document", fakeDocument(state, listeners));
    vi.stubGlobal("window", { addEventListener: vi.fn() });
    const fetchImpl = vi.fn().mockResolvedValue(ok([]));
    const s = createQueueStore(fetchImpl);
    await s.hydrate({ items: [item(60, "downloading")], running: 1, queued: 0 });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60000);
    expect(fetchImpl).not.toHaveBeenCalled();
    s.dispose();
  });

  it("al volver visible sondea enseguida aunque no quedara temporizador", async () => {
    vi.useFakeTimers();
    const state = { value: "hidden" };
    const listeners = {};
    vi.stubGlobal("document", fakeDocument(state, listeners));
    vi.stubGlobal("window", { addEventListener: vi.fn() });
    const fetchImpl = vi.fn().mockResolvedValue(ok([]));
    const s = createQueueStore(fetchImpl);
    await s.hydrate({ items: [item(61, "downloading")], running: 1, queued: 0 });
    expect(vi.getTimerCount()).toBe(0);
    state.value = "visible";
    await listeners.visibilitychange();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    s.dispose();
  });
});

describe("cola: pantalla apagada (no solo pestaña tapada)", () => {
  it("con trabajo pendiente y la pantalla apagada cae al sondeo lento de 10 s", async () => {
    vi.useFakeTimers();
    __setScreenOff(true);
    const fetchImpl = vi.fn().mockResolvedValue(ok([item(70, "downloading")]));
    const s = createQueueStore(fetchImpl);
    await s.hydrate({ items: [item(70, "downloading")], running: 1, queued: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(9999);
    expect(fetchImpl).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    s.dispose();
  });

  it("con la pantalla encendida sigue al sondeo rapido de siempre", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn().mockResolvedValue(ok([item(71, "downloading")]));
    const s = createQueueStore(fetchImpl);
    await s.hydrate({ items: [item(71, "downloading")], running: 1, queued: 0 });
    await vi.advanceTimersByTimeAsync(POLL_ACTIVE_MS - 1);
    expect(fetchImpl).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    s.dispose();
  });
});

describe("cola: sondeo con plazo", () => {
  it("un GET que no responde aborta a los 10 s, marca offline y permite otro sondeo", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi
      .fn()
      .mockImplementationOnce(
        (url, init) =>
          new Promise((resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(new Error("abort")));
          })
      )
      .mockResolvedValueOnce(ok([]));
    const s = createQueueStore(fetchImpl);
    s.pollNow();
    expect(fetchImpl.mock.calls[0][1]).toHaveProperty("signal");
    await vi.advanceTimersByTimeAsync(9999);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(s.getOffline()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.getOffline()).toBe(true);
    /* El fallo entra en la espera creciente: primer reintento a 1 s. */
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(s.getOffline()).toBe(false);
    s.dispose();
  });
});

describe("R05: el fallo de la cola se cuenta en español", () => {
  it("un item fallido en inglés entrega su error_code y un finished que noticeFromJob traduce", async () => {
    const s = createQueueStore();
    const p = s.waitForItem("90");
    s.applyPayload({ items: [item(90, "error", {
      error: "ERROR: [youtube] Video unavailable", error_code: "unavailable",
    })] });
    const err = await p.catch((e) => e);
    expect(err.error_code).toBe("unavailable");
    expect(err.finished).toMatchObject({ status: "error", error_code: "unavailable" });
    expect(noticeFromJob(err.finished)).toEqual({
      tone: "err", text: "Este vídeo ya no está disponible.", cookies: false,
    });
    expect(err.notice.text).not.toContain("Video unavailable");
    s.dispose();
  });

  it("un fallo sin código conocido tampoco deja escapar el texto de yt-dlp", async () => {
    const s = createQueueStore();
    const p = s.waitForItem("91");
    s.applyPayload({ items: [item(91, "error", { error: "HTTPError 429: too many requests" })] });
    const err = await p.catch((e) => e);
    expect(noticeFromJob(err.finished)).toEqual({
      tone: "err", text: "No se pudo descargar esta canción. Vuelve a intentarlo.", cookies: false,
    });
    expect(err.notice.text).not.toContain("HTTPError");
    s.dispose();
  });
});

describe("R05: el tipo de red no se inventa con effectiveType", () => {
  it("sin tipo nativo, effectiveType deja el tipo en unknown aunque haya Solo Wi-Fi", () => {
    vi.stubGlobal("window", {
      navigator: { connection: { effectiveType: "4g" }, onLine: true },
      localStorage: { getItem: (k) => (k === "spitifo:download-wifi-only" ? "1" : null) },
    });
    const payload = networkPayload();
    expect(payload.type).toBe("unknown");
    expect(payload.wifi_only).toBe(true);
  });

  it("navigator.connection.type sí se respeta", () => {
    vi.stubGlobal("window", {
      navigator: { connection: { type: "wifi", effectiveType: "4g" }, onLine: true },
      localStorage: { getItem: () => null },
    });
    expect(networkPayload().type).toBe("wifi");
  });
});

describe("cola: informe de red perdido", () => {
  it("lo repite una vez por consulta mientras algo espere el informe", async () => {
    let items = [
      item(80, "queued", { phase: "waiting_report" }),
      item(81, "queued", { phase: "waiting_report" }),
    ];
    let reports = 0;
    vi.stubGlobal("fetch", vi.fn(async (url) => {
      if (url.endsWith("/downloads/network")) {
        reports += 1;
        throw new Error("sin red");
      }
      return ok(items);
    }));
    /* El store real: los de transporte inyectado no informan. */
    const s = createQueueStore();
    await s.pollNow();
    expect(reports).toBe(1);
    await s.pollNow();
    expect(reports).toBe(2);
    items = [item(80, "downloading")];
    await s.pollNow();
    expect(reports).toBe(2);
    s.dispose();
  });
});

describe("R33: un solo aviso por descarga o álbum", () => {
  it("un álbum de 4 canciones da un solo aviso al acabar y ninguna tarjeta por pista", () => {
    const s = createQueueStore();
    const onToast = vi.fn();
    s.setHooks({ onToast });
    const group = { id: "album:malq", title: "EL MAL QUERER" };
    const ids = ["201", "202", "203", "204"];

    s.applyPayload({ items: ids.map((id) => item(id, "queued", { group })) });
    expect(renderToStaticMarkup(h(ProgressStack))).not.toContain('class="prog ');

    for (const n of [1, 2, 3]) {
      s.applyPayload({
        items: ids.map((id, idx) => item(id, idx < n ? "done" : "queued", { group })),
      });
      expect(renderToStaticMarkup(h(ProgressStack))).not.toContain('class="prog ');
    }

    s.applyPayload({ items: ids.map((id) => item(id, "done", { group })) });
    const html = renderToStaticMarkup(h(ProgressStack));
    expect(onToast).not.toHaveBeenCalled();
    expect(html.match(/class="prog /g)).toHaveLength(1);
    expect(html).toContain("is-done");
    expect(html).toContain("EL MAL QUERER: 4 canciones descargadas");
    expect(html).not.toContain("Listo, está en tu biblioteca");
    s.dispose();
  });

  it("un álbum con un fallo da el aviso 'D de T, 1 falló' y la fila conserva su motivo R05", () => {
    vi.useFakeTimers();
    const s = createQueueStore();
    const onToast = vi.fn();
    s.setHooks({ onToast });
    const group = { id: "album:malq-fail", title: "EL MAL QUERER" };

    s.applyPayload({
      items: [
        item("211", "queued", { group }),
        item("212", "queued", { group }),
        item("213", "queued", { group }),
        item("214", "queued", { group }),
      ],
    });
    s.applyPayload({
      items: [
        item("211", "done", { group }),
        item("212", "done", { group }),
        item("213", "error", { group, error: "network", error_code: "transient" }),
        item("214", "done", { group }),
      ],
    });

    const html = renderToStaticMarkup(h(ProgressStack));
    expect(onToast).not.toHaveBeenCalled();
    expect(html.match(/class="prog /g)).toHaveLength(1);
    expect(html).toContain("is-failed");
    expect(html).toContain("EL MAL QUERER: 3 de 4, 1 falló");
    expect(html).not.toContain("Listo, está en tu biblioteca");
    expect(jobsStore.getJobs().itunest213).toMatchObject({
      status: "error",
      error_code: "transient",
    });

    vi.advanceTimersByTime(JOB_DISMISS_MS);
    expect(renderToStaticMarkup(h(ProgressStack))).not.toContain('class="prog ');
    expect(jobsStore.getJobs().itunest213.status).toBe("error");
    s.dispose();
  });

  it("una descarga suelta en cola da un solo aviso 'Listo, está en tu biblioteca'", () => {
    const s = createQueueStore();
    const onToast = vi.fn();
    s.setHooks({ onToast });
    s.applyPayload({ items: [item("221", "queued")] });
    s.applyPayload({ items: [item("221", "done")] });
    const html = renderToStaticMarkup(h(ProgressStack));
    expect(onToast).not.toHaveBeenCalled();
    expect(html.match(/class="prog /g)).toHaveLength(1);
    expect(html).toContain("is-done");
    expect(html).toContain("Listo, está en tu biblioteca");
    s.dispose();
  });

  it("un álbum cancelado entero no saca aviso de descargadas", () => {
    const s = createQueueStore();
    const onToast = vi.fn();
    s.setHooks({ onToast });
    const group = { id: "album:cancel", title: "EL MAL QUERER" };
    s.applyPayload({ items: [item("231", "queued", { group })] });
    s.applyPayload({ items: [item("231", "cancelled", { group })] });
    expect(onToast).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(h(ProgressStack))).not.toContain('class="prog ');
    s.dispose();
  });

  const cards = () => renderToStaticMarkup(h(ProgressStack)).match(/class="prog /g)?.length || 0;
  const g = { id: "playlist:7", title: "Verano" };

  it("un fallo repetido tras reintentar vuelve a avisar, aunque la tarjeta anterior ya venció", () => {
    vi.useFakeTimers();
    const s = createQueueStore();
    const poll = (b) => s.applyPayload({ items: [item(241, "done", { group: g }), item(242, b, { group: g })] });
    poll("queued");
    poll("error");
    vi.advanceTimersByTime(JOB_DISMISS_MS);
    expect(cards()).toBe(0);
    poll("queued");
    poll("error");
    expect(cards()).toBe(1);
    s.dispose();
  });

  it("reintentar con éxito cambia el aviso de fallo por uno solo de éxito", () => {
    const s = createQueueStore();
    const poll = (b) => s.applyPayload({ items: [item(243, "done", { group: g }), item(244, b, { group: g })] });
    poll("queued");
    poll("error");
    poll("queued");
    expect(cards()).toBe(0);
    poll("done");
    expect(cards()).toBe(1);
    expect(renderToStaticMarkup(h(ProgressStack))).toContain("Verano: 2 canciones descargadas");
    s.dispose();
  });

  it("un grupo que ningún sondeo vio en marcha también avisa una vez", () => {
    const s = createQueueStore();
    s.applyPayload({ items: [] });
    s.applyPayload({ items: [item(245, "done", { group: g })] });
    s.applyPayload({ items: [item(245, "done", { group: g })] });
    expect(cards()).toBe(1);
    expect(renderToStaticMarkup(h(ProgressStack))).toContain("Verano: 1 canción descargada");
    s.dispose();
  });

  it("lo que ya estaba terminado al abrir no avisa al llegar el segundo sondeo", () => {
    const s = createQueueStore();
    const old = [
      item(251, "done"), item(252, "error", { error_code: "transient" }),
      item(253, "done", { group: g }),
    ];
    s.applyPayload({ items: old });
    s.applyPayload({ items: [item(254, "queued"), ...old] });
    s.applyPayload({ items: [item(254, "done"), ...old] });
    expect(cards()).toBe(1);
    expect(renderToStaticMarkup(h(ProgressStack))).toContain("Canción 254");
    /* La fila de la fallida conserva su motivo, sin tarjeta. */
    expect(jobsStore.getJobs().itunest252).toMatchObject({ status: "error", error_code: "transient" });
    s.dispose();
  });
});
