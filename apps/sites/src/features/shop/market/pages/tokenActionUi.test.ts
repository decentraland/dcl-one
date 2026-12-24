import { afterEach, describe, expect, it, vi } from "vitest";

import { dateAfterToday, dateInputMs, dateInputValue } from "./tokenActionUi";

afterEach(() => void vi.unstubAllEnvs());

describe("when a person chooses the day something they sign stays open until", () => {
  // The clocks change on 2026-03-08 and 2026-11-01 in New York: a day of 23 hours, and one of 25.
  it.each([
    ["UTC", "2026-12-31", "2026-12-31T23:59:59Z"],
    ["America/New_York", "2026-03-08", "2026-03-09T03:59:59Z"],
    ["America/New_York", "2026-11-01", "2026-11-02T04:59:59Z"],
    ["Pacific/Auckland", "2026-06-30", "2026-06-30T11:59:59Z"],
  ])("should end with that day's last second in %s, on %s", (zone, day, end) => {
    vi.stubEnv("TZ", zone);
    expect(new Date(dateInputMs(day)).toISOString()).toBe(end.replace("Z", ".000Z"));
    expect(dateInputValue(dateInputMs(day))).toBe(day);
  });

  it("should take the first day after today, and neither today nor no day", () => {
    const lateToday = new Date(2026, 11, 31, 23, 59, 59).getTime();
    expect(["2026-12-30", "2026-12-31", "2027-01-01", ""].map((day) => dateAfterToday(day, lateToday))).toEqual([false, false, true, false]);
    expect(dateAfterToday("2027-01-01", lateToday + 1000)).toBe(false);
  });
});
