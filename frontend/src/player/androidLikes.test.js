import { describe, expect, it } from "vitest";
import { shuffleAction } from "./androidLikes.js";

describe("shuffleAction", () => {
  it("waits while there is no request or the library is still loading", () => {
    expect(shuffleAction(false, true, 5)).toBe("wait");
    expect(shuffleAction(true, false, 0)).toBe("wait");
    expect(shuffleAction(true, undefined, 5)).toBe("wait");
  });

  it("plays when the library has songs", () => {
    expect(shuffleAction(true, true, 2)).toBe("play");
  });

  it("drops the request with an empty notice when the library loaded empty", () => {
    expect(shuffleAction(true, true, 0)).toBe("empty");
  });
});
