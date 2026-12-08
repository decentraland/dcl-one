import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CatalystError } from "../client";
import * as events from "./events";
import {
  CALENDAR_LIMIT,
  CALENDAR_MAX_PAGES,
  eventsAgentData,
  eventsPageKeys,
  fetchCalendar,
  fetchEventDetail,
  fetchLiveNow,
  fetchUpcoming,
  readEventId,
  readPlaceTarget,
} from "./events-page";

afterEach(() => vi.restoreAllMocks());

const event = (overrides: Partial<events.Event>) =>
  ({ id: "e1", live: false, approved: true, ...overrides }) as events.Event;

describe("eventsPageKeys", () => {
  describe("when keying event details", () => {
    it("should give every event its own entry", () => {
      expect(eventsPageKeys.detail("a")).not.toEqual(eventsPageKeys.detail("b"));
    });
  });

  describe("when keying place targets", () => {
    it("should give every position its own entry", () => {
      expect(eventsPageKeys.place({ position: [1, 2] })).not.toEqual(eventsPageKeys.place({ position: [2, 1] }));
    });

    it("should keep a World apart from a position", () => {
      expect(eventsPageKeys.place({ world: "a.dcl.eth" })).not.toEqual(eventsPageKeys.place({ position: [0, 0] }));
    });
  });

  describe("when keying the page's public reads", () => {
    it.each([
      ["live", () => eventsPageKeys.live()],
      ["upcoming", () => eventsPageKeys.upcoming()],
      ["calendar", () => eventsPageKeys.calendar()],
      ["dated calendar", () => eventsPageKeys.calendar("2099-06-03T00:00:00.000Z")],
    ])("should keep the %s key out of the private prefix", (_name, key) => {
      expect(key()[0]).toBe("events");
    });
  });
});

describe("eventsPageKeys.calendar", () => {
  describe("when a dated read and the undated one are keyed", () => {
    it("should keep them apart, and the undated key as it was", () => {
      expect(eventsPageKeys.calendar()).toEqual(["events", "calendar"]);
      expect(eventsPageKeys.calendar("2099-06-03T00:00:00.000Z")).not.toEqual(eventsPageKeys.calendar());
    });
  });
});

describe("readPlaceTarget", () => {
  describe("when the link carries a bare World name, as older share links do", () => {
    it("should expand it", () => {
      expect(readPlaceTarget(new URLSearchParams("world=Brai"))).toEqual({ world: "brai.dcl.eth" });
    });
  });

  describe("when the link carries both a World and a position", () => {
    it("should prefer the World", () => {
      expect(readPlaceTarget(new URLSearchParams("world=a.eth&position=1,2"))).toEqual({ world: "a.eth" });
    });
  });

  describe("when the position uses the dot separator", () => {
    it("should read it", () => {
      expect(readPlaceTarget(new URLSearchParams("position=-3.4"))).toEqual({ position: [-3, 4] });
    });
  });

  describe("when the target is malformed", () => {
    it.each(["position=1", "position=a,b", "world=bad name!", "position=1000,1", ""])("should ignore %j", (query) => {
      expect(readPlaceTarget(new URLSearchParams(query))).toBeNull();
    });
  });
});

describe("readEventId", () => {
  describe("when the id is blank", () => {
    it("should read nothing", () => {
      expect(readEventId(new URLSearchParams("id=%20"))).toBeNull();
    });
  });

  describe("when the id is not blank", () => {
    it("should read it", () => {
      expect(readEventId(new URLSearchParams("id=abc"))).toBe("abc");
    });
  });
});

describe("fetchEventDetail", () => {
  describe("when the events service does not know the id", () => {
    beforeEach(() => {
      vi.spyOn(events, "fetchEvent").mockRejectedValueOnce(new CatalystError("missing", "/events", 404));
    });

    it("should answer null", async () => {
      await expect(fetchEventDetail("nope")).resolves.toBeNull();
    });
  });

  describe("when the events service is down", () => {
    beforeEach(() => {
      vi.spyOn(events, "fetchEvent").mockRejectedValueOnce(new CatalystError("down", "/events", 503));
    });

    it("should throw the outage, so the page keeps the link instead of closing it", async () => {
      await expect(fetchEventDetail("e1")).rejects.toThrow("down");
    });
  });

  describe("when the event was rejected or deleted", () => {
    beforeEach(() => {
      vi.spyOn(events, "fetchEvent").mockResolvedValueOnce(event({ deleted_by_admin: true }));
    });

    it("should not open it", async () => {
      await expect(fetchEventDetail("e1")).resolves.toBeNull();
    });
  });
});

