import { describe, expect, it } from "vitest";
import { groupItems, groupSummary } from "./queueStore.js";

const track = (n) => ({ source: "itunes", source_id: `t${n}`, title: `Canción ${n}` });
const item = (id, status, extra = {}) => ({
  id: String(id),
  track: track(id),
  source: "itunes",
  fmt: "m4a",
  media: "audio",
  status,
  progress: status === "done" ? 100 : 0,
  query: "q",
  created_at: 1,
  ...extra,
});

describe("X28: re-download album counts only the latest batch", () => {
  it("groupSummary ignores finished items from an older batch", () => {
    const g = { id: "album:42", title: "Dynamo", artwork_url: "u" };
    const items = [
      // new batch (re-download)
      item("n1", "queued", { group: { ...g, batch: "b2" }, created_at: 200 }),
      item("n2", "queued", { group: { ...g, batch: "b2" }, created_at: 200 }),
      // old batch (finished with 1 failure)
      item("o1", "done", { group: { ...g, batch: "b1" }, created_at: 100, updated_at: 150 }),
      item("o2", "error", { group: { ...g, batch: "b1" }, created_at: 100, updated_at: 150, error: "boom" }),
    ];

    const groups = groupItems(items);
    const album = groups.find((x) => x.id === "album:42");
    expect(album).toBeTruthy();
    const s = groupSummary(album);
    expect(s.total).toBe(2);
    expect(s.done).toBe(0);
    expect(s.failed).toBe(0);
    expect(s.queued).toBe(2);
    expect(s.ended).toBe(false);
  });
});
