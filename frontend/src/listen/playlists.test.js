import { describe, expect, it, vi } from "vitest";
import {
  createPlaylists,
  duplicatesIn,
  membersOf,
  moveGroup,
  moveKey,
  payloadOf,
  visibleToKeyIndex,
} from "./playlists.js";

/* fetch falso: cada peticion queda en `calls` y se resuelve a mano con
   `settle(i, ...)`, para controlar el orden en que "llega" cada respuesta. */
function setup() {
  const calls = [];
  const fetchFn = (url, init = {}) =>
    new Promise((resolve) => {
      calls.push({
        url,
        method: init.method || "GET",
        body: init.body ? JSON.parse(init.body) : null,
        resolve,
      });
    });
  let n = 0;
  const store = createPlaylists({
    fetchFn,
    now: () => 1000 + ++n,
    uuid: () => `id-${++n}`,
  });
  const errors = [];
  store.onError((m) => errors.push(m));
  return { store, calls, errors };
}

const json = (status, data) => ({
  ok: status < 400,
  status,
  json: async () => data,
});
const saved = (call, extra = {}) => json(200, { id: "x", updated_at: 1, ...call.body, ...extra });
const tick = () => new Promise((r) => setTimeout(r, 0));

const P = (id, name, keys = []) => ({ id, name, keys, updated_at: 1 });

async function loaded(lists) {
  const t = setup();
  const done = t.store.load();
  t.calls[0].resolve(json(200, { playlists: lists }));
  await done;
  return t;
}

describe("load", () => {
  it("fills the list sorted by name and marks it ready", async () => {
    const { store, calls } = await loaded([P("b", "ñu"), P("a", "Álbum"), P("c", "casa")]);
    expect(calls[0].url).toBe("/api/playlists");
    const s = store.getState();
    expect(s.ready).toBe(true);
    expect(s.error).toBe(false);
    expect(s.list.map((p) => p.name)).toEqual(["Álbum", "casa", "ñu"]);
  });

  it("keeps the error code so the view can offer reconnecting", async () => {
    const { store, calls } = setup();
    const done = store.load();
    calls[0].resolve(json(503, { code: "reconnect_required" }));
    await done;
    expect(store.getState()).toMatchObject({ ready: false, error: true, errorCode: "reconnect_required" });
  });

  it("flags a network failure and recovers on retry", async () => {
    const { store, calls } = setup();
    const first = store.load();
    calls[0].resolve(Promise.reject(new TypeError("Failed to fetch")));
    await first;
    expect(store.getState()).toMatchObject({ ready: false, error: true, errorCode: null });
    const retry = store.load();
    calls[1].resolve(json(200, { playlists: [P("a", "A")] }));
    await retry;
    expect(store.getState()).toMatchObject({ ready: true, error: false });
  });

  it("does not repeat the request while loading or once ready", async () => {
    const { store, calls } = setup();
    const a = store.load();
    store.load();
    expect(calls).toHaveLength(1);
    calls[0].resolve(json(200, { playlists: [] }));
    await a;
    await store.load();
    expect(calls).toHaveLength(1);
    store.load(true);
    expect(calls).toHaveLength(2);
  });
});

describe("create", () => {
  it("is visible before the PUT resolves and confirms afterwards", async () => {
    const { store, calls } = await loaded([]);
    const id = store.create("  Mi lista ", ["k1", "k1", "k2"]);
    expect(store.getState().list).toMatchObject([{ id, name: "Mi lista", keys: ["k1", "k2"] }]);
    await tick();
    expect(calls[1]).toMatchObject({
      method: "PUT",
      url: `/api/playlists/${id}`,
      body: { name: "Mi lista", keys: ["k1", "k2"] },
    });
    calls[1].resolve(saved(calls[1], { id }));
    await tick();
    expect(store.getState().list[0].id).toBe(id);
  });

  it("refuses an empty name", async () => {
    const { store, calls } = await loaded([]);
    expect(store.create("   ")).toBeNull();
    expect(calls).toHaveLength(1);
  });
});

