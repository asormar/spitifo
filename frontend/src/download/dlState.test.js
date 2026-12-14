import { describe, expect, it } from "vitest";
import { dlState, dlText, dlWaiting } from "./dlState.js";

describe("estado de una fila", () => {
  it("espera Wi-Fi / roaming con texto propio", () => {
    expect(dlState({ job: { status: "queued", phase: "waiting_wifi" } }).id).toBe("waitwifi");
    expect(dlText(dlState({ job: { status: "queued", phase: "waiting_wifi" } }))).toBe("Esperando Wi-Fi");
    expect(dlText(dlState({ job: { status: "queued", phase: "waiting_roaming" } }))).toBe("Esperando sin roaming");
    expect(dlWaiting(dlState({ job: { status: "queued", phase: "waiting_wifi" } }))).toBe(true);
  });

  it("la subida tiene su propio porcentaje", () => {
    const st = dlState({ job: { status: "processing", phase: "uploading", progress: 42 } });
    expect(st).toEqual({ id: "upload", pct: 42 });
    expect(dlText(st)).toBe("Subiendo, 42 %");
    expect(dlWaiting(st)).toBe(true);
  });

  it("sin bytes subidos todavia no finge un 0 %", () => {
    expect(dlText(dlState({ job: { status: "processing", phase: "uploading", progress: 0 } })))
      .toBe("Subiendo…");
  });

  it("sin tamaño conocido dice «Descargando…» sin cifra", () => {
    const s = dlState({ job: { status: "downloading", phase: "downloading", progress: null } });
    expect(s).toEqual({ id: "down", pct: null });
    expect(dlText(s)).toBe("Descargando…");
  });

  it("guardar sigue siendo 100 %", () => {
    expect(dlState({ job: { status: "processing", phase: "saving" } }))
      .toEqual({ id: "save", pct: 100 });
  });

  it("cancelled es un estado final aunque se consulte como ocupado (X31)", () => {
    const st = dlState({ busy: true, job: { status: "cancelled", progress: 10 } });
    expect(dlWaiting(st)).toBe(false);
    expect(["down", "direct", "queued", "prep", "proc", "upload", "save", "waitwifi", "waitroam", "waitnet"]).not.toContain(st.id);
  });
});
