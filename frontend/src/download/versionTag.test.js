import { describe, expect, it } from "vitest";
import { versionTag } from "./versionTag.js";

describe("versionTag", () => {
  it("marca una remezcla que la búsqueda no pidió", () => {
    expect(versionTag("DESPECHÁ (Jersey Club Remix)", "nusar3000", "rosalia despecha")).toBe("Remezcla");
    expect(versionTag("Despechá (sped up)", "ROSALÍA", "rosalia despecha")).toBe("Remezcla");
  });

  it("marca otra versión que la búsqueda no pidió", () => {
    expect(versionTag("Despechá", "KIDZ BOP Kids", "rosalia despecha")).toBe("Versión");
    expect(versionTag("Despechá (Instrumental)", "Piano Dreamers", "rosalia despecha")).toBe("Versión");
  });

  it("no marca la original ni lo que la búsqueda sí pidió", () => {
    expect(versionTag("DESPECHÁ", "ROSALÍA", "rosalia despecha")).toBeNull();
    expect(versionTag("DESPECHÁ (Jersey Club Remix)", "nusar3000", "despecha remix")).toBeNull();
    expect(versionTag("Despechá", "KIDZ BOP Kids", "")).toBe("Versión");
  });
});
