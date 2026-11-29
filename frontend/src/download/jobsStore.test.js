import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJobsStore } from "./jobsStore.js";

describe("jobsStore", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("une los cambios de un job sin tocar los demas", () => {
    const s = createJobsStore(5000);
    s.setJobFor("a", { status: "pending", progress: 0, title: "A" });
    s.setJobFor("b", { status: "pending", progress: 0, title: "B" });
    s.setJobFor("a", { progress: 40 });
    expect(s.getJobs().a).toEqual({ status: "pending", progress: 40, title: "A", key: "a" });
    expect(s.getJobs().b.progress).toBe(0);
  });

  it("avisa a los suscriptores y deja de avisar al darse de baja", () => {
    const s = createJobsStore(5000);
    const fn = vi.fn();
    const off = s.subscribe(fn);
    s.setJobFor("a", { status: "pending" });
    expect(fn).toHaveBeenCalledTimes(1);
    off();
    s.setJobFor("a", { progress: 10 });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retira un job terminal a los 5 s y no antes", () => {
    const s = createJobsStore(5000);
    s.setJobFor("a", { status: "done", title: "A" });
    vi.advanceTimersByTime(4999);
    expect(s.getJobs().a).toBeDefined();
    vi.advanceTimersByTime(1);
    expect(s.getJobs().a).toBeUndefined();
  });

  it("cada job tiene su temporizador: el de uno no retira el del otro", () => {
    const s = createJobsStore(5000);
    s.setJobFor("a", { status: "done" });
    vi.advanceTimersByTime(3000);
    s.setJobFor("b", { status: "downloading", progress: 50 });
    vi.advanceTimersByTime(2000);
    expect(s.getJobs().a).toBeUndefined();
    expect(s.getJobs().b).toBeDefined();
  });

  it("un error NO se retira solo: la fila se queda fallida hasta un reintento o un descarte", () => {
    const s = createJobsStore(5000);
    s.setJobFor("a", { status: "error", error_code: "transient" });
    vi.advanceTimersByTime(60000);
    expect(s.getJobs().a).toBeDefined();
    expect(s.getJobs().a.status).toBe("error");
  });

  it("a los 5 s la tarjeta de un error se da por retirada sin borrar el job", () => {
    const s = createJobsStore(5000);
    const fn = vi.fn();
    s.setJobFor("a", { status: "error", error_code: "transient" });
    s.subscribe(fn);
    vi.advanceTimersByTime(4999);
    expect(s.getJobs().a.cardGone).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(s.getJobs().a).toMatchObject({ status: "error", error_code: "transient", cardGone: true });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("volver a publicar el mismo error no saca otra vez la tarjeta", () => {
    const s = createJobsStore(5000);
    s.setJobFor("a", { status: "error" });
    vi.advanceTimersByTime(5000);
    const fn = vi.fn();
    s.subscribe(fn);
    s.setJobFor("a", { status: "error", error: "x" });
    vi.advanceTimersByTime(5000);
    expect(s.getJobs().a.cardGone).toBe(true);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("un reintento vuelve a tener tarjeta y su nuevo fallo cuenta sus propios 5 s", () => {
    const s = createJobsStore(5000);
    s.setJobFor("a", { status: "error" });
    vi.advanceTimersByTime(5000);
    s.setJobFor("a", { status: "downloading" });
    expect(s.getJobs().a.cardGone).toBeUndefined();
    s.setJobFor("a", { status: "error" });
    vi.advanceTimersByTime(4999);
    expect(s.getJobs().a.cardGone).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(s.getJobs().a.cardGone).toBe(true);
  });

  it("un terminado que pasa a error (o al reves) estrena temporizador", () => {
    const s = createJobsStore(5000);
    s.setJobFor("a", { status: "done" });
    s.setJobFor("b", { status: "error" });
    vi.advanceTimersByTime(3000);
    s.setJobFor("a", { status: "error" });
    s.setJobFor("b", { status: "done" });
    vi.advanceTimersByTime(4999);
    expect(s.getJobs().a.cardGone).toBeUndefined();
    expect(s.getJobs().b).toBeDefined();
    vi.advanceTimersByTime(1);
    expect(s.getJobs().a.cardGone).toBe(true);
    expect(s.getJobs().b).toBeUndefined();
  });

  it("un reintento con exito reemplaza el job fallido (misma clave)", () => {
    const s = createJobsStore(5000);
    s.setJobFor("a", { status: "error" });
    s.setJobFor("a", { status: "downloading", progress: 0 });
    expect(s.getJobs().a.status).toBe("downloading");
  });

  it("dismiss descarta explicitamente una fila fallida, y solo esa", () => {
    const s = createJobsStore(5000);
    s.setJobFor("a", { status: "error" });
    s.setJobFor("b", { status: "error" });
    s.dismiss("a");
    expect(s.getJobs().a).toBeUndefined();
    expect(s.getJobs().b).toBeDefined();
  });

  it("dismiss no hace nada sobre un job que no fallo", () => {
    const s = createJobsStore(5000);
    s.setJobFor("a", { status: "downloading", progress: 10 });
    s.dismiss("a");
    expect(s.getJobs().a).toBeDefined();
  });

  it("otra descarga sondeando no reinicia ni bloquea el temporizador del terminado", () => {
    const s = createJobsStore(5000);
    s.setJobFor("a", { status: "done" });
    for (let i = 0; i < 8; i++) {
      s.setJobFor("b", { status: "downloading", progress: i * 10 });
      vi.advanceTimersByTime(700);
    }
    expect(s.getJobs().a).toBeUndefined();
    expect(s.getJobs().b.status).toBe("downloading");
  });

  it("un job terminal que vuelve a actualizarse no reinicia su temporizador", () => {
    const s = createJobsStore(5000);
    s.setJobFor("a", { status: "done" });
    vi.advanceTimersByTime(3000);
    s.setJobFor("a", { progress: 100 });
    vi.advanceTimersByTime(2000);
    expect(s.getJobs().a).toBeUndefined();
  });

  it("volver a bajar la misma cancion antes de los 5 s no le quita la descarga viva", () => {
    const s = createJobsStore(5000);
    s.setJobFor("a", { status: "done" });
    vi.advanceTimersByTime(2000);
    s.setJobFor("a", { status: "pending", progress: 0 });
    vi.advanceTimersByTime(10000);
    expect(s.getJobs().a.status).toBe("pending");
  });

  it("el nuevo final de esa cancion cuenta sus propios 5 s", () => {
    const s = createJobsStore(5000);
    s.setJobFor("a", { status: "done" });
    vi.advanceTimersByTime(2000);
    s.setJobFor("a", { status: "pending" });
    vi.advanceTimersByTime(1000);
    s.setJobFor("a", { status: "done" });
    vi.advanceTimersByTime(4999);
    expect(s.getJobs().a).toBeDefined();
    vi.advanceTimersByTime(1);
    expect(s.getJobs().a).toBeUndefined();
  });

  it("timeout y gone tambien son terminales", () => {
    const s = createJobsStore(5000);
    s.setJobFor("a", { status: "timeout" });
    s.setJobFor("b", { status: "gone" });
    vi.advanceTimersByTime(5000);
    expect(s.getJobs()).toEqual({});
  });

  it("un job sin tocar conserva su identidad (lo que lee useJob)", () => {
    const s = createJobsStore(5000);
    s.setJobFor("a", { status: "pending", progress: 0 });
    s.setJobFor("b", { status: "pending", progress: 0 });
    const before = s.getJobs().b;
    s.setJobFor("a", { progress: 50 });
    expect(s.getJobs().b).toBe(before);
    expect(s.getJobs().a).not.toBe(s.getJobs().b);
  });
});
