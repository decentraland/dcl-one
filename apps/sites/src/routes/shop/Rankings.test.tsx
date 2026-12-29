// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { manaRateQueryOptions } from "@dcl/one-ui/apps/shop/checkout/lib/mana-rate";
import { BOOK } from "@shop/payment/fixtures";
import { COLLECTOR_RANKS, CREATOR_RANKS, ITEM_RANKS, MANA, VOLUME } from "@/features/shop/market/fixtures";
import type { FakeRoute } from "@/features/shop/market/testing";
import { mountShop } from "./market-test-harness";
import { parseRankingsHash } from "@/features/shop/market/pages/rankings/RankingsTable";

const catalog: FakeRoute = {
  method: "GET",
  path: /^\/v3\/catalog\/items$/,
  reply: ({ url }) => ({
    body: {
      data: url.searchParams.getAll("id").map((id) => {
        const itemId = id.split("-")[1]!;
        return { id, itemId, name: `Item ${itemId}`, thumbnail: "", url: "", urn: "", category: "wearable", contractAddress: BOOK.collection, rarity: "mythic", available: 5, isOnSale: true, creator: BOOK.creator, data: { wearable: { category: "eyewear" } }, network: "MATIC", chainId: 137, price: MANA(2), priceCredits: 12 };
      }),
      total: 2,
    },
  }),
};

