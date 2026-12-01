import { renderToString } from "preact-render-to-string";
import { describe, expect, it, vi } from "vitest";
import BestResult from "./BestResult.jsx";
import { pickBest } from "./bestPick.js";
import { verdictStore } from "./verdict.js";

vi.mock("./resultPlayback.js", () => ({
  useResultPlayback: () => ({ play() {}, isCurrent: false, playing: false }),
}));

/* El almacen de veredictos es uno por sesion: cada caso usa su `source_id`. */
const song = (id, rest = { downloadable: true }) => ({
  source: "itunes", source_id: id, title: "Malamente", artist: "ROSALÍA", ...rest,
});

const card = (t, query = "malamente") =>
  renderToString(<BestResult best={pickBest({ query, results: [t] })} results={[t]} query={query} />);

describe("«Coincide» en el mejor resultado", () => {
  it("sin comprobar el audio no hay pastilla", () => {
    const html = card(song("nuevo"));
    expect(html).toContain("Malamente");
    expect(html).not.toContain("Coincide");
  });

  it("con una comprobación que coincide, la pastilla sale", () => {
    const t = song("ok");
    verdictStore.setFromDownload(t, "malamente", { match: "match" });
    expect(card(t)).toContain("Coincide");
  });

  it("también cuando la tarjeta salió por el principio del título", () => {
    const t = song("prefijo");
    verdictStore.setFromDownload(t, "mala", { match: "match" });
    expect(card(t, "mala")).toContain("Coincide");
  });

  it.each(["partial", "mismatch", "unknown"])("con veredicto %s no hay pastilla", (match) => {
    const t = song(match);
    verdictStore.setFromDownload(t, "malamente", { match });
    expect(card(t)).not.toContain('class="vb ');
  });

  it("el veredicto de otra consulta no vale", () => {
    const t = song("otra");
    verdictStore.setFromDownload(t, "mala", { match: "match" });
    expect(card(t)).not.toContain("Coincide");
  });

  it("un avance de 30 s no coincide aunque haya registro", () => {
    const t = song("avance", { preview_url: "p" });
    verdictStore.setFromDownload(t, "malamente", { match: "match" });
    expect(card(t)).not.toContain("Coincide");
  });
});
