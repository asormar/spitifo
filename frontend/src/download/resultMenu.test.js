import { describe, expect, it, vi } from "vitest";
import { h } from "preact";
import { renderToStaticMarkup } from "react-dom/server";

const auto = vi.hoisted(() => ({ on: false }));
vi.mock("../settings/autoDownload.js", () => ({ autoDownload: { get: () => auto.on } }));

import { resultMenuGroups } from "./resultMenu.js";
import { MenuBody } from "./ResultMenu.jsx";

const labels = (groups) => groups.map((g) => g.label);

describe("resultMenuGroups", () => {
  const full = {
    source: "itunes",
    source_id: "1",
    title: "Creep",
    artist: "Radiohead",
    album: "Pablo Honey",
    extra: { webpage_url: "https://youtu.be/abcdefghijk", collection_id: 123 },
  };

  it("la accion de archivo se llama «Ver datos del archivo»", () => {
    const groups = resultMenuGroups(full);
    expect(groups.find((g) => g.label === "Archivo").items).toEqual([
      { kind: "ficha", icon: "File", text: "Ver datos del archivo" },
    ]);
  });

  it("pinta los grupos en orden con la descarga y compartir, sin repetir el formato en cada fila", () => {
    const groups = resultMenuGroups(full);
    expect(labels(groups)).toEqual(["Escuchar", "Tu biblioteca", "Ir a", "Archivo"]);
    expect(groups[1].items).toEqual([
      { kind: "download", icon: "DownloadSimple", text: "Descargar" },
      { kind: "share", icon: "Share", text: "Compartir" },
    ]);
    expect(groups[2].items.map((i) => i.text)).toEqual([
      "Ir al álbum «Pablo Honey»",
      "Ir a Radiohead",
    ]);
  });

  it("mientras baja ofrece «Cancelar descarga» con el avance, y no «Descargar»", () => {
    const own = (dl) => resultMenuGroups(full, { dl })[1].items;
    expect(own({ id: "down", pct: 40 })[0]).toMatchObject({
      kind: "cancel", text: "Cancelar descarga", sub: "Descargando, 40 %", disabled: false,
    });
    expect(own({ id: "down", pct: null })[0].sub).toBe("Descargando…");
    expect(own({ id: "down", pct: 40 }).map((i) => i.kind)).not.toContain("download");
    expect(own({ id: "idle", pct: 0 })[0].kind).toBe("download");
  });

  it("un resultado que se puede guardar ofrece «Añadir a una lista…» y «Guardar en tu biblioteca»", () => {
    const groups = resultMenuGroups(full, { canSave: true });
    expect(groups[1].items.map((i) => [i.kind, i.text])).toEqual([
      ["list", "Añadir a una lista…"],
      ["save", "Guardar en tu biblioteca"],
      ["download", "Descargar"],
      ["share", "Compartir"],
    ]);
    expect(labels(groups)).not.toContain("Quitar");
  });

  it("guardado: «Guardar» se cambia por «Quitar de tu biblioteca», en rojo y en su grupo", () => {
    const groups = resultMenuGroups(full, { canSave: true, saved: true });
    expect(groups[1].items.map((i) => i.kind)).toEqual(["list", "download", "share"]);
    expect(labels(groups).at(-1)).toBe("Quitar");
    expect(groups.at(-1).items).toEqual([
      { kind: "remove", icon: "Trash", text: "Quitar de tu biblioteca", danger: true },
    ]);
  });

  it("sin poder guardarlo (avance de 30 s) no hay lista, guardar ni quitar", () => {
    const groups = resultMenuGroups(full, { canSave: false, saved: true });
    const kinds = groups.flatMap((g) => g.items.map((i) => i.kind));
    expect(kinds).not.toContain("list");
    expect(kinds).not.toContain("save");
    expect(kinds).not.toContain("remove");
  });

  it("la fila de descarga explica el formato en el subtítulo, sin píldora, y cambia si cambia el ajuste", () => {
    const downloadItem = (fmt) => resultMenuGroups(full, { fmt }).find((g) => g.label === "Tu biblioteca").items[0];
    expect(downloadItem("m4a")).toEqual({
      kind: "download",
      icon: "DownloadSimple",
      text: "Descargar",
      sub: "Baja el archivo M4A para escucharlo sin conexión",
    });
    expect(downloadItem("mp3")).toMatchObject({ sub: "Baja el archivo MP3 para escucharlo sin conexión" });
    expect(downloadItem("original")).toMatchObject({ sub: "Baja el archivo ORIGINAL para escucharlo sin conexión" });
    expect(downloadItem("m4a")).not.toHaveProperty("pill");

    const html = renderToStaticMarkup(
      h(MenuBody, { groups: resultMenuGroups(full, { fmt: "m4a", canSave: true }), title: "Creep", onPick: () => {} })
    );
    expect(html).toContain("<small>Baja el archivo M4A para escucharlo sin conexión</small>");
    expect(html).not.toContain("rm__pill");
    expect(html).toContain("<small>Sale en tu biblioteca y se escucha con conexión</small>");
  });

  it("«Guardar» dice que se descarga sola solo con la descarga automática encendida", () => {
    const saveItem = () =>
      resultMenuGroups(full, { canSave: true }).flatMap((g) => g.items).find((i) => i.kind === "save");
    auto.on = false;
    expect(saveItem().sub).toBe("Sale en tu biblioteca y se escucha con conexión");
    auto.on = true;
    expect(saveItem().sub).toBe("Sale en tu biblioteca y se descarga sola");
    auto.on = false;
  });

  it("no ofrece descargar un resultado que solo tiene 30 s, pero sí compartirlo", () => {
    const preview = { source: "itunes", source_id: "2", preview_url: "https://x/preview.m4a", extra: {} };
    const groups = resultMenuGroups(preview);
    expect(labels(groups)).toEqual(["Escuchar", "Tu biblioteca", "Archivo"]);
    expect(groups[1].items.map((i) => i.kind)).toEqual(["share"]);
  });

  it("sí ofrece descargar un resultado pendiente de resolver", () => {
    const pending = { source: "itunes", source_id: "3", extra: { needs_resolve: true } };
    expect(labels(resultMenuGroups(pending))).toContain("Tu biblioteca");
  });

  it("la descarga ya hecha sale deshabilitada", () => {
    const groups = resultMenuGroups(full, { downloaded: true });
    expect(groups[1].items[0]).toEqual({ kind: "downloaded", icon: "Check", text: "Descargada", disabled: true });
    expect(groups[1].items.map((i) => i.kind)).toEqual(["downloaded", "share"]);
  });

  it("no ofrece «Ir al álbum» cuando no hay ficha que abrir", () => {
    const noSheet = { ...full, extra: { webpage_url: "https://youtu.be/abcdefghijk" } };
    const groups = resultMenuGroups(noSheet);
    expect(groups[2].items.map((i) => i.text)).toEqual(["Ir a Radiohead"]);
  });

  it("omite «Ir a» sin album ni artista", () => {
    const bare = { source: "itunes", source_id: "4", extra: { webpage_url: "https://youtu.be/abcdefghijk" } };
    expect(labels(resultMenuGroups(bare))).toEqual(["Escuchar", "Tu biblioteca", "Archivo"]);
  });
});