describe("Rankings (upstream marketplace home RankingsTable)", () => {
  it("shows each ranking's columns, and switches rankings and periods (no volume card: dropped upstream in 0fdb65fe)", async () => {
    mountShop({
      path: "/shop/rankings",
      who: "web3",
      routes: [
        { method: "GET", path: /^\/v1\/volume\/week$/, reply: () => ({ body: { data: VOLUME } }) },
        { method: "GET", path: /^\/v1\/rankings\/wearables\/week$/, reply: () => ({ body: { data: ITEM_RANKS } }) },
        { method: "GET", path: /^\/v1\/rankings\/creators\/week$/, reply: () => ({ body: { data: CREATOR_RANKS } }) },
        { method: "GET", path: /^\/v1\/rankings\/collectors\/week$/, reply: () => ({ body: { data: COLLECTOR_RANKS } }) },
        { method: "GET", path: /^\/v1\/rankings\/creators\/all$/, reply: () => ({ status: 503, body: { error: "Service Unavailable", message: "all needs the index", source: "nft-indexer" } }) },
        catalog,
      ],
    });
    expect(await screen.findByRole("heading", { level: 1, name: "Rankings" })).toBeInTheDocument();
    expect(screen.getByText("Includes only Wearables and Emotes")).toBeInTheDocument();
    expect(await screen.findByText("Item 7")).toBeInTheDocument();
    for (const h of ["Wearable", "Category", "Rarity", "Wearables sold"]) expect(screen.getByRole("columnheader", { name: h })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: /^Total Volume/ })).toBeInTheDocument();
    const row = screen.getByText("Item 7").closest("tr")!;
    expect(within(row).getByText("Eyewear")).toBeInTheDocument();
    expect(within(row).getByText("Mythic")).toBeInTheDocument();
    expect(row).toHaveTextContent("420");
    expect(screen.queryByTestId("shop-volume")).toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: "Creators" }));
    expect(await screen.findByRole("columnheader", { name: /^Total Volume of Sales/ })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: /^Unique collectors/ })).toBeInTheDocument();
    expect(await screen.findByText("77")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Collectors" }));
    expect(await screen.findByRole("columnheader", { name: /^Total Spent/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("tab", { name: "Creators" }));
    fireEvent.click(within(screen.getByRole("tablist", { name: "Period" })).getByRole("tab", { name: "All time" }));
    expect(await screen.findByTestId("shop-outage")).toHaveTextContent("right now: our index is still catching up");
  });

  it("says so when a period has no sales, and clears the filters", async () => {
    const { router } = mountShop({
      path: "/shop/rankings#rankings-wearables-week-most_sales",
      who: "web3",
      routes: [
        { method: "GET", path: /^\/v1\/volume\//, reply: () => ({ body: { data: VOLUME } }) },
        { method: "GET", path: /^\/v1\/rankings\//, reply: () => ({ body: { data: [] } }) },
        catalog,
      ],
    });
    expect(await screen.findByText("No results found for these filters")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.getByRole("combobox", { name: /^Rarity/ })).toHaveTextContent("All");
    // The link says the same, so a reload doesn't bring the old sort back.
    expect(screen.getByRole("combobox", { name: /^Sort by/ })).toHaveTextContent("Volume (MANA)");
    expect(router.state.location.hash).toBe("#rankings-wearables-week-most_volume");
  });

  it("says the items could not be loaded when the catalog fails, and loads them again with the same filters", async () => {
    let down = true;
    const flaky: FakeRoute = { ...catalog, reply: (req) => (down ? { status: 500, body: { error: "Internal Server Error" } } : catalog.reply(req)) };
    const { shop } = mountShop({ path: "/shop/rankings#rankings-wearables-month-most_sales", who: "signedOut", routes: [{ method: "GET", path: /^\/v1\/rankings\//, reply: () => ({ body: { data: ITEM_RANKS } }) }, flaky] });
    expect(await screen.findByTestId("shop-error")).toHaveTextContent("We couldn't load rankings.");
    expect(screen.queryByText("No results found for these filters")).toBeNull();
    down = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Item 7")).toBeInTheDocument();
    expect(screen.queryByTestId("shop-error")).toBeNull();
    const asked = shop.requests.filter((r) => r.url.pathname.includes("/v1/rankings/")).map((r) => r.url.pathname + r.url.search);
    expect(asked.at(-1)).toMatch(/\/wearables\/month\?.*sortBy=most_sales/);
    expect(asked.at(-1)).toBe(asked.at(-2));
  });

  it("keeps the empty state for items the catalog answers without", async () => {
    const none: FakeRoute = { ...catalog, reply: () => ({ body: { data: [], total: 0 } }) };
    mountShop({ path: "/shop/rankings", who: "signedOut", routes: [{ method: "GET", path: /^\/v1\/rankings\//, reply: () => ({ body: { data: ITEM_RANKS } }) }, none] });
    expect(await screen.findByText("No results found for these filters")).toBeInTheDocument();
    expect(screen.queryByTestId("shop-error")).toBeNull();
  });

  it("keeps a ranking already on the page when reading it again fails", async () => {
    let down = false;
    const flaky: FakeRoute = { ...catalog, reply: (req) => (down ? { status: 500, body: { error: "Internal Server Error" } } : catalog.reply(req)) };
    const { client } = mountShop({ path: "/shop/rankings", who: "signedOut", routes: [{ method: "GET", path: /^\/v1\/rankings\//, reply: () => ({ body: { data: ITEM_RANKS } }) }, flaky] });
    await screen.findByText("Item 7");
    down = true;
    await act(() => client.refetchQueries({ queryKey: ["rankings"] }));
    expect(client.getQueriesData({ queryKey: ["rankings"] })).toHaveLength(1);
    expect(client.getQueryCache().find({ queryKey: ["rankings"], exact: false })?.state.status).toBe("error");
    expect(screen.getByText("Item 7")).toBeInTheDocument();
    expect(screen.queryByTestId("shop-error")).toBeNull();
  });

  it("filters the items by category and rarity, and sorts them", async () => {
    const { shop } = mountShop({
      path: "/shop/rankings",
      who: "signedOut",
      routes: [{ method: "GET", path: /^\/v1\/rankings\//, reply: () => ({ body: { data: ITEM_RANKS } }) }, catalog],
    });
    await screen.findByText("Item 7");
    const choose = async (filter: RegExp, option: string) => {
      fireEvent.click(screen.getByRole("combobox", { name: filter }));
      fireEvent.click(await screen.findByRole("option", { name: option }));
    };
    await choose(/^Category/, "Eyewear");
    await choose(/^Rarity/, "Mythic");
    await choose(/^Sort by/, "Items (quantity)");
    const asked = () => {
      const { searchParams } = shop.requests.filter((r) => r.url.pathname.includes("/v1/rankings/")).at(-1)!.url;
      return [searchParams.get("category"), searchParams.get("rarity"), searchParams.get("sortBy")];
    };
    await waitFor(() => expect(asked()).toEqual(["eyewear", "mythic", "most_sales"]));
    // Creators have neither a category nor a rarity.
    fireEvent.click(screen.getByRole("tab", { name: "Creators" }));
    expect(screen.queryByRole("combobox", { name: /^Category/ })).toBeNull();
    expect(screen.getByRole("combobox", { name: /^Sort by/ })).toHaveTextContent("Items (quantity)");
  });

  it("keeps a link by day: it is shown as chosen, asked for, and can be left with the keyboard", async () => {
    const { shop, router } = mountShop({
      path: "/shop/rankings#rankings-creators-day-most_sales",
      who: "signedOut",
      routes: [{ method: "GET", path: /^\/v1\/rankings\//, reply: () => ({ body: { data: CREATOR_RANKS } }) }],
    });
    const asked = () => shop.requests.filter((r) => r.url.pathname.includes("/v1/rankings/")).at(-1)!.url.pathname;
    await waitFor(() => expect(asked()).toMatch(/\/creators\/day$/));
    const period = screen.getByRole("tablist", { name: "Period" });
    const day = within(period).getByRole("tab", { name: "1 day" });
    expect(day).toHaveAttribute("aria-selected", "true");
    // The only one of the group in the tab order.
    expect(within(period).getAllByRole("tab").filter((tab) => tab.tabIndex === 0)).toEqual([day]);
    act(() => day.focus());
    fireEvent.keyDown(day, { key: "ArrowRight" });
    expect(within(period).getByRole("tab", { name: "7 days" })).toHaveFocus();
    await waitFor(() => expect(asked()).toMatch(/\/creators\/week$/));
    expect(router.state.location.hash).toBe("#rankings-creators-week-most_sales");
  });

  it("offers no day without such a link", async () => {
    mountShop({ path: "/shop/rankings", who: "signedOut", routes: [{ method: "GET", path: /^\/v1\/rankings\//, reply: () => ({ body: { data: ITEM_RANKS } }) }, catalog] });
    await screen.findByText("Item 7");
    expect(screen.queryByRole("tab", { name: "1 day" })).toBeNull();
  });

  it("keeps the filters when Home chooses the open ranking again, and drops them with another ranking", async () => {
    mountShop({ path: "/shop/rankings", who: "signedOut", routes: [{ method: "GET", path: /^\/v1\/rankings\//, reply: () => ({ body: { data: ITEM_RANKS } }) }, catalog] });
    await screen.findByText("Item 7");
    for (const [filter, option] of [[/^Category/, "Eyewear"], [/^Rarity/, "Mythic"]] as const) {
      fireEvent.click(screen.getByRole("combobox", { name: filter }));
      fireEvent.click(await screen.findByRole("option", { name: option }));
    }
    const wearables = screen.getByRole("tab", { name: "Wearables" });
    act(() => wearables.focus());
    fireEvent.keyDown(wearables, { key: "Home" });
    expect(screen.getByRole("combobox", { name: /^Category/ })).toHaveTextContent("Eyewear");
    expect(screen.getByRole("combobox", { name: /^Rarity/ })).toHaveTextContent("Mythic");
    fireEvent.keyDown(wearables, { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "Emotes" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("combobox", { name: /^Category/ })).toHaveTextContent("All");
    expect(screen.getByRole("combobox", { name: /^Rarity/ })).toHaveTextContent("All");
  });

  it("says what a volume is worth once the rate is known, and nothing for one it can't price", async () => {
    const ranks = [ITEM_RANKS[0]!, { ...ITEM_RANKS[1]!, volume: "not an amount" }];
    const { client } = mountShop({ path: "/shop/rankings", who: "signedOut", routes: [{ method: "GET", path: /^\/v1\/rankings\//, reply: () => ({ body: { data: ranks } }) }, catalog] });
    const row = (await screen.findByText("Item 7")).closest("tr")!;
    expect(row).toHaveTextContent("420");
    expect(row).not.toHaveTextContent("$");
    act(() => client.setQueryData(manaRateQueryOptions().queryKey, { rate: 50_000_000n, decimals: 8 } as never));
    await waitFor(() => expect(row).toHaveTextContent("$210.00"));
    const other = screen.getByText("Item 8").closest("tr")!;
    expect(other).toHaveTextContent("—");
    expect(other).not.toHaveTextContent("$");
  });

  it("names the base rarity, which no filter offers", async () => {
    const base: FakeRoute = { ...catalog, reply: (req) => { const { body } = catalog.reply(req) as { body: { data: object[] } }; return { body: { ...body, data: body.data.map((row) => ({ ...row, rarity: "base" })) } }; } };
    mountShop({ path: "/shop/rankings", who: "signedOut", routes: [{ method: "GET", path: /^\/v1\/rankings\//, reply: () => ({ body: { data: ITEM_RANKS } }) }, base] });
    expect(within((await screen.findByText("Item 7")).closest("tr")!).getByText("Base")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("combobox", { name: /^Rarity/ }));
    expect(await screen.findByRole("option", { name: "Common" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "Base" })).toBeNull();
  });

  it("leaves the address alone when the open period is chosen again", async () => {
    const { router } = mountShop({ path: "/shop/rankings", who: "signedOut", routes: [{ method: "GET", path: /^\/v1\/rankings\//, reply: () => ({ body: { data: ITEM_RANKS } }) }, catalog] });
    await screen.findByText("Item 7");
    const week = screen.getByRole("tab", { name: "7 days" });
    act(() => week.focus());
    fireEvent.keyDown(week, { key: "Home" });
    expect(router.state.location.hash).toBe("");
  });

  it("keeps the name and the volume on a phone, with the rest in a line under the name", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: /max-width: 767px/.test(query), media: query, addEventListener: () => {}, removeEventListener: () => {} }));
    onTestFinished(() => void vi.unstubAllGlobals());
    mountShop({
      path: "/shop/rankings",
      who: "signedOut",
      routes: [{ method: "GET", path: /^\/v1\/rankings\//, reply: () => ({ body: { data: ITEM_RANKS } }) }, catalog],
    });
    const row = (await screen.findByText("Item 7")).closest("tr")!;
    expect(screen.getAllByRole("columnheader")).toHaveLength(2);
    expect(row).toHaveTextContent("Mythic · Eyewear · 42 sold");
  });

  it("reads the #rankings- hash", () => {
    expect(parseRankingsHash("#rankings-creators-month-most_sales")).toEqual({ entity: "creators", timeframe: "month", sortBy: "most_sales" });
    expect(parseRankingsHash("#other")).toBeNull();
  });
});
