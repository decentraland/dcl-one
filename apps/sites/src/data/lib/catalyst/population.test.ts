import { populationState as webCore } from "@web-core/catalyst/client";
import { populationState as explorerCore } from "@explorer-core/features/places/population";
import { describe, expect, it } from "vitest";

// library/web-core may not import explorer-core, so each keeps its own reader of `X-Population-State`.
// This pins the two to the same answers.
describe("when reading the population state of a response", () => {
  it.each([
    ["fresh", "fresh"],
    ["stale", "stale"],
    ["unavailable", "unavailable"],
    ["Unavailable", null],
    ["surprise", null],
    ["", null],
  ])("should read %j the same in both readers", (value, expected) => {
    const headers = new Headers({ "X-Population-State": value });
    expect(webCore(headers)).toBe(expected);
    expect(explorerCore(headers)).toBe(expected);
  });
  it("should read a missing header as no state in both readers", () => {
    expect(webCore(new Headers())).toBeNull();
    expect(explorerCore(new Headers())).toBeNull();
  });
  it("should read the header name in any case in both readers", () => {
    const headers = new Headers([["x-POPULATION-state", "stale"]]);
    expect(webCore(headers)).toBe("stale");
    expect(explorerCore(headers)).toBe("stale");
  });
});