describe("editing", () => {
  it("addKeys skips the keys already present and counts the new ones", async () => {
    const { store, calls } = await loaded([P("a", "A", ["k1"])]);
    expect(store.addKeys("a", ["k1", "k2", "k2", "k3"])).toBe(2);
    expect(store.getState().list[0].keys).toEqual(["k1", "k2", "k3"]);
    expect(store.addKeys("a", ["k1"])).toBe(0);
    expect(store.addKeys("nope", ["k1"])).toBe(0);
    await tick();
    expect(calls).toHaveLength(2);
    expect(calls[1].body.keys).toEqual(["k1", "k2", "k3"]);
  });

  it("addKeys revierte solo esa operación si el guardado falla", async () => {
    const { store, calls, errors } = await loaded([P("a", "A", ["k1"])]);
    expect(store.addKeys("a", ["k2"])).toBe(1);
    expect(store.getState().list[0].keys).toEqual(["k1", "k2"]);
    await tick();
    calls[1].resolve(json(503, { code: "nope" }));
    await tick();
    expect(store.getState().list[0].keys).toEqual(["k1"]);
    expect(errors).toHaveLength(1);
  });

  it("addKeys no pisa un cambio posterior al revertir un fallo", async () => {
    const { store, calls, errors } = await loaded([P("a", "A", ["k1"])]);
    store.addKeys("a", ["k2"]);
    store.addKeys("a", ["k3"]);
    expect(store.getState().list[0].keys).toEqual(["k1", "k2", "k3"]);
    await tick();
    // falla el guardado de k2; k3 (cambio posterior) no se pisa
    calls[1].resolve(json(503, { code: "nope" }));
    await tick();
    expect(store.getState().list[0].keys).toEqual(["k1", "k3"]);
    expect(errors).toHaveLength(1);
  });

  it("removeKey and move change the order and send the result", async () => {
    const { store, calls } = await loaded([P("a", "A", ["x", "y", "z"])]);
    expect(store.move("a", 0, 2)).toBe(true);
    expect(store.getState().list[0].keys).toEqual(["y", "z", "x"]);
    expect(store.move("a", 1, 1)).toBe(false);
    expect(store.move("a", 0, 9)).toBe(false);
    expect(store.removeKey("a", "z")).toBe(true);
    expect(store.removeKey("a", "z")).toBe(false);
    expect(store.getState().list[0].keys).toEqual(["y", "x"]);
    await tick();
    expect(calls[1].body.keys).toEqual(["y", "z", "x"]);
  });

  it("restoreKey puts a removed key back at its old position and sends it", async () => {
    const { store, calls } = await loaded([P("a", "A", ["x", "y", "z"])]);
    store.removeKey("a", "y");
    expect(store.restoreKey("a", "y", 1)).toBe(true);
    expect(store.getState().list[0].keys).toEqual(["x", "y", "z"]);
    await tick();
    calls[1].resolve(saved(calls[1]));
    await tick();
    expect(calls).toHaveLength(3);
    expect(calls[2].body.keys).toEqual(["x", "y", "z"]);
  });

  it("dropKey quita con aviso y su Deshacer devuelve la clave a su sitio", async () => {
    const { store } = await loaded([P("a", "Alfa", ["x", "y", "z"])]);
    const show = vi.fn();
    expect(store.dropKey("a", "y", show)).toBe(true);
    expect(store.getState().list[0].keys).toEqual(["x", "z"]);
    expect(show).toHaveBeenCalledWith("Quitada de «Alfa»", { label: "Deshacer", run: expect.any(Function) });
    show.mock.calls[0][1].run();
    expect(store.getState().list[0].keys).toEqual(["x", "y", "z"]);
  });

  it("dropKey de lo que no esta en la lista no avisa", async () => {
    const { store } = await loaded([P("a", "Alfa", ["x"])]);
    const show = vi.fn();
    expect(store.dropKey("a", "nope", show)).toBe(false);
    expect(store.dropKey("nope", "x", show)).toBe(false);
    expect(show).not.toHaveBeenCalled();
  });

  it("restoreKey clamps the position, never duplicates and ignores unknown lists", async () => {
    const { store } = await loaded([P("a", "A", ["x", "y", "z"])]);
    store.removeKey("a", "z");
    store.removeKey("a", "y");
    expect(store.restoreKey("a", "z", 9)).toBe(true);
    expect(store.getState().list[0].keys).toEqual(["x", "z"]);
    expect(store.restoreKey("a", "y", -3)).toBe(true);
    expect(store.getState().list[0].keys).toEqual(["y", "x", "z"]);
    expect(store.restoreKey("a", "y", 0)).toBe(false);
    expect(store.restoreKey("nope", "y", 0)).toBe(false);
    expect(store.getState().list[0].keys).toEqual(["y", "x", "z"]);
  });

  it("rename keeps the list sorted and trims the name", async () => {
    const { store } = await loaded([P("a", "Alfa"), P("b", "Beta")]);
    expect(store.rename("a", " Zeta ")).toBe(true);
    expect(store.getState().list.map((p) => p.name)).toEqual(["Beta", "Zeta"]);
    expect(store.rename("a", "Zeta")).toBe(false);
    expect(store.rename("a", "  ")).toBe(false);
  });
});

