import { describe, expect, it } from "vitest";

import {
  addDays,
  calendarBound,
  readStartDate,
  withPagedDate,
  withStartDate,
} from "./date-range";
import { eventRecord } from "./fixtures";
import { bucketByDay, visibleDays } from "./view";

const TODAY = "2026-12-07";

describe("when opening a legacy calendar link", () => {
  const bound = (query: string) => calendarBound(new URLSearchParams(query), Date.parse(TODAY));
  it.each(["", "&to=2026-12-10", "&to=2026-12-01", "&to=invalid", "&to=2099-01-01"])("should use only the starting date with suffix %s", (suffix) => {
    const query = `from=2026-12-10${suffix}`;
    expect(readStartDate(new URLSearchParams(query), TODAY)).toBe("2026-12-10");
    expect(bound(query)).toBe("2026-12-18T00:00:00.000Z");
  });

  it("should prefer the selected date over the old start", () => {
    const query = "date=2026-12-31&from=2026-12-10&to=2026-12-11";
    expect(readStartDate(new URLSearchParams(query), TODAY)).toBe("2026-12-31");
    expect(bound(query)).toBe(bound("date=2026-12-31"));
  });

  it.each(["to=2026-12-10", "from=2026-02-30", "from=2026-12-01", "from=2099-01-01"])("should ignore unavailable starts in %s", (query) => {
    expect(readStartDate(new URLSearchParams(query), TODAY)).toBeNull();
    expect(bound(query)).toBeUndefined();
  });

  it("should cover five days from the latest selectable start even east of UTC", () => {
    expect(bound("date=2027-12-08")! >= "2027-12-14T00:00:00.000Z").toBe(true);
  });

  it("should prefetch yesterday for viewers west of UTC", () => {
    expect(bound("from=2026-12-06")).toBeDefined();
  });
});

describe("when visible days are bucketed", () => {
  const NOW = Date.parse("2099-06-01T12:00:00Z");
  const days = visibleDays(NOW, "UTC", 2, 2).map(({ key }) => key);
  const ids = (events: Parameters<typeof bucketByDay>[0], zone: "UTC" | "America/New_York" = "UTC") =>
    bucketByDay(events, days, NOW, zone).map((day) => day.map(({ event, start }) => `${event.id}@${start.slice(11, 16)}`));

  it("should show consecutive days from the offset", () => {
    expect(days).toEqual(["2099-06-03", "2099-06-04"]);
  });

  describe("and a recurring event's next occurrence is before the range", () => {
    it("should show its later occurrences on their days and nothing outside the range", () => {
      const daily = eventRecord({
        id: "daily",
        recurrent: true,
        next_start_at: "2099-06-01T18:00:00Z",
        recurrent_dates: ["2099-06-01T18:00:00Z", "2099-06-02T18:00:00Z", "2099-06-03T18:00:00Z", "2099-06-04T18:00:00Z", "2099-06-05T18:00:00Z"],
      });
      expect(ids([daily])).toEqual([["daily@18:00"], ["daily@18:00"]]);
    });
  });

  describe("and a recurring event has more future dates than the record carries", () => {
    it("should show only the dates the record lists, as the API projects at most ten", () => {
      const daily = eventRecord({ id: "far", recurrent: true, recurrent_dates: ["2099-06-03T18:00:00Z"] });
      expect(ids([daily])).toEqual([["far@18:00"], []]);
    });
  });

  describe("and an event crosses midnight into the range's first day", () => {
    it("should stay on its start day, outside the range", () => {
      const late = eventRecord({
        id: "late",
        start_at: "2099-06-02T23:00:00Z",
        next_start_at: "2099-06-02T23:00:00Z",
        finish_at: "2099-06-03T02:00:00Z",
        next_finish_at: "2099-06-03T02:00:00Z",
        duration: 3 * 3_600_000,
      });
      expect(ids([late])).toEqual([[], []]);
    });
  });

  describe("and an event starts on the range's last day late in the viewer's evening", () => {
    it("should count the viewer's calendar day, not the UTC one", () => {
      // 06-05 02:00 UTC is 06-04 22:00 in New York: inside the range there, outside it in UTC.
      const evening = eventRecord({
        id: "evening",
        start_at: "2099-06-05T02:00:00Z",
        next_start_at: "2099-06-05T02:00:00Z",
        finish_at: "2099-06-05T03:00:00Z",
        next_finish_at: "2099-06-05T03:00:00Z",
        duration: 3_600_000,
      });
      expect(ids([evening])).toEqual([[], []]);
      expect(ids([evening], "America/New_York")).toEqual([[], ["evening@02:00"]]);
    });
  });

  describe("and no event falls in the range", () => {
    it("should leave every day empty", () => {
      expect(ids([eventRecord({ id: "before" })])).toEqual([[], []]);
    });
  });
});

describe("when the pager moves the starting date", () => {
  const at = (date: string, now = Date.parse(TODAY)) => calendarBound(new URLSearchParams({ date }), now);
  // Blocks are 14 days from 1970-01-01: December 3 to 16, 2026 is one, so rows ending on the 12th to 16th share it.
  it("should keep the same calendar read inside one block and move it when the row leaves the block", () => {
    expect(at(addDays(TODAY, 1))).toBe(at(addDays(TODAY, 5)));
    expect(at(addDays(TODAY, 6))).not.toBe(at(addDays(TODAY, 5)));
  });

  it("should keep the same read when UTC's day changes under an idle viewer", () => {
    expect(at(addDays(TODAY, 3), Date.parse(`${TODAY}T23:59:00Z`))).toBe(at(addDays(TODAY, 3), Date.parse(`${addDays(TODAY, 1)}T00:01:00Z`)));
  });

  it("should stay on the dated read when it steps back to today", () => {
    expect(withPagedDate(new URLSearchParams("date=2026-12-08"), TODAY, TODAY).toString()).toBe(`date=${TODAY}`);
  });
});

describe("when a single starting date is selected", () => {
  it("should replace legacy pagination and range and keep unrelated parameters", () => {
    const params = new URLSearchParams("day=3&from=2026-12-10&to=2026-12-13&id=e1");
    const next = withStartDate(params, "2026-12-31", TODAY);
    expect(next.toString()).toBe("id=e1&date=2026-12-31");
    expect(withStartDate(next, TODAY, TODAY).toString()).toBe("id=e1");
    expect(readStartDate(next, TODAY)).toBe("2026-12-31");
    // The read reaches past the 31st's widest row, which ends on January 4.
    expect(calendarBound(next, Date.parse(TODAY))! >= "2027-01-06T00:00:00.000Z").toBe(true);
  });

  it.each(["", "yesterday", "2026-12-06", "2027-02-30", "2027-12-08"])("should ignore an unavailable starting date %s", (date) => {
    expect(readStartDate(new URLSearchParams({ date }), TODAY)).toBeNull();
  });
});
