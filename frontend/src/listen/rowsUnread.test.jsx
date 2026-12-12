import renderToString from "preact-render-to-string";
import { describe, expect, it, vi } from "vitest";
import { SongRow } from "./rows.jsx";
import { normalizeEntry, normalizeLibrary } from "./library.js";

vi.mock("./ListenProvider.jsx", () => ({ useListen: () => ({ ctx: {}, model: {} }) }));

/* Lo que manda el servidor en el primer escaneo de una carpeta nueva (T85):
   sin etiquetas ni duracion, marcada `unread`. */
const fresh = {
  key: "Rosalía/Rosalía - Malamente.mp3",
  filename: "Rosalía - Malamente.mp3",
  folder: "Rosalía",
  kind: "audio",
  title: null,
  artist: null,
  album: null,
  duration_s: null,
  unread: true,
};
const read = { ...fresh, title: "Malamente", artist: "Rosalía", album: "El mal querer", duration_s: 150, unread: undefined };

const html = (file, props) => {
  const [entry] = normalizeLibrary([file]);
  return renderToString(<SongRow entry={entry} list={[entry]} onPlay={() => {}} onMenu={() => {}} {...props} />);
};

describe("fila de un primer escaneo", () => {
  it("el titulo y el artista salen del nombre y de la carpeta", () => {
    const entry = normalizeEntry(fresh);
    expect(entry.title).toBe("Malamente");
    expect(entry.artist).toBe("Rosalía");
    expect(entry.unread).toBe(true);
  });

  it("en el telefono: duracion «–:––», «<artista> · leyendo…» y portada gris", () => {
    const out = html(fresh);
    expect(out).toContain("Rosalía · leyendo…");
    expect(out).toContain("–:––");
    expect(out).toContain("is-wait");
  });

  it("con enlaces a artista y album sigue diciendo «leyendo…»", () => {
    const out = html(fresh, { onEntity: () => {} });
    expect(out).toContain("Rosalía");
    expect(out).toContain(" · leyendo…");
  });

  it("en la tabla de PC: «leyendo…» en album y «–:––» en la duracion", () => {
    const out = html(fresh, { table: "lib" });
    expect(out).toContain(">leyendo…<");
    expect(out).toContain("–:––");
  });

  it("se puede reproducir ya: el boton de la fila no esta bloqueado", () => {
    const out = html(fresh);
    expect(out).toContain("Reproducir Malamente, Rosalía");
    expect(out).not.toContain("is-locked");
    expect(out).not.toContain('aria-disabled="true"');
  });

  it("una vez leida se ve como siempre", () => {
    const out = html(read);
    expect(out).toContain("2:30");
    expect(out).toContain("Rosalía · El mal querer");
    expect(out).not.toContain("leyendo…");
    expect(out).not.toContain("–:––");
    expect(out).not.toContain("is-wait");
  });
});

/* T92.3: lo descargado se dice con icono y palabras («En este dispositivo»),
   primero en la línea de metadatos; sin metadatos (pista de álbum) esa línea
   es solo la etiqueta. Sin descarga, nada. */
describe("«En este dispositivo» en las filas", () => {
  const row = (entry, props) =>
    renderToString(<SongRow entry={entry} list={[entry]} onPlay={() => {}} onMenu={() => {}} {...props} />);

  it("la fila descargada lo lleva como primer texto de los metadatos", () => {
    const [entry] = normalizeLibrary([read]);
    const out = row(entry);
    expect(out).toContain('class="here"');
    const meta = out.slice(out.indexOf('class="srow__m"'));
    expect(meta.indexOf("En este dispositivo")).toBeLessThan(meta.indexOf("Rosalía"));
    expect(out).not.toContain("srow__dl");
  });

  it("la pista de álbum (sin metadatos) lo enseña igual, como su línea", () => {
    const [entry] = normalizeLibrary([read]);
    const out = row(entry, { sub: "", num: 1 });
    expect(out).toContain('class="here"');
    expect(out).toContain("En este dispositivo");
    expect(out).not.toContain("El mal querer");
  });

  it("en la tabla de PC queda en la celda del título, tras el título", () => {
    const [entry] = normalizeLibrary([read]);
    const out = row(entry, { table: "alb", num: 1, sub: "" });
    expect(out).toContain('class="here"');
    expect(out.indexOf("Malamente")).toBeLessThan(out.indexOf("En este dispositivo"));
    expect(out).not.toContain("El mal querer");
  });

  it("sin descargar no sale nada extra", () => {
    const [entry] = normalizeLibrary([read]);
    const out = row({ ...entry, downloaded: false });
    expect(out).not.toContain('class="here"');
    expect(out).not.toContain("En este dispositivo");
  });
});