describe("failures", () => {
  it("reverts to the confirmed version and reports it", async () => {
    const { store, calls, errors } = await loaded([P("a", "Alfa", ["k1"])]);
    store.addKeys("a", ["k2"]);
    await tick();
    calls[1].resolve(json(500, {}));
    await tick();
    expect(store.getState().list[0].keys).toEqual(["k1"]);
    expect(errors).toEqual(["No se pudo guardar «Alfa». Se deshizo el cambio."]);
  });

  it("drops a playlist that never reached the server", async () => {
    const { store, calls, errors } = await loaded([]);
    store.create("Nueva");
    await tick();
    calls[1].resolve(Promise.reject(new TypeError("Failed to fetch")));
    await tick();
    expect(store.getState().list).toEqual([]);
    expect(errors).toEqual(["No se pudo crear la lista «Nueva»."]);
  });

  it("explains an expired Drive session", async () => {
    const { store, calls, errors } = await loaded([P("a", "Alfa")]);
    store.rename("a", "Otra");
    await tick();
    calls[1].resolve(json(503, { code: "reconnect_required" }));
    await tick();
    expect(errors).toEqual(["Tu sesión de Google Drive ha caducado."]);
    expect(store.getState().list[0].name).toBe("Alfa");
  });

  it("keeps later local changes when an earlier save fails", async () => {
    const { store, calls, errors } = await loaded([P("a", "Alfa", ["k1"])]);
    store.addKeys("a", ["k2"]);
    store.addKeys("a", ["k3"]);
    await tick();
    calls[1].resolve(json(500, {}));
    await tick();
    expect(calls).toHaveLength(2);
    expect(errors).toHaveLength(1);
    expect(store.getState().list[0].keys).toEqual(["k1", "k3"]);
  });

  it("a change made after the failure is sent normally", async () => {
    const { store, calls } = await loaded([P("a", "Alfa", ["k1"])]);
    store.addKeys("a", ["k2"]);
    await tick();
    calls[1].resolve(json(500, {}));
    await tick();
    store.addKeys("a", ["k3"]);
    await tick();
    expect(calls[2].body.keys).toEqual(["k1", "k3"]);
  });
});

describe("ordering", () => {
  it("sends two quick writes to the same id in order", async () => {
    const { store, calls } = await loaded([P("a", "Alfa", [])]);
    store.addKeys("a", ["k1"]);
    store.addKeys("a", ["k2"]);
    expect(store.getState().list[0].keys).toEqual(["k1", "k2"]);
    await tick();
    /* La segunda no sale hasta que la primera responde. */
    expect(calls).toHaveLength(2);
    expect(calls[1].body.keys).toEqual(["k1"]);
    calls[1].resolve(saved(calls[1], { id: "a" }));
    await tick();
    expect(calls).toHaveLength(3);
    expect(calls[2].body.keys).toEqual(["k1", "k2"]);
    calls[2].resolve(saved(calls[2], { id: "a" }));
    await tick();
    expect(store.getState().list[0].keys).toEqual(["k1", "k2"]);
  });

  it("does not hold back writes to other playlists", async () => {
    const { store, calls } = await loaded([P("a", "A"), P("b", "B")]);
    store.addKeys("a", ["k1"]);
    store.addKeys("b", ["k1"]);
    await tick();
    expect(calls.slice(1).map((c) => c.url)).toEqual(["/api/playlists/a", "/api/playlists/b"]);
  });
});

