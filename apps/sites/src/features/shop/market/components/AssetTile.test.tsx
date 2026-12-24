// @vitest-environment node
import { describe, expect, it } from "vitest";

import { usdPrice } from "./AssetTile";

describe("when a price in dollars is written", () => {
  it.each([
    ["$12.50", 12_500_000_000_000_000_000n],
    ["$12.00", 12_000_000_000_000_000_000n],
    ["$12.509", 12_509_000_000_000_000_000n],
    ["$0.005", 5_000_000_000_000_000n],
    ["$0.000000000000000001", 1n],
    ["$1,234,567.89", 1_234_567_890_000_000_000_000_000n],
  ])("should be exact, with two decimals at least: %s", (text, wei) => {
    expect(usdPrice(wei)).toBe(text);
  });
});
