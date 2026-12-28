import { describe, expect, it } from "vitest";

import { eventToDraft, toCreateEventBody, toEventSchedule, type EditableHangout } from "./submit-hangout";

const OWNER = "0x1111111111111111111111111111111111111111";
const EDITOR = "0x2222222222222222222222222222222222222222";

function hangout(overrides: Partial<EditableHangout> = {}): EditableHangout {
  return {
    id: "5f0c6a52-6b1d-4c1e-9a77-0e8f5b2c4d10", name: "Pool party", image: "https://example.com/cover.png", image_vertical: null,
    description: "Bring a towel", start_at: "2099-06-01T18:00:00Z", finish_at: "2099-06-01T20:00:00Z", next_start_at: null, next_finish_at: null,
    duration: 7_200_000, all_day: false, x: 10, y: 20, server: null, url: null, user: OWNER, user_name: null,
    estate_id: null, estate_name: null, scene_name: null, approved: false, rejected: false, highlighted: false, trending: false, world: false,
    recurrent: false, recurrent_frequency: null, recurrent_weekday_mask: 0, recurrent_month_mask: 0, recurrent_interval: 1,
    recurrent_setpos: null, recurrent_monthday: null, recurrent_count: null, recurrent_until: null, recurrent_dates: [], categories: [], schedules: [],
    total_attendees: 0, latest_attendees: [], coordinates: [10, 20], position: [10, 20], live: false, attending: false, place_id: null, community_id: null,
    featured_item: null, created_at: null, updated_at: null, approved_by: null, rejected_by: null, rejection_reason: null,
    deleted_by_user: false, deleted_by_admin: false, deleted_by: null, deleted_at: null, deleted_reason: null, previous_place_id: null,
    ...overrides,
  } as EditableHangout;
}

describe("when an edited event is saved", () => {
  describe("and it had been rejected", () => {
    const original = hangout({ rejected: true, rejection_reason: "Invalid image" });

    describe("and its owner saves it", () => {
      it("should ask to send it back to review, as decentraland.org's editor does", () => {
        expect(toCreateEventBody(eventToDraft(original), original, OWNER)).toMatchObject({ rejected: false });
      });
    });

    describe("and someone who may edit any event saves it", () => {
      it("should leave its review state out of the change", () => {
        expect(toCreateEventBody(eventToDraft(original), original, EDITOR)).not.toHaveProperty("rejected");
      });
    });

    describe("and the signer is unknown", () => {
      it("should leave its review state out of the change", () => {
        expect(toCreateEventBody(eventToDraft(original), original)).not.toHaveProperty("rejected");
      });
    });
  });

  describe("and it was pending or approved", () => {
    it("should leave its review state out of the change", () => {
      for (const original of [hangout(), hangout({ approved: true })]) {
        expect(toCreateEventBody(eventToDraft(original), original, OWNER)).not.toHaveProperty("rejected");
      }
    });
  });

  describe("and it is a new event", () => {
    it("should not send a review state", () => {
      expect(toCreateEventBody(eventToDraft(hangout()), undefined, OWNER)).not.toHaveProperty("rejected");
    });
  });
});

