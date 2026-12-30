// @vitest-environment jsdom
import "../../test-setup";
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useListReports, type ListFilters } from "./funnelEvents";

const SEGMENT = /\/v1\/(track|page)$/;
const FILTERS: ListFilters = { category: "wearables", subCategory: null, rarities: [], minPriceCredits: null, maxPriceCredits: null, status: "on_sale", smart: false, sort: "newest" };
type List = Parameters<typeof useListReports>[0];

/** Answers the page's session lookup and collects the events that leave for Segment. */
function collectEvents(): Array<Record<string, any>> {
  const events: Array<Record<string, any>> = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "/internal/session") return Promise.resolve(Response.json({ sid: "sid-example" }));
    if (SEGMENT.test(String(input))) events.push(JSON.parse(String(init?.body)));
    return Promise.resolve(new Response(null, { status: 200 }));
  });
  return events;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => {
  window.history.replaceState({}, "", "/shop/items");
  Object.assign(window, { __DCL_PUBLIC__: { SHOP_SEGMENT_WRITE_KEY: "shop-key-example" } });
});
afterEach(() => {
  Reflect.deleteProperty(window, "__DCL_PUBLIC__");
  window.history.replaceState({}, "", "/");
  vi.unstubAllGlobals();
});

describe("when an item list is searched", () => {
  it("should send Shop Searched once per search, once its results settled, with what was typed", async () => {
    const events = collectEvents();
    const { rerender } = renderHook((list: List) => useListReports(list), { initialProps: { query: "hat", settled: false, resultCount: 0, filters: FILTERS } });
    await settle();
    expect(events).toEqual([]);
    rerender({ query: "hat", settled: true, resultCount: 12, filters: FILTERS });
    rerender({ query: "hat", settled: true, resultCount: 12, filters: { ...FILTERS } });
    await waitFor(() => expect(events).toHaveLength(1));
    rerender({ query: "cap", settled: true, resultCount: 3, filters: FILTERS });
    await waitFor(() => expect(events).toHaveLength(2));
    await settle();
    expect(events.map((e) => [e.event, e.properties.query, e.properties.result_count])).toEqual([
      ["Shop Searched", "hat", 12],
      ["Shop Searched", "cap", 3],
    ]);
  });
});

describe("when an item list's filters change", () => {
  it("should send Shop Applied Filter once per change, and nothing for the filters the list opened with", async () => {
    const events = collectEvents();
    const { rerender } = renderHook((list: List) => useListReports(list), { initialProps: { query: "", settled: true, resultCount: 40, filters: FILTERS } });
    await settle();
    expect(events).toEqual([]);
    const epic = { ...FILTERS, rarities: ["epic"], maxPriceCredits: 100 };
    rerender({ query: "", settled: false, resultCount: 40, filters: epic });
    rerender({ query: "", settled: true, resultCount: 9, filters: epic });
    rerender({ query: "", settled: true, resultCount: 9, filters: { ...epic } });
    await waitFor(() => expect(events).toHaveLength(1));
    await settle();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "track", event: "Shop Applied Filter", writeKey: "shop-key-example", properties: { filters: { category: "wearables", sub_category: null, rarities: ["epic"], min_price_credits: null, max_price_credits: 100, status: "on_sale", smart: false, sort: "newest" }, result_count: 9 } });
  });
});