describe("remove and undo", () => {
  it("DELETEs, then a PUT with the same id brings it back", async () => {
    const original = P("a", "Alfa", ["k1", "k2"]);
    const { store, calls } = await loaded([original]);
    expect(store.remove("a")).toBe(true);
    expect(store.getState().list).toEqual([]);
    await tick();
    expect(calls[1]).toMatchObject({ method: "DELETE", url: "/api/playlists/a" });
    calls[1].resolve({ ok: true, status: 204, json: async () => ({}) });
    await tick();

    store.undoRemove(original);
    expect(store.getState().list.map((p) => p.id)).toEqual(["a"]);
    await tick();
    expect(calls[2]).toMatchObject({
      method: "PUT",
      url: "/api/playlists/a",
      body: { name: "Alfa", keys: ["k1", "k2"] },
    });
  });

  it("an undo issued while the DELETE is in flight waits for it", async () => {
    const original = P("a", "Alfa", ["k1"]);
    const { store, calls } = await loaded([original]);
    store.remove("a");
    store.undoRemove(original);
    await tick();
    expect(calls.map((c) => c.method)).toEqual(["GET", "DELETE"]);
    calls[1].resolve({ ok: true, status: 204, json: async () => ({}) });
    await tick();
    expect(calls.map((c) => c.method)).toEqual(["GET", "DELETE", "PUT"]);
  });

  it("a failed DELETE brings the playlist back", async () => {
    const { store, calls, errors } = await loaded([P("a", "Alfa", ["k1"])]);
    store.remove("a");
    await tick();
    calls[1].resolve(json(500, {}));
    await tick();
    expect(store.getState().list.map((p) => p.id)).toEqual(["a"]);
    expect(errors).toEqual(["No se pudo borrar «Alfa». Se deshizo el cambio."]);
  });
});

describe("pure helpers", () => {
  it("moveKey moves to the position of the target", () => {
    expect(moveKey(["a", "b", "c", "d"], 0, 2)).toEqual(["b", "c", "a", "d"]);
    expect(moveKey(["a", "b", "c", "d"], 3, 1)).toEqual(["a", "d", "b", "c"]);
    expect(moveKey(["a", "b"], 0, 0)).toBeNull();
    expect(moveKey(["a", "b"], 0, 2)).toBeNull();
  });

  it("maps visible positions to key indices when keys are missing", () => {
    /* "m1" y "m2" ya no estan en la biblioteca: no se ven, pero siguen. */
    const keys = ["a", "m1", "b", "m2", "c"];
    const visible = ["a", "b", "c"];
    const [from, to] = visibleToKeyIndex(keys, visible, 0, 2);
    expect([from, to]).toEqual([0, 4]);
    expect(moveKey(keys, from, to)).toEqual(["m1", "b", "m2", "c", "a"]);
    const [f2, t2] = visibleToKeyIndex(keys, visible, 2, 1);
    expect(moveKey(keys, f2, t2)).toEqual(["a", "m1", "c", "b", "m2"]);
  });
});

