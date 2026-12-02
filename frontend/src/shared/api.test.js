import { afterEach, describe, expect, it, vi } from "vitest";
import { errMsg, fetchErr, retrySwitch } from "./api.js";

/* ---------------------------------------------------------------------------
   fetchErr: "sin conexion" y "spitifo no responde" son frases distintas,
   elegidas con la misma senal que useOnline() (navigator.onLine).
   ------------------------------------------------------------------------- */

describe("fetchErr", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("con red, el fallo de fetch es spitifo sin responder", () => {
    vi.stubGlobal("navigator", { onLine: true });
    const e = new TypeError("Failed to fetch");
    expect(fetchErr(e, "fallback")).toBe("spitifo no responde. Vuelve a intentarlo.");
  });

  it("sin red, el mismo fallo de fetch es la frase de sin conexion", () => {
    vi.stubGlobal("navigator", { onLine: false });
    const e = new TypeError("Failed to fetch");
    expect(fetchErr(e, "fallback")).toBe("Sin conexión. Puedes escuchar lo descargado.");
  });

  it("un error que no es de red cae en el fallback", () => {
    vi.stubGlobal("navigator", { onLine: true });
    expect(fetchErr(new Error("algo distinto"), "fallback")).toBe("fallback");
  });
});

describe("errMsg", () => {
  it("usa el detail cuando es un string", () => {
    expect(errMsg({ detail: "no se pudo" }, "fallback")).toBe("no se pudo");
  });

  it("aplana un detail de FastAPI (array de errores de validacion)", () => {
    expect(errMsg({ detail: [{ msg: "a" }, { msg: "b" }] }, "fallback")).toBe("a; b");
  });

  it("sin detail util, el fallback", () => {
    expect(errMsg({}, "fallback")).toBe("fallback");
    expect(errMsg(null, "fallback")).toBe("fallback");
  });
});

/* retrySwitch: un 503 `account_changed` se repite UNA vez tras una espera corta. */
describe("retrySwitch", () => {
  const res = (status, data) => ({ ok: status < 400, status, json: async () => data });
  const run = async (f, ...a) => {
    vi.useFakeTimers();
    try {
      const p = retrySwitch(f)(...a);
      await vi.advanceTimersByTimeAsync(5_000);
      return await p;
    } finally {
      vi.useRealTimers();
    }
  };

  it("un 503 account_changed se repite una vez con los mismos argumentos", async () => {
    const f = vi.fn().mockResolvedValueOnce(res(503, { code: "account_changed" })).mockResolvedValue(res(200, { x: 1 }));
    const r = await run(f, "/api/x", { method: "PUT" });
    expect(f).toHaveBeenCalledTimes(2);
    expect(f.mock.calls[1]).toEqual(["/api/x", { method: "PUT" }]);
    expect(await r.json()).toEqual({ x: 1 });
  });

  it("no repite mas de una vez", async () => {
    const f = vi.fn(async () => res(503, { code: "account_changed" }));
    const r = await run(f, "/api/x");
    expect(f).toHaveBeenCalledTimes(2);
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ code: "account_changed" });
  });

  it("otro 503 pasa tal cual, con su cuerpo legible, sin repetir", async () => {
    const f = vi.fn(async () => res(503, { code: "reconnect_required" }));
    const r = await run(f, "/api/x");
    expect(f).toHaveBeenCalledTimes(1);
    expect(r.ok).toBe(false);
    expect(await r.json()).toEqual({ code: "reconnect_required" });
  });

  it("una respuesta que no es 503 no se toca", async () => {
    const ok = res(200, {});
    const f = vi.fn(async () => ok);
    expect(await run(f, "/api/x")).toBe(ok);
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe("retrySwitch con un Response de verdad", () => {
  it("otro 503 vuelve tal cual: el mismo objeto, con su cuerpo y sus cabeceras", async () => {
    const res = new Response(JSON.stringify({ code: "reconnect_required" }), {
      status: 503, headers: { "x-prueba": "1" },
    });
    const got = await retrySwitch(async () => res)("/api/x");
    expect(got).toBe(res);
    expect(got.headers.get("x-prueba")).toBe("1");
    expect((await got.json()).code).toBe("reconnect_required");
  });
});
