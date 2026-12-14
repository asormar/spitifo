import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "./deferred.js";
import { albumDeleteCopy, failedNotice, isDrive, songDeleteCopy } from "./deletion.js";
import { noticeWait } from "./Notice.jsx";

describe("albumDeleteCopy", () => {
  it("dice 'de este dispositivo' en la biblioteca local", () => {
    const copy = albumDeleteCopy({
      name: "Abbey Road", storage: "este dispositivo", count: 12, sizeMb: 94.5,
    });
    expect(copy.title).toBe("¿Quitar «Abbey Road» de tu biblioteca de este dispositivo?");
    expect(copy.body).toBe(
      "Las canciones y sus archivos salen de la biblioteca y de las listas donde estén. También se borran de tus guardadas."
    );
    expect(copy.facts).toEqual([
      { label: "Canciones", value: "12" },
      { label: "Espacio que se libera", value: "95 MB" },
    ]);
    expect(copy.confirm).toBe("Quitar 12 canciones");
  });

  it("dice 'de tu Drive' cuando la biblioteca esta en la nube", () => {
    const copy = albumDeleteCopy({
      name: "Rumours", storage: "Google Drive · 12 GB", count: 11, sizeMb: 88,
    });
    expect(copy.title).toBe("¿Quitar «Rumours» de tu biblioteca de tu Drive?");
    expect(copy.facts.at(-1)).toEqual({ label: "Espacio que se libera", value: "88 MB" });
  });

  it("omite la linea de espacio cuando las filas no traen tamano", () => {
    const copy = albumDeleteCopy({
      name: "Sin datos", storage: "este dispositivo", count: 3, sizeMb: null,
    });
    expect(copy.facts).toEqual([{ label: "Canciones", value: "3" }]);
  });

  it("un album de una sola cancion habla en singular", () => {
    const copy = albumDeleteCopy({ name: "Rumours", storage: "este dispositivo", count: 1, sizeMb: 3.9 });
    expect(copy.confirm).toBe("Quitar 1 canción");
    expect(copy.body).toBe("La canción y su archivo salen de la biblioteca y de las listas donde estén. También se borra de tus guardadas.");
  });

  it("reconoce Drive", () => {
    expect(isDrive("Google Drive · 5 GB")).toBe(true);
    expect(isDrive("este dispositivo")).toBe(false);
    expect(isDrive()).toBe(false);
  });

  it("el texto del fallo lleva el mismo nombre entre comillas", () => {
    expect(failedNotice("Abbey Road")).toBe("No se pudo borrar «Abbey Road»");
  });
});

describe("createDeferred (borrado diferido)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("el commit corre solo al terminar la ventana", () => {
    const run = vi.fn();
    const d = createDeferred(run);
    d.start(5000);
    expect(d.pending).toBe(true);
    vi.advanceTimersByTime(4999);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(d.pending).toBe(false);
  });

  it("deshacer cancela el commit para siempre", () => {
    const run = vi.fn();
    const d = createDeferred(run);
    d.start(5000);
    d.cancel();
    vi.advanceTimersByTime(10000);
    expect(run).not.toHaveBeenCalled();
    expect(d.pending).toBe(false);
  });

  it("flush adelanta el commit, una sola vez", () => {
    const run = vi.fn();
    const d = createDeferred(run);
    d.start(5000);
    vi.advanceTimersByTime(1000);
    d.flush();
    expect(run).toHaveBeenCalledTimes(1);
    expect(d.pending).toBe(false);
    vi.advanceTimersByTime(5000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("flush despues de deshacer o de vencer no repite nada", () => {
    const run = vi.fn();
    const undone = createDeferred(run);
    undone.start(5000);
    undone.cancel();
    undone.flush();
    expect(run).not.toHaveBeenCalled();

    const expired = createDeferred(run);
    expired.start(5000);
    vi.advanceTimersByTime(5000);
    expired.flush();
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("noticeWait", () => {
  it("da mas tiempo a deshacer un borrado que a otro aviso con boton", () => {
    expect(noticeWait(undefined)).toBe(1600);
    expect(noticeWait({ label: "Deshacer", run() {} })).toBe(5000);
    expect(noticeWait({ label: "Deshacer", run() {}, commit() {} })).toBe(8000);
  });
});

it("la pregunta de una canción dice su título y dónde se borra el archivo", () => {
  expect(songDeleteCopy({ title: "Volver", storage: "Google Drive" })).toEqual({
    title: "¿Quitar «Volver» de tu biblioteca?",
    body: "Se borra su archivo de tu Drive y sale de tus listas.",
    confirm: "Quitar y borrar",
  });
  expect(songDeleteCopy({ title: "Volver", storage: "C:/Musica" }).body).toContain("de este dispositivo");
});