describe("campos aditivos, bloque y carpetas", () => {
  const meta = {
    id: "a", name: "Viaje", keys: ["k1"], updated_at: 1,
    description: "Para el tren", cover_key: "A/a.jpg", folder_id: "c1",
    is_folder: false, extra: { campo_nuevo: 7 },
  };

  it("el PUT lleva todos los campos y devuelve los desconocidos", () => {
    expect(payloadOf(meta)).toEqual({
      name: "Viaje", keys: ["k1"], description: "Para el tren",
      cover_key: "A/a.jpg", folder_id: "c1", campo_nuevo: 7,
    });
    expect(payloadOf({ name: "Vieja", keys: [] })).toEqual({ name: "Vieja", keys: [] });
  });

  it("duplicatesIn cuenta lo que ya estaba antes de escribir", () => {
    expect(duplicatesIn({ keys: ["a", "b"] }, ["b", "c", "b"])).toEqual(["b"]);
    expect(duplicatesIn(null, ["a"])).toEqual([]);
  });

  it("editar la descripcion o la portada no pierde los demas campos", async () => {
    const { store, calls } = await loaded([{ ...meta }]);
    expect(store.setDescription("a", "  Nueva  ")).toBe(true);
    expect(store.setCover("a", "A/b.jpg")).toBe(true);
    expect(store.getState().list[0]).toMatchObject({
      description: "Nueva", cover_key: "A/b.jpg", folder_id: "c1",
      extra: { campo_nuevo: 7 },
    });
    await tick();
    expect(calls[1].body).toMatchObject({ description: "Nueva", cover_key: "A/a.jpg" });
    calls[1].resolve(saved(calls[1], { id: "a" }));
    await tick();
    expect(calls[2].body).toMatchObject({ description: "Nueva", cover_key: "A/b.jpg" });
  });

  it("quitar y anadir en bloque hace un solo PUT", async () => {
    const { store, calls } = await loaded([P("a", "A", ["x", "y", "z"])]);
    expect(store.removeKeys("a", ["y", "nada"])).toBe(1);
    expect(store.replaceKeys("a", ["z", "w", "w"])).toBe(true);
    expect(store.getState().list[0].keys).toEqual(["z", "w"]);
    await tick();
    expect(calls).toHaveLength(2); // la segunda escritura espera a la primera
    calls[1].resolve(saved(calls[1], { id: "a" }));
    await tick();
    expect(calls).toHaveLength(3); // GET + dos PUT
    expect(calls[2].body.keys).toEqual(["z", "w"]);
  });

  it("deshacer una baja en bloque solo devuelve las quitadas, en su sitio", async () => {
    const { store } = await loaded([P("a", "A", ["x", "y", "z", "w"])]);
    expect(store.removeKeys("a", ["y", "z"])).toBe(2);
    /* Entre la baja y el deshacer se añade una y se reordena el resto. */
    store.addKeys("a", ["n"]);
    store.replaceKeys("a", ["w", "x", "n"]);
    expect(store.restoreKeys("a", [{ key: "y", at: 1 }, { key: "z", at: 2 }])).toBe(true);
    expect(store.getState().list[0].keys).toEqual(["w", "y", "z", "x", "n"]);
    /* Si una ya volvió por otro camino, no se duplica ni se escribe. */
    expect(store.restoreKeys("a", [{ key: "y", at: 1 }])).toBe(false);
    expect(store.getState().list[0].keys).toEqual(["w", "y", "z", "x", "n"]);
  });

  it("una carpeta guarda ids de lista en sus claves", async () => {
    const { store, calls } = await loaded([
      { id: "c1", name: "Viajes", keys: [], is_folder: true, updated_at: 1 },
      P("l1", "Tren"),
    ]);
    expect(store.addToFolder("c1", ["l1", "c1"])).toBe(0);
    expect(store.addToFolder("c1", ["l1"])).toBe(1);
    expect(store.getState().list.find((p) => p.id === "c1").keys).toEqual(["l1"]);
    await tick();
    expect(calls[1].body).toEqual({ name: "Viajes", keys: ["l1"], is_folder: true });
  });

  it("deshacer un borrado devuelve tambien los campos nuevos", async () => {
    const { store, calls } = await loaded([meta]);
    store.remove("a");
    store.undoRemove(meta);
    await tick();
    calls[1].resolve({ ok: true, status: 204, json: async () => ({}) });
    await tick();
    expect(calls[2].body).toMatchObject({
      description: meta.description, cover_key: meta.cover_key,
      folder_id: meta.folder_id, campo_nuevo: 7,
    });
  });
});

