import { describe, expect, it } from "vitest";
import { expiresText } from "./ItemActivity";
import { relativeText } from "../../land/format";

describe("when the activity says when a listing or an offer runs out", () => {
  const NOW = 1_800_000_000_000;
  it("should count days, then hours, then minutes, and say now under a minute", () => {
    expect(expiresText(NOW + 3 * 86_400_000, NOW)).toBe("in 3 days");
    expect(expiresText(NOW + 5 * 3_600_000, NOW)).toBe("in 5 hours");
    expect(expiresText(NOW + 12 * 60_000, NOW)).toBe("in 12 minutes");
    expect(expiresText(NOW + 20_000, NOW)).toBe("now");
  });

  it("should say Expired once the date has passed, and a dash with no date", () => {
    expect(expiresText(NOW - 2 * 86_400_000, NOW)).toBe("Expired");
    expect(expiresText(NOW, NOW)).toBe("Expired");
    expect(expiresText(null, NOW)).toBe("—");
  });
});

describe("when a sale's time is counted back", () => {
  const NOW = 1_800_000_000_000;
  it("should say minutes ago under an hour, never 0 hours ago, and now under a minute", () => {
    expect(relativeText(NOW - 12 * 60_000, NOW, { counted: true })).toBe("12 minutes ago");
    expect(relativeText(NOW - 20 * 60_000, NOW, { counted: true })).not.toContain("0 hours");
    expect(relativeText(NOW - 10_000, NOW, { counted: true })).toBe("now");
    expect(relativeText(NOW - 2 * 3_600_000, NOW, { counted: true })).toBe("2 hours ago");
  });
});
