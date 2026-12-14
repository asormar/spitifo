import { render } from "preact";
import { act } from "preact/test-utils";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dismissJob, jobsStore } from "./jobsStore.js";
import { dlState } from "./dlState.js";
import { ProgressStack } from "./progress.jsx";
import { HAPTIC } from "../shared/haptics.js";
import useDownloads from "./useDownloads.js";

const downloadTrackMock = vi.hoisted(() => vi.fn());
vi.mock("./downloadTrack.js", () => ({ downloadTrack: downloadTrackMock }));

const hapticMock = vi.hoisted(() => vi.fn());
vi.mock("../shared/haptics.js", async (original) => ({ ...(await original()), haptic: hapticMock }));

class Node {
  constructor(nodeType, localName = "", data = "") {
    Object.assign(this, { nodeType, localName, data, childNodes: [], parentNode: null, attrs: {}, style: { setProperty() {} } });
  }
  get firstChild() { return this.childNodes[0] || null; }
  get nextSibling() {
    const list = this.parentNode?.childNodes;
    return list?.[list.indexOf(this) + 1] || null;
  }
  insertBefore(node, ref) {
    node.parentNode?.removeChild(node);
    const at = ref ? this.childNodes.indexOf(ref) : this.childNodes.length;
    this.childNodes.splice(at, 0, node);
    node.parentNode = this;
    return node;
  }
  appendChild(node) { return this.insertBefore(node, null); }
  removeChild(node) {
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
    return node;
  }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  removeAttribute(name) { delete this.attrs[name]; }
  addEventListener() {}
  removeEventListener() {}
}

const clearJobs = () => {
  for (const key of Object.keys(jobsStore.getJobs())) {
    jobsStore.setJobFor(key, { status: "error" });
    dismissJob(key);
  }
};

let hook;
let root;

function Harness() {
  hook = useDownloads({ query: "q", mode: "matched", fmt: "m4a", media: "audio", runs: 0, onLibraryChanged: () => {} });
  return null;
}

beforeEach(() => {
  clearJobs();
  downloadTrackMock.mockReset();
  hapticMock.mockReset();
  vi.stubGlobal("document", {
    createElement: (name) => new Node(1, name),
    createElementNS: (_, name) => new Node(1, name),
    createTextNode: (data) => new Node(3, "", data),
  });
  root = new Node(1, "div");
  render(<Harness />, root);
});

afterEach(async () => {
  await act(() => render(null, root));
  clearJobs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/* El espejo de la cola publica el job terminado antes de resolver la promesa. */
const finished = (key, title) => async () => {
  jobsStore.setJobFor(key, { status: "done", progress: 100, title });
  return { filename: `${title}.mp3`, size_mb: 2 };
};

describe("useDownloads: descarga directa y suelta (R33)", () => {
  it("una descarga directa, ya en la cola, da un solo aviso 'Listo, está en tu biblioteca'", async () => {
    const direct = { source: "archive", source_id: "a1", title: "Directa", audio_url: "https://archive.org/x.mp3" };
    downloadTrackMock.mockImplementationOnce(finished("archivea1", "Directa"));

    await act(async () => {
      await hook.onDownload(direct);
    });

    const html = renderToStaticMarkup(<ProgressStack />);
    expect(html.match(/class="prog /g)).toHaveLength(1);
    expect(html).toContain("is-done");
    expect(html).toContain("Directa");
    expect(html).toContain("Listo, está en tu biblioteca");
  });

  it("una descarga en cola que ya tiene job no duplica la tarjeta", async () => {
    const queued = { source: "itunes", source_id: "t1", title: "Suelta", extra: { webpage_url: "https://yt.test/1" } };
    downloadTrackMock.mockImplementationOnce(async () => {
      jobsStore.setJobFor("itunest1", { status: "done", progress: 100, title: "Suelta", key: "itunest1" });
      return { filename: "suelta.m4a", size_mb: 3, match: "match", real_title: "Suelta" };
    });

    await act(async () => {
      await hook.onDownload(queued);
    });

    const html = renderToStaticMarkup(<ProgressStack />);
    expect(html.match(/class="prog /g)).toHaveLength(1);
    expect(html).toContain("Suelta");
    expect(html).toContain("Listo, está en tu biblioteca");
  });

  it("volver a bajar una directa antes de los 5 s pone la fila en curso y vuelve a avisar al terminar", async () => {
    vi.useFakeTimers();
    const direct = { source: "archive", source_id: "a2", title: "Directa 2", audio_url: "https://archive.org/y.mp3" };
    downloadTrackMock.mockImplementationOnce(finished("archivea2", "Directa 2"));

    await act(async () => {
      await hook.onDownload(direct);
    });
    expect(jobsStore.getJobs().archivea2?.status).toBe("done");

    let resolveSecond;
    downloadTrackMock.mockImplementationOnce(() => new Promise((r) => { resolveSecond = r; }));
    let pending;
    await act(async () => {
      pending = hook.onDownload(direct);
    });
    expect(dlState({ busy: true, job: jobsStore.getJobs().archivea2 }).id).toBe("direct");

    await act(async () => {
      resolveSecond(await finished("archivea2", "Directa 2")());
      await pending;
    });
    const html = renderToStaticMarkup(<ProgressStack />);
    expect(html.match(/class="prog /g)).toHaveLength(1);
    expect(html).toContain("Listo, está en tu biblioteca");
  });

  it("el aviso que nace terminado vibra una vez, como el de la cola al completar", async () => {
    downloadTrackMock.mockImplementationOnce(finished("archivea3", "Directa 3"));
    await act(async () => {
      await hook.onDownload({ source: "archive", source_id: "a3", title: "Directa 3" });
    });
    const stack = new Node(1, "div");
    await act(() => render(<ProgressStack />, stack));
    expect(hapticMock.mock.calls).toEqual([[HAPTIC.CONFIRM]]);
    await act(() => render(null, stack));
  });

  it("una descarga directa fallida no deja aviso de éxito", async () => {
    downloadTrackMock.mockRejectedValueOnce(new Error("falló"));
    await act(async () => {
      await hook.onDownload({ source: "archive", source_id: "a4", title: "Rota" });
    });
    expect(renderToStaticMarkup(<ProgressStack />)).not.toContain("Listo, está en tu biblioteca");
  });
});