describe("subscribers", () => {
  it("notify on every change and stop after unsubscribing", async () => {
    const { store } = await loaded([P("a", "A")]);
    const fn = vi.fn();
    const off = store.subscribe(fn);
    store.addKeys("a", ["k"]);
    expect(fn).toHaveBeenCalledTimes(1);
    off();
    store.addKeys("a", ["j"]);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

/* M1: crear con el servidor caido no deja una lista fantasma. */
describe("una lista que no llega a crearse", () => {
  it("settled dice que no, y el aviso trae Reintentar", async () => {
    const { store, calls } = await loaded([]);
    const notices = [];
    store.onError((msg, action) => notices.push([msg, action]));
    const id = store.createFolder("Viajes");
    const ok = store.settled(id);
    await tick();
    calls[1].resolve(json(500, {}));
    expect(await ok).toBe(false);
    expect(store.getState().list).toEqual([]);
    const [msg, action] = notices[0];
    expect(msg).toBe("No se pudo crear la carpeta «Viajes».");
    expect(action.label).toBe("Reintentar");
    action.run();
    await tick();
    calls[2].resolve(saved(calls[2], { id }));
    expect(await store.settled(id)).toBe(true);
    expect(store.getState().list.map((p) => p.name)).toEqual(["Viajes"]);
  });

  it("un cambio que falla en una lista que ya existe no ofrece crearla", async () => {
    const { store, calls } = await loaded([P("a", "Alfa")]);
    const actions = [];
    store.onError((_, action) => actions.push(action));
    store.rename("a", "Beta");
    await tick();
    calls[1].resolve(json(500, {}));
    await tick();
    expect(actions).toEqual([undefined]);
    expect(await store.settled("a")).toBe(true);
  });
});

/* M5: la pertenencia la dice la lista, no las claves de la carpeta. */
describe("listas y carpetas", () => {
  const F = (id, name, keys = []) => ({ ...P(id, name, keys), is_folder: true });
  const two = () => loaded([F("f1", "Viajes", ["a"]), F("f2", "Trabajo"), { ...P("a", "Alfa"), folder_id: "f1" }]);
  const at = (store, id) => membersOf(store.getState().list, store.getState().list.find((p) => p.id === id)).map((p) => p.id);

  it("cambia de carpeta y sale de ella", async () => {
    const { store } = await two();
    store.moveToFolder("a", "f2");
    expect([at(store, "f1"), at(store, "f2")]).toEqual([[], ["a"]]);
    expect(store.getState().list.find((p) => p.id === "f1").keys).toEqual([]);
    store.moveToFolder("a");
    expect([at(store, "f1"), at(store, "f2")]).toEqual([[], []]);
    expect(store.getState().list.find((p) => p.id === "a").folder_id).toBe("");
  });

  it("borrar la carpeta dice que sus listas se quedan, y se deshace", async () => {
    const { store } = await two();
    const show = vi.fn();
    store.drop("f1", show);
    expect(store.getState().list.map((p) => p.id)).toEqual(["a", "f2"]);
    const [msg, undo] = show.mock.calls[0];
    expect(msg).toBe("Carpeta «Viajes» borrada. Su lista sigue en tu biblioteca");
    undo.run();
    expect(at(store, "f1")).toEqual(["a"]);
  });
});

/* M3: arrastrar una fila elegida mueve a todas las elegidas, juntas y en orden. */
describe("moveGroup", () => {
  const keys = ["a", "b", "c", "d", "e"];
  const move = (group, from, to, visible = keys) => moveGroup(keys, visible, new Set(group), from, to)?.join("");

  it("hacia abajo quedan detrás de donde cae; hacia arriba, delante", () => {
    expect(move(["a", "c"], 0, 3)).toBe("bdace");
    expect(move(["b", "e"], 4, 0)).toBe("beacd");
  });

  it("si cae sobre otra elegida, cuenta la vecina que no va en el grupo", () => {
    expect(move(["a", "b", "c"], 0, 2)).toBe("dabce");
    expect(move(["a", "b", "c", "d", "e"], 0, 4)).toBeUndefined();
  });

  it("con la lista filtrada no pierde las canciones que no se ven", () => {
    expect(move(["a", "c"], 0, 2, ["a", "c", "e"])).toBe("bdeac");
  });
});
