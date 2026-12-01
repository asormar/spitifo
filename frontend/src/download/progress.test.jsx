import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JOB_DISMISS_MS } from "./constants.js";
import { dismissJob, jobsStore } from "./jobsStore.js";
import { ProgressStack } from "./progress.jsx";

const clearJobs = () => {
  for (const key of Object.keys(jobsStore.getJobs())) {
    jobsStore.setJobFor(key, { status: "error" });
    dismissJob(key);
  }
};

describe("ProgressStack con una descarga fallida", () => {
  beforeEach(() => {
    clearJobs();
    vi.useFakeTimers();
  });
  afterEach(() => {
    clearJobs();
    vi.useRealTimers();
  });

  it("saca la tarjeta del DOM a los 5 s y conserva el estado de la fila", () => {
    jobsStore.setJobFor("a", { status: "error", title: "Fallida" });
    jobsStore.setJobFor("b", { status: "downloading", title: "Viva", progress: 10 });
    const before = renderToStaticMarkup(<ProgressStack />);
    expect(before).toContain("Fallida");
    expect(before).toContain("is-multi");
    vi.advanceTimersByTime(JOB_DISMISS_MS);
    const after = renderToStaticMarkup(<ProgressStack />);
    expect(after).not.toContain("Fallida");
    expect(after).not.toContain("is-failed");
    expect(after).not.toContain("is-multi");
    expect(after).toContain("Viva");
    expect(jobsStore.getJobs().a.status).toBe("error");
  });

  it("oculta las pistas de un grupo y muestra un solo aviso al cerrar el grupo (R33)", () => {
    jobsStore.setJobFor("t1", { status: "done", title: "Malamente", grouped: true });
    jobsStore.setJobFor("t2", { status: "error", title: "De aquí no sales", error_code: "transient", grouped: true });
    expect(renderToStaticMarkup(<ProgressStack />)).not.toContain('class="prog ');

    jobsStore.setJobFor("album:1", {
      status: "done",
      progress: 100,
      title: "EL MAL QUERER",
      summary: "EL MAL QUERER: 4 canciones descargadas",
    });
    const html = renderToStaticMarkup(<ProgressStack />);
    expect(html.match(/class="prog /g)).toHaveLength(1);
    expect(html).toContain("is-done");
    expect(html).toContain("EL MAL QUERER: 4 canciones descargadas");
    expect(html).not.toContain("Listo, está en tu biblioteca");
  });
});