describe("when the start of a repeating event is moved", () => {
  const MON = 2, TUE = 4, WED = 8, THU = 16, FRI = 32, WEEKDAYS = 62;
  const EVERY_MONTH = 4095;
  const MAY = 1 << 4, JUNE = 1 << 5, JULY = 1 << 6, AUGUST = 1 << 7, SEPTEMBER = 1 << 8, NOVEMBER = 1 << 10, DECEMBER = 1 << 11;
  type Selectors = { weekdays?: number; months?: number; monthday?: number | null; position?: number | null };

  /** The selectors sent for the start moved from one day to another. 1 June 2099 is a Monday. */
  function moved(frequency: string, from: string, to: string, selectors: Selectors): Selectors {
    const original = hangout({
      start_at: `${from}T18:00:00Z`, recurrent: true, recurrent_frequency: frequency, recurrent_until: "2100-06-01T00:00:00Z",
      recurrent_weekday_mask: selectors.weekdays ?? 0, recurrent_month_mask: selectors.months ?? 0,
      recurrent_monthday: selectors.monthday ?? null, recurrent_setpos: selectors.position ?? null,
    });
    const sent = toEventSchedule({ ...eventToDraft(original), startDate: to }, original);
    return { weekdays: sent.recurrent_weekday_mask, months: sent.recurrent_month_mask, monthday: sent.recurrent_monthday, position: sent.recurrent_setpos };
  }
  const none = { weekdays: 0, months: 0, monthday: null, position: null };

  it.each<[string, string, string, string, Selectors, Selectors]>([
    ["a weekly event's day", "WEEKLY", "2099-06-01", "2099-06-03", { weekdays: MON }, { weekdays: WED }],
    ["the day it started on, of several", "WEEKLY", "2099-06-01", "2099-06-02", { weekdays: MON | FRI }, { weekdays: TUE | FRI }],
    ["a monthly event's weekday", "MONTHLY", "2099-06-04", "2099-06-02", { weekdays: THU, months: EVERY_MONTH }, { weekdays: TUE, months: EVERY_MONTH }],
    ["the second Thursday to the third Friday", "MONTHLY", "2099-06-11", "2099-06-19", { weekdays: THU, position: 2 }, { weekdays: FRI, position: 3 }],
    ["the second Monday to a fifth one, which not every month has", "MONTHLY", "2099-06-08", "2099-06-29", { weekdays: MON, position: 2 }, { weekdays: MON, position: -1 }],
    ["the last Monday to the last Tuesday", "MONTHLY", "2099-06-29", "2099-06-30", { weekdays: MON, position: -1 }, { weekdays: TUE, position: -1 }],
    ["the last Monday to the first Tuesday", "MONTHLY", "2099-06-29", "2099-06-02", { weekdays: MON, position: -1 }, { weekdays: TUE, position: 1 }],
    ["the day of the month", "MONTHLY", "2099-06-23", "2099-06-25", { monthday: 23, months: EVERY_MONTH }, { monthday: 25, months: EVERY_MONTH }],
    ["the last day of the month to another", "MONTHLY", "2099-06-30", "2099-07-15", { monthday: -1 }, { monthday: 15 }],
    ["the month", "YEARLY", "2099-06-01", "2099-07-01", { months: JUNE }, { months: JULY }],
    ["the month it started in, of several", "YEARLY", "2099-06-01", "2099-07-01", { months: JUNE | SEPTEMBER }, { months: JULY | SEPTEMBER }],
    ["a weekly event's season to the month before", "WEEKLY", "2099-06-01", "2099-05-25", { weekdays: MON, months: JUNE | JULY | AUGUST }, { weekdays: MON, months: MAY | JUNE | JULY | AUGUST }],
    ["the only month of a daily event", "DAILY", "2099-12-01", "2099-11-30", { months: DECEMBER }, { months: NOVEMBER | DECEMBER }],
    ["the fourth Thursday of November to that of December", "YEARLY", "2099-11-26", "2099-12-24", { weekdays: THU, months: NOVEMBER, position: 4 }, { weekdays: THU, months: DECEMBER, position: 4 }],
  ])("should move %s", (_what, frequency, from, to, before, after) => {
    expect(moved(frequency, from, to, before)).toEqual({ ...none, ...after });
  });

  it.each<[string, string, string, string, Selectors]>([
    ["another day of the same week plan", "WEEKLY", "2099-06-01", "2099-06-05", { weekdays: MON | FRI }],
    ["the same weekday a week later", "WEEKLY", "2099-06-01", "2099-06-08", { weekdays: MON }],
    ["the next month's second Thursday", "MONTHLY", "2099-06-11", "2099-07-09", { weekdays: THU, position: 2 }],
    ["the next month's last working day", "MONTHLY", "2099-06-30", "2099-07-31", { weekdays: WEEKDAYS, position: -1, months: EVERY_MONTH }],
    ["the next month's last day", "MONTHLY", "2099-06-30", "2099-07-31", { monthday: -1 }],
    ["the same day of the next month", "MONTHLY", "2099-06-23", "2099-07-23", { monthday: 23 }],
    ["the next year's fourth Thursday of November", "YEARLY", "2099-11-26", "2100-11-25", { weekdays: THU, months: NOVEMBER, position: 4 }],
    ["the next year's last Monday", "YEARLY", "2099-12-28", "2100-12-27", { weekdays: MON, position: -1 }],
    ["the next week's first day", "WEEKLY", "2099-06-01", "2099-06-08", { weekdays: MON | FRI, position: 1 }],
  ])("should keep the plan for %s, which it already has", (_what, frequency, from, to, selectors) => {
    expect(moved(frequency, from, to, selectors)).toEqual({ ...none, ...selectors });
  });

  it.each<[string, string, string, string, Selectors]>([
    ["the last working day", "MONTHLY", "2099-06-30", "2099-06-10", { weekdays: WEEKDAYS, position: -1 }],
    ["a weekday on one day of the month", "MONTHLY", "2099-11-13", "2099-11-17", { weekdays: FRI, monthday: 13 }],
    ["a position in the week", "WEEKLY", "2099-06-01", "2099-06-02", { weekdays: MON | FRI, position: 1 }],
    ["a weekday's position in the year", "YEARLY", "2099-01-05", "2099-01-13", { weekdays: MON, position: 1 }],
  ])("should repeat from the new start alone when %s can't be moved", (_what, frequency, from, to, selectors) => {
    expect(moved(frequency, from, to, selectors)).toEqual(none);
  });

  it("should keep the plan when only the hour or the length changes", () => {
    const original = hangout({ recurrent: true, recurrent_frequency: "WEEKLY", recurrent_weekday_mask: FRI, recurrent_until: "2100-06-01T00:00:00Z" });
    expect(toEventSchedule({ ...eventToDraft(original), startTime: "20:00", durationHours: 1 }, original)).toMatchObject({ start_at: "2099-06-01T20:00:00.000Z", recurrent_weekday_mask: FRI });
  });
});
