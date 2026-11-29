import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JOB_DISMISS_MS } from "./constants.js";
import { jobsStore } from "./jobsStore.js";
import { ProgressStack } from "./progress.jsx";

describe("ProgressStack con una descarga fallida", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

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
});
