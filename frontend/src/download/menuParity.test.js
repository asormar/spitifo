import { describe, expect, it } from "vitest";
import { resultMenuGroups } from "./resultMenu.js";
import { npMenuGroups } from "./npResultGroups.js";
import { songMenuGroups } from "../listen/songMenu.js";

/* ---------------------------------------------------------------------------
   UN SOLO MENU DE CANCION EN TODAS PARTES (T80)

   Buscar, la ficha del album, Populares, «Ahora suena» y la biblioteca (dentro
   o fuera de una lista) dan los mismos grupos en el mismo orden, con la misma
   clave y el mismo texto para cada accion. Lo unico que cambia es el ESTADO de
   la cancion (guardada, descargada, con album...), nunca el sitio donde se abre.
   ------------------------------------------------------------------------- */

const ORDER = ["Escuchar", "Tu biblioteca", "Ir a", "Archivo", "Quitar", "Reproductor"];

/* Un resultado de Buscar completo y la misma cancion ya guardada en la biblioteca. */
const result = {
  source: "itunes", source_id: "1", title: "Creep", artist: "Radiohead", album: "Pablo Honey",
  extra: { webpage_url: "https://youtu.be/abcdefghijk", collection_id: 123 },
};
const entry = {
  key: "yt:abcdefghijk", sid: "yt:abcdefghijk", title: "Creep", artist: "Radiohead", album: "Pablo Honey",
  downloaded: false, song: { id: "yt:abcdefghijk" },
};

const contexts = {
  "resultado de Buscar sin guardar": resultMenuGroups(result, { canSave: true }),
  "resultado de Buscar guardado": resultMenuGroups(result, { canSave: true, saved: true }),
  "stream de Ahora suena": npMenuGroups(result, { canSave: true }),
  "cancion de la biblioteca": songMenuGroups(entry),
  "cancion dentro de una lista": songMenuGroups(entry, { inList: true }),
  "cancion de la biblioteca desde Ahora suena": songMenuGroups(entry, { closePlayer: true }),
};
const kinds = (groups) => groups.flatMap((g) => g.items.map((i) => i.kind));
const item = (groups, kind) => groups.flatMap((g) => g.items).find((i) => i.kind === kind);

describe("el mismo menu de cancion en todos los contextos", () => {
  for (const [name, groups] of Object.entries(contexts)) {
    it(`${name}: grupos en el orden de siempre y ninguno vacio`, () => {
      const labels = groups.map((g) => g.label);
      expect(labels.every((l) => ORDER.includes(l))).toBe(true);
      expect(labels).toEqual([...labels].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b)));
      expect(groups.every((g) => g.items.length > 0)).toBe(true);
      expect(labels[0]).toBe("Escuchar");
    });

    it(`${name}: ofrece «Añadir a una lista…» y compartir`, () => {
      expect(item(groups, "list")).toMatchObject({ icon: "ListPlus", text: "Añadir a una lista…" });
      expect(item(groups, "share")).toMatchObject({ text: "Compartir" });
      expect(groups.find((g) => g.items.some((i) => i.kind === "list")).label).toBe("Tu biblioteca");
    });

    it(`${name}: «Quitar de tu biblioteca» solo en «Quitar» y en rojo, o «Guardar» si no esta guardada`, () => {
      const remove = item(groups, "remove");
      if (remove) {
        expect(remove).toMatchObject({ text: "Quitar de tu biblioteca", danger: true });
        expect(groups.find((g) => g.items.includes(remove)).label).toBe("Quitar");
        expect(item(groups, "save")).toBeUndefined();
      } else {
        expect(item(groups, "save")).toMatchObject({ text: "Guardar en tu biblioteca" });
      }
    });
  }

  it("los textos de las acciones comunes son literalmente los mismos objetos en todos", () => {
    const all = Object.values(contexts);
    for (const kind of ["next", "end", "list", "share"]) {
      const first = item(all[0], kind);
      all.forEach((groups) => expect(item(groups, kind)).toBe(first));
    }
    const removes = all.map((g) => item(g, "remove")).filter(Boolean);
    removes.forEach((r) => expect(r).toBe(removes[0]));
  });

  it("«Quitar de esta lista» solo dentro de una lista, justo antes de quitar de la biblioteca", () => {
    for (const [name, groups] of Object.entries(contexts)) {
      if (name !== "cancion dentro de una lista") expect(kinds(groups), name).not.toContain("unlist");
    }
    const inList = contexts["cancion dentro de una lista"];
    expect(inList.find((g) => g.label === "Quitar").items.map((i) => [i.kind, i.text])).toEqual([
      ["unlist", "Quitar de esta lista"],
      ["remove", "Quitar de tu biblioteca"],
    ]);
    expect(item(inList, "unlist").danger).toBeUndefined();
  });

  it("«Cerrar reproductor» va siempre el ultimo y solo desde Ahora suena", () => {
    expect(contexts["stream de Ahora suena"].at(-1).label).toBe("Reproductor");
    expect(contexts["cancion de la biblioteca desde Ahora suena"].at(-1).label).toBe("Reproductor");
    expect(kinds(contexts["resultado de Buscar sin guardar"])).not.toContain("closePlayer");
    expect(kinds(contexts["cancion dentro de una lista"])).not.toContain("closePlayer");
  });
});