describe("fetchCalendar", () => {
  const page = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => event({ id: `e${from + i}` }));

  describe("when no upper bound is given", () => {
    it("should read the first page alone, as source", async () => {
      const read = vi.spyOn(events, "fetchEvents").mockResolvedValue({ data: page(0, CALENDAR_LIMIT), total: CALENDAR_LIMIT });
      await fetchCalendar({});
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith({ list: "active", limit: CALENDAR_LIMIT }, {});
    });
  });

  describe("when an upper bound is given and the first page is full", () => {
    let read: ReturnType<typeof vi.spyOn>;
    let result: Awaited<ReturnType<typeof fetchCalendar>>;

    beforeEach(async () => {
      read = vi
        .spyOn(events, "fetchEvents")
        .mockResolvedValueOnce({ data: page(0, CALENDAR_LIMIT), total: CALENDAR_LIMIT, received: CALENDAR_LIMIT })
        // A row that ended between the reads shifts the next page: its first row repeats the last one.
        .mockResolvedValueOnce({ data: page(CALENDAR_LIMIT - 1, 3), total: 3, received: 3 });
      result = await fetchCalendar({}, "2099-06-03T00:00:00.000Z");
    });

    it("should read the next page with the bound and stop at a short page", () => {
      expect(read).toHaveBeenCalledTimes(2);
      expect(read).toHaveBeenNthCalledWith(
        2,
        { list: "active", to: "2099-06-03T00:00:00.000Z", limit: CALENDAR_LIMIT, offset: CALENDAR_LIMIT },
        {},
      );
    });

    it("should keep a repeated event once", () => {
      expect(result).toHaveLength(CALENDAR_LIMIT + 2);
      expect(new Set(result.map(({ id }) => id)).size).toBe(result.length);
    });
  });

  describe("when every page is full", () => {
    it("should stop at the page cap", async () => {
      const read = vi
        .spyOn(events, "fetchEvents")
        .mockImplementation(async (params) => ({ data: page(params?.offset ?? 0, CALENDAR_LIMIT), total: CALENDAR_LIMIT, received: CALENDAR_LIMIT }));
      await expect(fetchCalendar({}, "2099-06-03T00:00:00.000Z")).resolves.toHaveLength(CALENDAR_LIMIT * CALENDAR_MAX_PAGES);
      expect(read).toHaveBeenCalledTimes(CALENDAR_MAX_PAGES);
    });
  });

  describe("when a full page holds rows that failed validation", () => {
    it("should count the received rows, not the valid ones, to decide there is another page", async () => {
      const read = vi
        .spyOn(events, "fetchEvents")
        .mockResolvedValueOnce({ data: page(0, CALENDAR_LIMIT - 1), total: CALENDAR_LIMIT, received: CALENDAR_LIMIT, invalidCount: 1 })
        .mockResolvedValueOnce({ data: [], total: 0, received: 0 });
      await fetchCalendar({}, "2099-06-03T00:00:00.000Z");
      expect(read).toHaveBeenCalledTimes(2);
    });
  });

  describe("when a later page fails", () => {
    it("should fail the read instead of answering a partial calendar", async () => {
      vi.spyOn(events, "fetchEvents")
        .mockResolvedValueOnce({ data: page(0, CALENDAR_LIMIT), total: CALENDAR_LIMIT, received: CALENDAR_LIMIT })
        .mockRejectedValueOnce(new CatalystError("down", "/events", 503));
      await expect(fetchCalendar({}, "2099-06-03T00:00:00.000Z")).rejects.toBeInstanceOf(CatalystError);
    });
  });

  describe("when unapproved events come back", () => {
    it("should leave them out", async () => {
      vi.spyOn(events, "fetchEvents").mockResolvedValueOnce({ data: [event({ id: "ok" }), event({ id: "no", approved: false })], total: 2, received: 2 });
      await expect(fetchCalendar({}, "2099-06-03T00:00:00.000Z")).resolves.toMatchObject([{ id: "ok" }]);
    });
  });
});

describe("fetchUpcoming", () => {
  describe("when the service answers upcoming, live and unapproved events", () => {
    let read: ReturnType<typeof vi.spyOn>;
    let result: Promise<unknown>;

    beforeEach(() => {
      read = vi.spyOn(events, "fetchEvents").mockResolvedValueOnce({
        data: [event({ id: "soon" }), event({ id: "now", live: true }), event({ id: "pending", approved: false })],
        total: 3,
      });
      result = fetchUpcoming({}, Date.parse("2099-06-01T12:00:00Z"));
    });

    it("should leave out live and unapproved events", async () => {
      await expect(result).resolves.toMatchObject([{ id: "soon" }]);
    });

    it("should ask for the next day of upcoming events", async () => {
      await result;
      expect(read).toHaveBeenCalledWith(
        expect.objectContaining({ list: "upcoming", from: "2099-06-01T12:00:00.000Z", to: "2099-06-02T12:00:00.000Z" }),
        {},
      );
    });
  });
});

describe("fetchLiveNow", () => {
  describe("when the feed includes public, private and non-live records", () => {
    beforeEach(() => {
      vi.spyOn(events, "fetchEvents").mockResolvedValueOnce({
        data: [
          event({ id: "live", live: true, connected_addresses: [] }),
          event({ id: "pending", live: true, approved: false }),
          event({ id: "upcoming", live: false }),
        ],
        total: 3,
      });
    });

    it("should request connected players and retain only the public live event", async () => {
      await expect(fetchLiveNow()).resolves.toEqual({ events: [expect.objectContaining({ id: "live", connected_addresses: [] })] });
      expect(events.fetchEvents).toHaveBeenCalledWith(expect.objectContaining({ list: "live", with_connected_users: true }), expect.anything());
    });
  });
});

describe("eventsAgentData", () => {
  describe("when the page dehydrated live and upcoming events", () => {
    let state: Parameters<typeof eventsAgentData>[0];

    beforeEach(() => {
      state = {
        mutations: [],
        queries: [
          {
            queryKey: eventsPageKeys.live(),
            queryHash: "",
            state: { data: { events: [event({ id: "l" })] } },
          },
          { queryKey: eventsPageKeys.upcoming(), queryHash: "", state: { data: [event({ id: "u" })] } },
        ],
      } as never;
    });

    it("should read them", () => {
      expect(eventsAgentData(state)).toMatchObject({ live: [{ id: "l" }], upcoming: [{ id: "u" }] });
    });
  });

  describe("when the state is empty", () => {
    it("should read nothing", () => {
      expect(eventsAgentData(null)).toEqual({ live: [], upcoming: [] });
    });
  });
});
