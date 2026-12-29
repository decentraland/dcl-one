import { afterEach, describe, expect, it, vi } from "vitest";

import { dateAfterToday, dateInputMs, dateInputValue, dateProblem, dateRefused, distanceToNow, lastDateInput } from "./tokenActionUi";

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

describe("the last day an offer or a listing may end on", () => {
  const LIMIT = 730 * 86_400_000;
  // Every half hour of two years: around midnight, over a leap day and over each change of the clocks.
  const moments = Array.from({ length: 2 * 365 * 48 }, (_, i) => Date.UTC(2027, 0, 1) + i * 1_800_000);

  it.each(["UTC", "America/New_York", "Pacific/Auckland"])("should end more than an hour before the 730 days, and be the last whole day that does, in %s", (zone) => {
    vi.stubEnv("TZ", zone);
    for (const now of moments) {
      const end = dateInputMs(lastDateInput(now));
      const after = new Date(end);
      after.setDate(after.getDate() + 1);
      if (end >= now + LIMIT - 3_600_000 || after.getTime() < now + LIMIT - 3_600_000) expect.fail(`${new Date(now).toISOString()} → ${lastDateInput(now)}`);
    }
  });

  it("should be 729 days ahead at any hour of an ordinary day but its first", () => {
    const at = (hour: number) => lastDateInput(new Date(2026, 11, 27, hour, 30).getTime());
    expect([at(0), at(1), at(12), at(23)]).toEqual(["2028-12-24", "2028-12-25", "2028-12-25", "2028-12-25"]);
  });

  it.each([
    ["", "Choose an expiration date."],
    ["2026-12-27", "Choose a date after today."],
    ["2020-01-01", "Choose a date after today."],
    ["2026-12-28", undefined],
    ["2028-12-25", undefined],
    ["2028-12-26", "Choose a date up to Dec 25, 2028."],
    ["2090-01-01", "Choose a date up to Dec 25, 2028."],
    // A year of six digits sorts before this one as text.
    ["202610-01-01", "Choose a date up to Dec 25, 2028."],
    ["10000-01-01", "Choose a date up to Dec 25, 2028."],
    ["275760-09-13", "Choose a date up to Dec 25, 2028."],
  ])("should say of %j: %s", (day, says) => {
    expect(dateProblem(day, new Date(2026, 11, 27, 12).getTime())).toBe(says);
  });

  it("should name the last day the node takes when it refuses the date, and nothing of any other refusal", () => {
    const now = new Date(2026, 11, 27, 12).getTime();
    const refused = (days: number) => dateRefused(new Error(`the trade must expire within ${days} days`), now);
    // The form took that date by this clock, so the clock is ahead: the day it works out would be refused again.
    expect(refused(730)).toBe("That date is too far ahead. Choose an earlier one, or check the date and time on this device.");
    // A node with another limit: the last day that one takes.
    expect(refused(365)).toBe("Choose a date up to Dec 26, 2027.");
    for (const other of [new Error("the trade has expired"), new Error(""), null, undefined, new Error("the trade must expire within days"), "the trade must expire within 730 days"]) expect(dateRefused(other)).toBeNull();
  });
});

describe("how long is left of an offer", () => {
  it.each([
    [29, "in 29 days"],
    [45, "in about 2 months"],
    [365, "in about 12 months"],
    [540, "in about 18 months"],
    [550, "in about 18 months"],
    [729, "in about 24 months"],
    [730, "in about 2 years"],
    [1100, "in about 3 years"],
  ])("should be told in months until it is two years: %i days", (days, says) => {
    expect(distanceToNow(days * 86_400_000, { addSuffix: true, now: 0 })).toBe(says);
  });
});
