// @vitest-environment jsdom
import "../../test-setup";

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useLocation, useNavigate } from "react-router";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { ShopManaHeldContext } from "@dcl/one-ui/apps/shop/capabilities";
import { createShopClient, type ShopClient } from "@shop/api/shop";
import { marketplaceOn } from "../../market/testing-flags";
import { catalogClient, catalogTransport, fixtureHost, COLLECTION, CREATOR, ethereumRow, PRIMARY_WEARABLE, ShopHarness, catalogRow, type CatalogScenario, type SessionKind } from "../fixtures";
import { toCatalogItem } from "@shop/discovery/lib/catalogItem";
import { itemsFilterDefaults, itemsGrid } from "@shop/discovery/lib/itemsGrid";
import { invalidateShopQueries, primeShopQuery } from "@shop/discovery/queryCache";
import { primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import { resetIapModeCache } from "@dcl/one-ui/apps/shop/iap";
import Items from "./Items";
import { useListReports } from "../../market/lib/funnelEvents";

vi.mock("../../market/lib/funnelEvents", async (original) => ({ ...(await original<typeof import("../../market/lib/funnelEvents")>()), useListReports: vi.fn() }));

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
  invalidateShopQueries();
});
// The cards of a page ask for their prices on Ethereum a moment later: a page that is gone must not ask the next test's client.
afterEach(() => {
  cleanup();
  return new Promise((asked) => setTimeout(asked, 20));
});
afterEach(() => vi.unstubAllGlobals());

function Where() {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output data-testid="where">{pathname + search}</output>
      <button type="button" onClick={() => navigate(-1)}>Back</button>
      <button type="button" onClick={() => navigate(1)}>Forward</button>
    </>
  );
}

// `marketplace`: the grid as a web3 session with the Marketplace on sees it, resales mixed in (market/access.tsx).
function items(entry = "/shop/items", opts: { scenario?: CatalogScenario; session?: SessionKind; client?: ShopClient; marketplace?: boolean; paginated?: boolean; manaHeld?: boolean | null } = {}) {
  if (opts.marketplace) onTestFinished(marketplaceOn());
  return render(
    <ShopHarness path="/shop/*" entry={entry} scenario={opts.scenario} session={opts.session ?? (opts.marketplace ? "web3" : undefined)} client={opts.client}>
      <ShopManaHeldContext.Provider value={opts.manaHeld === undefined ? false : opts.manaHeld}>
        <Items paginated={opts.paginated} />
        <Where />
      </ShopManaHeldContext.Provider>
    </ShopHarness>,
  );
}

/** The last read of the grid. Its cards on Ethereum ask for their own prices, by item. */
function lastUrl(client: ShopClient & { calls: { url: string }[] }): URL {
  const catalogue = client.calls.map((c) => new URL(c.url)).filter((u) => u.pathname.includes("/catalog") && !u.searchParams.has("id"));
  return catalogue.at(-1)!;
}

describe("the collectibles grid", () => {
  it("restores a numbered page, pushes page changes and resets the page when filtering", async () => {
    const client = catalogClient("ok", {
      "/v3/catalog/unified": (url: URL) => {
        const skip = Number(url.searchParams.get("skip"));
        return { data: [{ ...PRIMARY_WEARABLE, name: `Item at offset ${skip}` }], total: 120 };
      },
    });
    items("/shop/items?page=2&smart=true&from=shared", { client });
    expect(await screen.findByText("Item at offset 48")).toBeTruthy();
    const pager = screen.getByRole("navigation", { name: "Collectibles pages" });
    expect(within(pager).getByRole("button", { name: "2" })).toHaveAttribute("aria-current", "page");
    fireEvent.click(within(pager).getByRole("button", { name: "3" }));
    expect(await screen.findByText("Item at offset 96")).toBeTruthy();
    expect(screen.getByTestId("where")).toHaveTextContent("page=3");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByText("Item at offset 48")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Forward" }));
    expect(await screen.findByText("Item at offset 96")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove Smart filter" }));
    expect(await screen.findByText("Item at offset 0")).toBeTruthy();
    expect(screen.getByTestId("where")).toHaveTextContent("/shop/items?from=shared");
  });

  it("clears the previous page's freshness notice while the next page is loading", async () => {
    const client = catalogClient("ok", {
      "/v3/catalog/items": (url: URL) => {
        if (Number(url.searchParams.get("skip")) > 0) return new Promise<never>(() => {});
        return { data: [catalogRow(PRIMARY_WEARABLE)], total: 60, freshness: { complete: false, source: "previous index" } };
      },
    });
    items("/shop/items?status=all", { client });
    expect(await screen.findByTestId("index-notice")).toHaveTextContent("previous index");
    fireEvent.click(within(screen.getByRole("navigation", { name: "Collectibles pages" })).getByRole("button", { name: "2" }));
    expect(await screen.findByTestId("browse-count-skeleton")).toBeTruthy();
    expect(screen.queryByTestId("index-notice")).toBeNull();
  });

  it("replaces an out-of-range page with the final available page", async () => {
    const client = catalogClient("ok", {
      "/v3/catalog/unified": (url: URL) => {
        const skip = Number(url.searchParams.get("skip"));
        return { data: skip < 60 ? [{ ...PRIMARY_WEARABLE, name: `Item at offset ${skip}` }] : [], total: 60 };
      },
    });
    items("/shop/items?page=8", { client });
    expect(await screen.findByText("Item at offset 48")).toBeTruthy();
    expect(screen.getByTestId("where")).toHaveTextContent("/shop/items?page=2");
  });

  it("keeps incremental loading for the campaign grid", async () => {
    const client = catalogClient("ok", {
      "/v3/catalog/unified": (url: URL) => {
        const skip = Number(url.searchParams.get("skip"));
        return { data: [{ ...PRIMARY_WEARABLE, itemId: String(skip + 1), name: `Campaign item ${skip + 1}` }], total: 2 };
      },
    });
    items("/shop/events?page=2", { client, paginated: false });
    expect(await screen.findByText("Campaign item 1")).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Collectibles pages" })).toBeNull();
    fireEvent.click(screen.getByTestId("load-more"));
    expect(await screen.findByText("Campaign item 2")).toBeTruthy();
    expect(screen.getByText("Campaign item 1")).toBeTruthy();
    expect(screen.getByTestId("where")).toHaveTextContent("/shop/events?page=2");
  });

  it("filters by network from Advanced filters, and its chip clears it", async () => {
    const client = catalogClient();
    items("/shop/items", { client });
    await screen.findAllByTestId("card");
    const section = screen.getByRole("button", { name: "Advanced filters" });
    expect(section).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(section);
    const pick = (name: string) => fireEvent.click(within(screen.getByRole("radiogroup", { name: "Network" })).getByRole("radio", { name }));
    pick("Ethereum");
    await waitFor(() => expect(lastUrl(client).pathname).toContain("/v3/catalog/items"));
    expect(lastUrl(client).searchParams.get("network")).toBe("ETHEREUM");
    expect(screen.getByTestId("where")).toHaveTextContent("/shop/items?network=ethereum");
    pick("Polygon");
    await waitFor(() => expect(lastUrl(client).pathname).toContain("/v3/catalog/unified"));
    expect(lastUrl(client).searchParams.get("network")).toBe("MATIC");
    fireEvent.click(screen.getByRole("button", { name: "Remove Polygon filter" }));
    await waitFor(() => expect(screen.getByTestId("where").textContent).not.toContain("network"));
    expect(within(screen.getByRole("radiogroup", { name: "Network" })).getByRole("radio", { name: "All Networks" })).toBeChecked();
  });

  it("goes back to On Sale when Clear all removes Ethereum", async () => {
    const client = catalogClient();
    items("/shop/items?network=ethereum", { client });
    await screen.findAllByTestId("card");
    expect(lastUrl(client).pathname).toContain("/v3/catalog/items");
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    await waitFor(() => expect(lastUrl(client).pathname).toContain("/v3/catalog/unified"));
    expect(lastUrl(client).searchParams.get("network")).toBeNull();
    expect(screen.getByTestId("where").textContent).not.toMatch(/network|status/);
  });

  it("keeps All, picked by hand on Ethereum, when the network changes, until Clear all", async () => {
    const client = catalogClient();
    items("/shop/items?network=ethereum", { client });
    await screen.findAllByTestId("card");
    const pick = (group: string, name: string) => fireEvent.click(within(screen.getByRole("radiogroup", { name: group })).getByRole("radio", { name }));
    fireEvent.click(screen.getByRole("button", { name: "Advanced filters" }));
    pick("Status", "Not for Sale");
    await waitFor(() => expect(lastUrl(client).searchParams.get("isOnSale")).toBe("false"));
    pick("Status", "All");
    pick("Network", "Polygon");
    await waitFor(() => expect(lastUrl(client).searchParams.get("network")).toBe("MATIC"));
    expect(lastUrl(client).pathname).toContain("/v3/catalog/items");
    expect(lastUrl(client).searchParams.get("isOnSale")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    await waitFor(() => expect(lastUrl(client).pathname).toContain("/v3/catalog/unified"));
    expect(screen.getByTestId("where").textContent).not.toMatch(/network|status/);
  });

  it("explains an empty On Sale grid on Ethereum and shows every item from it", async () => {
    const client = catalogClient("ok", { "/v3/catalog/unified": { data: [], total: 0 } });
    items("/shop/items?network=ethereum&status=on_sale", { client });
    const empty = await screen.findByTestId("browse-empty");
    expect(empty).toHaveTextContent("On Sale doesn't include items resold by their owners on Ethereum.");
    fireEvent.click(within(empty).getByRole("button", { name: "Show all items" }));
    expect(await screen.findAllByTestId("card")).not.toHaveLength(0);
    expect(lastUrl(client).pathname).toContain("/v3/catalog/items");
    expect(lastUrl(client).searchParams.get("network")).toBe("ETHEREUM");
  });

  describe("Ethereum, for who sees its resales", () => {
    const resold = () => catalogClient("ok", { "/v2/catalog": { data: [ethereumRow("15", "Pumpkin Mouth", 60)], total: 1 } });
    const pick = (group: string, name: string) => fireEvent.click(within(screen.getByRole("radiogroup", { name: group })).getByRole("radio", { name }));
    /** Under All each card reads its own price, after the grid: its read fails a moment later than the grid's. */
    const saysNoPrice = () => waitFor(() => expect([screen.queryByTestId("card-price"), screen.queryByTestId("card-nfs")]).toEqual([null, null]));

    it.each(["signedOut", "web3"] as const)("lists what is on sale there with what the cheapest copy costs (%s)", async (session) => {
      const client = resold();
      items("/shop/items?network=ethereum", { client, marketplace: true, session });
      const shown = await screen.findByTestId("card");
      expect(within(shown).getByTestId("card-price")).toHaveTextContent("60 MANA");
      expect(within(shown).queryByTestId("card-cart")).toBeNull();
      expect(within(shown).getByTestId("card-view")).toBeTruthy();
      expect(lastUrl(client).pathname).toBe("/shop-api/v2/catalog");
      expect(lastUrl(client).searchParams.get("isOnSale")).toBe("true");
      // The rows say their price: no card asks for it again, and no other catalogue was read.
      expect(client.calls.filter((c) => c.url.includes("/catalog"))).toHaveLength(1);
    });

    it.each([
      ["60 MANA", 60, "card-price"],
      ["Not for Sale", null, "card-nfs"],
    ])("keeps the items but no longer says %s when reading them again fails, until a retry answers", async (said, mana, testId) => {
      let down = false;
      const client = catalogClient("ok", { "/v2/catalog": () => (down ? Promise.reject(new Error("down")) : { data: [ethereumRow("15", "Pumpkin Mouth", mana)], total: 1 }) });
      items("/shop/items?network=ethereum&status=all", { client, marketplace: true });
      expect(await screen.findByTestId(testId)).toHaveTextContent(said);
      fireEvent.click(screen.getByRole("button", { name: "Advanced filters" }));
      pick("Network", "Polygon");
      await waitFor(() => expect(lastUrl(client).searchParams.get("network")).not.toBe("ETHEREUM"));
      vi.setSystemTime(Date.now() + 31_000);
      down = true;
      pick("Network", "Ethereum");
      const failed = await screen.findByTestId("browse-error");
      expect(screen.getByTestId("card")).toHaveTextContent("Pumpkin Mouth");
      await saysNoPrice();
      down = false;
      fireEvent.click(within(failed).getByRole("button", { name: "Try again" }));
      expect(await screen.findByTestId(testId)).toHaveTextContent(said);
      expect(screen.queryByTestId("browse-error")).toBeNull();
    });

    it.each([
      ["60 MANA", 60, "card-price"],
      ["Not for Sale", null, "card-nfs"],
    ])("still doesn't say %s back on Ethereum after that, until the items are read", async (said, mana, testId) => {
      const row = { data: [ethereumRow("15", "Pumpkin Mouth", mana)], total: 1 };
      let read: () => unknown = () => row;
      const client = catalogClient("ok", { "/v2/catalog": () => read() });
      items("/shop/items?network=ethereum&status=all", { client, marketplace: true });
      expect(await screen.findByTestId(testId)).toHaveTextContent(said);
      fireEvent.click(screen.getByRole("button", { name: "Advanced filters" }));
      const leave = async () => {
        pick("Network", "Polygon");
        await waitFor(() => expect(lastUrl(client).searchParams.get("network")).not.toBe("ETHEREUM"));
      };
      await leave();
      vi.setSystemTime(Date.now() + 31_000);
      read = () => Promise.reject(new Error("down"));
      pick("Network", "Ethereum");
      await screen.findByTestId("browse-error");
      await saysNoPrice();
      vi.setSystemTime(Date.now() + 31_000);
      await leave();
      let answer = () => {};
      const held = new Promise((resolve) => (answer = () => resolve(row)));
      read = () => held;
      pick("Network", "Ethereum");
      await waitFor(() => expect(lastUrl(client).searchParams.get("network")).toBe("ETHEREUM"));
      expect(await screen.findByText("Pumpkin Mouth")).toBeInTheDocument();
      expect([screen.queryByTestId("card-price"), screen.queryByTestId("card-nfs"), screen.queryByTestId("browse-error")]).toEqual([null, null, null]);
      answer();
      expect(await screen.findByTestId(testId)).toHaveTextContent(said);
    });

    it("asks for what each costs under All, where the list can leave a listing out", async () => {
      const rows = (mana: number | null) => ({ data: [ethereumRow("15", "Pumpkin Mouth", mana)], total: 1 });
      const client = catalogClient("ok", { "/v2/catalog": (url: URL) => rows(url.searchParams.has("id") ? 60 : null) });
      items("/shop/items?network=ethereum&status=all", { client, marketplace: true });
      expect(await screen.findByTestId("card")).toHaveTextContent("Pumpkin Mouth");
      expect(screen.queryByTestId("card-nfs")).toBeNull();
      expect(await screen.findByTestId("card-price")).toHaveTextContent("60 MANA");
      expect(client.calls.filter((c) => new URL(c.url).searchParams.has("id"))).toHaveLength(1);
    });

    it("takes no range before it knows what it is in, and drops none when the network changes", async () => {
      // An email account whose MANA isn't read yet.
      items("/shop/items?network=ethereum&priceMin=50", { client: resold(), marketplace: true, session: "web2", manaHeld: null });
      expect(screen.queryByRole("button", { name: "Price" })).toBeNull();
      expect(screen.queryByRole("spinbutton")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Advanced filters" }));
      pick("Network", "Polygon");
      expect(await screen.findByRole("spinbutton", { name: "Minimum price in Credits" })).toHaveValue(50);
      expect(screen.getByTestId("where")).toHaveTextContent("priceMin=50");
    });

    it("asks for the range in MANA, and drops it when the network's money changes", async () => {
      const client = resold();
      items("/shop/items?network=ethereum&manaMin=50", { client, marketplace: true });
      await screen.findByTestId("card");
      expect(lastUrl(client).searchParams.get("minPrice")).toBe("50");
      fireEvent.click(screen.getByRole("button", { name: "Price" }));
      expect(screen.getByRole("spinbutton", { name: "Minimum price in MANA" })).toHaveValue(50);
      fireEvent.click(screen.getByRole("button", { name: "Advanced filters" }));
      pick("Network", "Polygon");
      await waitFor(() => expect(lastUrl(client).pathname).toContain("/v3/catalog/unified"));
      expect(screen.getByTestId("where").textContent).not.toMatch(/priceMin|manaMin/);
      expect(screen.getByRole("spinbutton", { name: "Minimum price in Credits" })).toHaveValue(null);
    });

    it("drops the range as Deals moves the grid to Credits, and again as it comes back to MANA", async () => {
      const client = resold();
      items("/shop/items?network=ethereum&manaMin=50", { client, marketplace: true });
      act(() => primeRemoteFlags({ "dapps-shop-marketplace-features": true, "dapps-shop-creator-sales": true }));
      const where = () => screen.getByTestId("where").textContent;
      const turn = (deals: boolean) => fireEvent.click(deals ? screen.getByRole("switch", { name: "Deals" }) : screen.getByRole("button", { name: "Remove Deals filter" }));
      const setMinimum = (value: string) => {
        const field = screen.getByRole("spinbutton", { name: /^Minimum price/ });
        fireEvent.change(field, { target: { value } });
        fireEvent.blur(field);
      };
      await screen.findByTestId("card");
      turn(true);
      await waitFor(() => expect(lastUrl(client).searchParams.get("discounted")).toBe("true"));
      expect(where()).not.toMatch(/priceMin|manaMin/);
      setMinimum("20");
      await waitFor(() => expect(where()).toContain("priceMin=20"));
      turn(false);
      await waitFor(() => expect(where()).not.toContain("priceMin"));
      expect(where()).toContain("network=ethereum");
      expect(lastUrl(client).searchParams.get("minPrice")).toBeNull();
    });

    // The same link, opened by who sees the resales there and by who doesn't.
    describe.each([
      { reader: "an account that sees the resales", over: { session: "web3" as const }, route: "/shop-api/v2/catalog", unit: "MANA", bounds: ["minPrice", "maxPrice"], own: ["manaMin", "manaMax"], other: ["priceMin", "priceMax"] },
      { reader: "an account that doesn't", over: { session: "web2" as const, manaHeld: false }, route: "/shop-api/v3/catalog/items", unit: "Credits", bounds: ["minPriceCredits", "maxPriceCredits"], own: ["priceMin", "priceMax"], other: ["manaMin", "manaMax"] },
    ])("a range in a link, for $reader", ({ over, route, unit, bounds, own, other }) => {
      const open = (query: string) => {
        const client = resold();
        items(`/shop/items?network=ethereum&status=all&${query}`, { client, marketplace: true, ...over });
        return client;
      };
      const reads = (client: ReturnType<typeof resold>) => client.calls.map((c) => new URL(c.url)).filter((u) => /v2\/catalog$|v3\/catalog\/(items|unified)$/.test(u.pathname) && u.searchParams.has("sortBy"));
      const box = (end: "Minimum" | "Maximum") => screen.getByRole("spinbutton", { name: `${end} price in ${unit}` });

      it(`is asked for when it is in ${unit}`, async () => {
        const client = open(`${own[0]}=50&${own[1]}=80`);
        await screen.findAllByTestId("card");
        expect(reads(client).map((u) => [u.pathname, ...bounds.map((bound) => u.searchParams.get(bound))])).toEqual([[route, "50", "80"]]);
        fireEvent.click(screen.getByRole("button", { name: "Price" }));
        expect([box("Minimum"), box("Maximum")].map((field) => (field as HTMLInputElement).value)).toEqual(["50", "80"]);
        fireEvent.click(screen.getByRole("button", { name: "Remove Price filter" }));
        await waitFor(() => expect(screen.getByTestId("where").textContent).not.toMatch(/Min|Max/));
      });

      it("is left out before anything is read when it isn't, and one typed then is", async () => {
        const client = open(`${other[0]}=50&${other[1]}=80`);
        await screen.findAllByTestId("card");
        expect(reads(client).map((u) => [u.pathname, ...bounds.map((bound) => u.searchParams.get(bound))])).toEqual([[route, null, null]]);
        expect(screen.queryByRole("button", { name: "Remove Price filter" })).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "Price" }));
        expect([box("Minimum"), box("Maximum")].map((field) => (field as HTMLInputElement).value)).toEqual(["", ""]);
        fireEvent.change(box("Maximum"), { target: { value: "20" } });
        await waitFor(() => expect(bounds.map((bound) => reads(client).at(-1)!.searchParams.get(bound))).toEqual([null, "20"]));
        fireEvent.change(box("Minimum"), { target: { value: "10" } });
        await waitFor(() => expect(bounds.map((bound) => reads(client).at(-1)!.searchParams.get(bound))).toEqual(["10", "20"]));
        expect(screen.getByTestId("where")).toHaveTextContent(new RegExp(`${own[1]}=20&${own[0]}=10`));
      });
    });

    it("keeps a range between two networks priced in Credits", async () => {
      const client = resold();
      items("/shop/items?priceMin=50", { client, marketplace: true });
      await screen.findAllByTestId("card");
      fireEvent.click(screen.getByRole("button", { name: "Advanced filters" }));
      pick("Network", "Polygon");
      await waitFor(() => expect(lastUrl(client).searchParams.get("network")).toBe("MATIC"));
      expect(screen.getByTestId("where")).toHaveTextContent("priceMin=50");
    });

    it("offers no network among emotes, ignores the one picked, and drops its range in MANA both ways", async () => {
      const client = resold();
      items("/shop/items?category=wearable&network=ethereum&manaMin=50", { client, marketplace: true });
      const where = () => screen.getByTestId("where").textContent;
      await screen.findByTestId("card");
      expect(screen.getByRole("button", { name: "Advanced filters" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Emotes" }));
      await waitFor(() => expect(lastUrl(client).pathname).toContain("/v3/catalog/unified"));
      expect(lastUrl(client).searchParams.get("category")).toBe("emote");
      for (const param of ["network", "minPriceCredits", "minPrice"]) expect(lastUrl(client).searchParams.has(param), param).toBe(false);
      expect(where()).not.toMatch(/priceMin|manaMin/);
      expect(screen.queryByRole("button", { name: "Advanced filters" })).toBeNull();
      expect(screen.queryByRole("radiogroup", { name: "Network" })).toBeNull();
      expect(screen.queryByRole("button", { name: /Remove Ethereum/ })).toBeNull();
      expect(await screen.findAllByTestId("card")).not.toHaveLength(0);
      fireEvent.change(screen.getByRole("spinbutton", { name: "Minimum price in Credits" }), { target: { value: "20" } });
      await waitFor(() => expect(where()).toContain("priceMin=20"));
      fireEvent.click(screen.getByRole("button", { name: "Wearables" }));
      await waitFor(() => expect(lastUrl(client).pathname).toBe("/shop-api/v2/catalog"));
      expect(where()).not.toMatch(/priceMin|manaMin/);
      expect(lastUrl(client).searchParams.has("minPrice")).toBe(false);
    });

    it("keeps a range in Credits between emotes and wearables", async () => {
      const client = resold();
      items("/shop/items?category=wearable&priceMin=50", { client, marketplace: true });
      await screen.findAllByTestId("card");
      fireEvent.click(screen.getByRole("button", { name: "Emotes" }));
      await waitFor(() => expect(lastUrl(client).searchParams.get("category")).toBe("emote"));
      expect(screen.getByTestId("where")).toHaveTextContent("priceMin=50");
    });

    it("reads the emotes not for sale once, by name too", async () => {
      const client = resold();
      items("/shop/items?category=emote&status=not_for_sale&sort=name", { client, marketplace: true });
      await screen.findAllByTestId("card");
      const reads = client.calls.map((c) => new URL(c.url)).filter((u) => /catalog\/(items|unified)$|v2\/catalog$/.test(u.pathname) && u.searchParams.has("sortBy"));
      expect(reads.map((u) => [u.pathname, u.searchParams.get("isOnSale"), u.searchParams.get("sortBy")])).toEqual([["/shop-api/v3/catalog/items", "false", "name"]]);
    });

    it("keeps what an account without MANA had: every item, with no resale price", async () => {
      const client = catalogClient("ok", { "/v3/catalog/items": { data: [ethereumRow("15", "Pumpkin Mouth", null)], total: 1 } });
      items("/shop/items?network=ethereum", { client, marketplace: true, session: "web2", manaHeld: false });
      expect(within(await screen.findByTestId("card")).getByTestId("card-nfs")).toBeTruthy();
      expect(client.calls.filter((c) => c.url.includes("/v2/catalog"))).toEqual([]);
      expect(lastUrl(client).searchParams.get("isOnSale")).toBeNull();
    });

    it("leaves an item whose copy is on sale out of Not for Sale on every network, and out of its count", async () => {
      const client = catalogClient("ok", {
        "/v3/catalog/items": { data: [catalogRow({ ...PRIMARY_WEARABLE, name: "Polygon Hat" }, false)], total: 1 },
        "/v2/catalog": (url: URL) => ({ data: url.searchParams.get("isOnSale") === "false" ? [ethereumRow("16", "Nobody's Hat", null)] : [ethereumRow("15", "Pumpkin Mouth", 80)], total: 1 }),
      });
      items("/shop/items?status=not_for_sale", { client, marketplace: true });
      const cards = await screen.findAllByTestId("card");
      expect(cards.map((card) => within(card).getByTestId("card-link").textContent)).toEqual(["Polygon Hat", "Nobody's Hat"]);
      expect(screen.getAllByTestId("card-nfs")).toHaveLength(2);
      expect(screen.getByTestId("browse-count")).toHaveTextContent("2");
      fireEvent.click(screen.getByRole("combobox", { name: "Sort by" }));
      expect(within(screen.getByTestId("sort-select")).getAllByRole("option").map((o) => o.textContent)).toEqual(["Newest"]);
    });

    it.each(["", "&status=not_for_sale"])("reads what is resold on Ethereum for an email account that holds MANA (%s)", async (query) => {
      const client = resold();
      items(`/shop/items?network=ethereum${query}`, { client, marketplace: true, session: "web2", manaHeld: true });
      await screen.findAllByTestId("card");
      expect(lastUrl(client).pathname).toBe("/shop-api/v2/catalog");
    });

    it("keeps that list as it was for an account that doesn't see resales", async () => {
      const client = catalogClient("ok", { "/v3/catalog/items": { data: [ethereumRow("15", "Pumpkin Mouth", null)], total: 1 } });
      items("/shop/items?status=not_for_sale", { client, marketplace: true, session: "web2", manaHeld: false });
      expect(within(await screen.findByTestId("card")).getByTestId("card-nfs")).toBeTruthy();
      expect(client.calls.map((c) => new URL(c.url)).filter((u) => u.pathname.includes("/catalog")).map((u) => [u.pathname, u.searchParams.get("network")])).toEqual([["/shop-api/v3/catalog/items", null]]);
    });

    it.each(["?network=ethereum", "?status=not_for_sale"])("waits for the account before it reads or says that nothing is on sale (%s)", async (query) => {
      const client = resold();
      // A managed account's MANA isn't read yet: whether it sees resales is unknown.
      items(`/shop/items${query}`, { client, marketplace: true, session: "web2", manaHeld: null });
      await act(async () => new Promise((r) => setTimeout(r, 50)));
      expect(screen.getAllByTestId("skeleton-card").length).toBeGreaterThan(0);
      expect(screen.queryByTestId("browse-empty")).toBeNull();
      expect(client.calls.filter((c) => c.url.includes("/catalog"))).toEqual([]);
    });
  });

  it("loading: skeleton cards and a count shimmer, never zero", () => {
    items("/shop/items", { scenario: "loading" });
    expect(screen.getAllByTestId("skeleton-card").length).toBe(15);
    expect(screen.getByTestId("browse-count-skeleton")).toBeTruthy();
  });

  it("On Sale reads the item-unified feed, one card per item, priced under the rule", async () => {
    const client = catalogClient();
    items("/shop/items", { client, marketplace: true });
    const grid = await screen.findByTestId("grid");
    const cards = await within(grid).findAllByTestId("card");
    expect(cards).toHaveLength(5);
    expect(lastUrl(client).pathname).toBe("/shop-api/v3/catalog/unified");
    expect(lastUrl(client).searchParams.get("groupBy")).toBe("item");
    const byName = (name: string) => cards.filter((c) => within(c).queryByText(name));
    expect(within(byName("Unpriced Cape")[0]!).getByTestId("card-price-unavailable")).toHaveTextContent("Credits price unavailable");
    const resale = byName("Nacho Hat").find((c) => within(c).queryByTestId("card-resale"))!;
    expect(resale.textContent).not.toMatch(/Credit/);
    // On Ethereum, where nothing sells it new, whatever its row says.
    const boots = byName("Genesis Boots")[0]!;
    await waitFor(() => expect(boots).toHaveTextContent("Not for Sale"));
    expect(within(boots).queryByTestId("card-price")).toBeNull();
    expect(screen.getByTestId("browse-count")).toHaveTextContent("5 Items");
  });

  it("a mirror still on its first pass says the list may be incomplete, not sold out", async () => {
    const client = catalogClient("ok", { "/v1/trades-mirror": { ok: true, data: { enabled: true, completedAt: null, inProgress: true } } });
    items("/shop/items", { client });
    expect(await screen.findByTestId("index-notice")).toHaveTextContent("still being indexed (tradesMirror)");
  });

  it("a card links to the item or token page, never confusing the two", async () => {
    items("/shop/items", { marketplace: true });
    const cards = await screen.findAllByTestId("card");
    const hrefs = cards.map((c) => within(c).getByTestId("card-link").getAttribute("href"));
    expect(hrefs).toContain("/shop/item/0x000000000000000000000000000000000000c011/7");
    expect(hrefs).toContain("/shop/token/0x000000000000000000000000000000000000c011/42");
  });

  it("a search defaults to every item (the catalogue feed) sorted by relevance", async () => {
    const client = catalogClient();
    items("/shop/items?q=hat", { client });
    await screen.findAllByTestId("card");
    const url = lastUrl(client);
    expect(url.pathname).toBe("/shop-api/v3/catalog/items");
    expect(url.searchParams.get("search")).toBe("hat");
    expect(url.searchParams.get("sortBy")).toBe("relevance");
    expect(screen.getByTestId("browse-count")).toHaveTextContent("for “hat”");
  });

  it("filters and sort live in the URL, and a chip removes its own filter", async () => {
    const client = catalogClient();
    items("/shop/items?rarities=epic&smart=true", { client });
    await screen.findAllByTestId("card");
    expect(lastUrl(client).searchParams.get("rarity")).toBe("epic");
    expect(lastUrl(client).searchParams.get("isSmart")).toBe("true");
    fireEvent.click(screen.getByRole("combobox", { name: "Sort by" }));
    fireEvent.click(within(screen.getByTestId("sort-select")).getByRole("option", { name: /cheapest/i }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("sort=price-asc"));
    await waitFor(() => expect(lastUrl(client).searchParams.get("sortBy")).toBe("cheapest"));
    fireEvent.click(screen.getByRole("button", { name: "Remove Smart filter" }));
    await waitFor(() => expect(screen.getByTestId("where").textContent).not.toContain("smart"));
  });

  it("keeps an older server result visible while the wallet resolves on hydration", () => {
    onTestFinished(marketplaceOn());
    const host = { ...fixtureHost("signedOut"), resolving: true };
    const client = catalogClient();
    const view = render(<ShopHarness entry="/shop/items" host={host} client={client}>{null}</ShopHarness>);

    const { key } = itemsGrid(itemsFilterDefaults("", false), "", false);
    const wearable = toCatalogItem(catalogRow(PRIMARY_WEARABLE));
    primeShopQuery(key!, { items: [wearable], total: 1, meta: { freshness: null } }, Date.now() - 60_000);
    view.rerender(<ShopHarness entry="/shop/items" host={host} client={client}><Items /></ShopHarness>);

    expect(screen.getByTestId("card")).toHaveTextContent(wearable.name);
    expect(screen.queryByTestId("skeleton-card")).toBeNull();
  });

  it.each(["signedOut", "web3"] as const)("waits for the wallet before requesting the %s listings on a cold navigation", async (session) => {
    onTestFinished(marketplaceOn());
    const client = catalogClient();
    const page = (resolving: boolean) => (
      <ShopHarness path="/shop/*" entry="/shop/items?rarities=epic" client={client}>
        <ShopWalletProvider host={{ ...fixtureHost(resolving ? "signedOut" : session), resolving }}>
          <Items />
        </ShopWalletProvider>
      </ShopHarness>
    );
    const view = render(page(true));
    expect(screen.getByTestId("browse-count-skeleton")).toBeTruthy();
    expect(client.calls.filter((call) => call.url.includes("/catalog/unified"))).toHaveLength(0);

    view.rerender(page(false));
    await screen.findAllByTestId("card");
    const reads = client.calls.filter((call) => call.url.includes("/catalog/unified"));
    expect(reads).toHaveLength(1);
    const filters = new URL(reads[0]!.url).searchParams;
    expect(filters.get("rarity")).toBe("epic");
    expect(filters.get("listingType")).toBe(session === "web3" ? null : "primary");
  });

  it("offers a retry for a timed-out catalogue without showing the database diagnostic", async () => {
    const fixture = catalogTransport();
    let timedOut = true;
    const client = createShopClient({
      base: "http://shop.test",
      mode: "canonical",
      signer: null,
      transport: async (request) => {
        if (timedOut && request.url.includes("/catalog/unified")) {
          return { status: 503, body: JSON.stringify({ error: "Service Unavailable", message: "the read ran past its 10 s statement bound: narrow the filters or the page window" }) };
        }
        return fixture(request);
      },
    });
    items("/shop/items", { client });
    const notice = await screen.findByTestId("index-notice");
    expect(notice).toHaveTextContent("Collectibles is temporarily unavailable.");
    expect(notice).not.toHaveTextContent(/statement bound|page window/);
    timedOut = false;
    fireEvent.click(within(notice).getByRole("button", { name: /try again/i }));
    expect((await screen.findAllByTestId("card")).length).toBeGreaterThan(0);
    expect(screen.queryByTestId("index-notice")).toBeNull();
  });

  it("narrows by type with the design's SMART switch, after the sections, and offers no creators or collection search", async () => {
    const client = catalogClient();
    items("/shop/items", { client });
    await screen.findAllByTestId("card");
    const smart = screen.getByRole("switch", { name: /smart/i });
    expect(smart).not.toBeChecked();
    expect(screen.queryByRole("checkbox", { name: /smart/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /filter by type/i })).toBeNull();
    fireEvent.click(smart);
    await waitFor(() => expect(lastUrl(client).searchParams.get("isSmart")).toBe("true"));
    expect(screen.getByRole("switch", { name: /smart/i })).toBeChecked();
    const status = screen.getByRole("button", { name: /^status/i });
    expect(status.compareDocumentPosition(smart) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: "Creators" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Collection" })).toBeNull();
  });

  it("lists the categories under Shop All, closes the browsed one pressed, keeping it, and Shop All pressed shows every category", async () => {
    items("/shop/items?category=wearable");
    await screen.findAllByTestId("card");
    // The design's Shop All: always open, with no chevron.
    const shopAll = screen.getByRole("button", { name: "Shop All" });
    expect(shopAll).not.toHaveAttribute("aria-expanded");
    expect(shopAll).toHaveAttribute("aria-pressed", "false");
    // Without the Marketplace the LAND page sends the visitor to the Overview: no Lands row leads there.
    expect(screen.queryByRole("link", { name: "Lands" })).toBeNull();
    const wearables = screen.getByRole("button", { name: "Wearables" });
    expect(wearables).toHaveAttribute("aria-pressed", "true");
    expect(wearables).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(wearables);
    expect(wearables).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByTestId("where").textContent).toContain("category=wearable");
    fireEvent.click(shopAll);
    await waitFor(() => expect(screen.getByTestId("where").textContent).not.toContain("category=wearable"));
    expect(screen.getByRole("button", { name: "Shop All" })).toHaveAttribute("aria-pressed", "true");
  });

  it("the browsed category pressed with a sub-category picked closes and opens again, keeping both", async () => {
    items("/shop/items?category=wearable&subCategory=Hat");
    await screen.findAllByTestId("card");
    const wearables = screen.getByRole("button", { name: "Wearables" });
    // The picked row's groups open as the page loads: Hat sits in Accessories.
    expect(screen.getByRole("button", { name: "Accessories" })).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(wearables);
    expect(wearables).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(wearables);
    expect(wearables).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("where").textContent).toContain("category=wearable");
    expect(screen.getByTestId("where").textContent).toContain("subCategory=Hat");
    expect(screen.getByRole("button", { name: "Hat" })).toHaveAttribute("aria-pressed", "true");
  });

  it("keeps the Lands row for signed-in visitors, as the Shop's LAND tab", async () => {
    onTestFinished(marketplaceOn());
    items("/shop/items", { session: "signedOut" });
    await screen.findAllByTestId("card");
    expect(screen.queryByRole("link", { name: "Lands" })).toBeNull();
  });

  it("offers the Lands row with the Marketplace, and not in the app's web view, as the Shop's LAND tab", async () => {
    const view = items("/shop/items", { marketplace: true });
    await screen.findAllByTestId("card");
    expect(await screen.findByRole("link", { name: "Lands" })).toHaveAttribute("href", "/shop/lands");
    view.unmount();
    window.history.replaceState({}, "", "/?view=mobile-iap");
    resetIapModeCache();
    onTestFinished(() => {
      window.history.replaceState({}, "", "/");
      resetIapModeCache();
    });
    items("/shop/items", { marketplace: true });
    await screen.findAllByTestId("card");
    expect(screen.queryByRole("link", { name: "Lands" })).toBeNull();
  });

  it("starts the Marketplace's filters folded, and opens one already in use", async () => {
    const head = (name: RegExp) => screen.getAllByRole("button").find((b) => name.test(b.textContent ?? ""))!;
    const view = items("/shop/items?category=wearable", { marketplace: true });
    await screen.findAllByTestId("card");
    expect(head(/^Body shape/)).toHaveAttribute("aria-expanded", "false");
    expect(head(/^Price/)).toHaveAttribute("aria-expanded", "true");
    view.unmount();

    items(`/shop/items?category=wearable&bodyShape=female&creators=${CREATOR}`, { marketplace: true });
    await screen.findAllByTestId("card");
    expect(head(/^Body shape/)).toHaveAttribute("aria-expanded", "true");
  });

  it("while a filter's results load, holds as many skeletons as cards were showing, not one", async () => {
    const transport = catalogTransport();
    let hold = false;
    const slow = Object.assign((req: Parameters<typeof transport>[0]) => (hold && req.url.includes("/catalog/") ? new Promise<never>(() => {}) : transport(req)), { calls: transport.calls });
    const client = Object.assign(createShopClient({ base: "http://shop.test", mode: "canonical", transport: slow, signer: null }), { calls: transport.calls });
    items("/shop/items", { client });
    const before = (await screen.findAllByTestId("card")).length;
    expect(before).toBeGreaterThan(1);
    hold = true;
    fireEvent.click(screen.getByRole("combobox", { name: "Sort by" }));
    fireEvent.click(within(screen.getByTestId("sort-select")).getByRole("option", { name: /cheapest/i }));
    await waitFor(() => expect(screen.getAllByTestId("skeleton-card")).toHaveLength(before));
  });

  it("offers no Smart switch among emotes and ignores a link's, which comes back with the wearables", async () => {
    const client = catalogClient();
    items("/shop/items?category=emote&network=ethereum&smart=true", { client, marketplace: true });
    await waitFor(() => expect(lastUrl(client)?.searchParams.get("category")).toBe("emote"));
    expect(lastUrl(client).searchParams.has("isWearableSmart")).toBe(false);
    expect(screen.queryByRole("switch", { name: /smart/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Remove .*smart/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Wearables" }));
    await waitFor(() => expect(lastUrl(client).searchParams.get("isWearableSmart")).toBe("true"));
    expect(lastUrl(client).searchParams.get("category")).toBe("wearable");
    expect(screen.getByRole("switch", { name: /smart/i })).toBeChecked();
  });

  it("Not for Sale reads the catalogue as view cards with no purchase", async () => {
    const client = catalogClient();
    items("/shop/items?status=not_for_sale&priceMin=5", { client });
    const cards = await screen.findAllByTestId("card");
    expect(lastUrl(client).searchParams.get("isOnSale")).toBe("false");
    // Nothing not for sale has a price: no range control, none sent, no chip.
    expect(screen.queryAllByRole("slider")).toHaveLength(0);
    expect(lastUrl(client).searchParams.has("minPriceCredits")).toBe(false);
    expect(screen.queryByRole("button", { name: "Remove Price filter" })).toBeNull();
    for (const card of cards) {
      expect(card.dataset.mode).toBe("view");
      expect(within(card).queryByTestId("card-cart")).toBeNull();
    }
  });

  it("combines body shape and rarity on both feeds and restores them from the URL", async () => {
    const client = catalogClient();
    items("/shop/items?rarities=rare&bodyShape=female", { client });
    await screen.findAllByTestId("card");
    expect(within(screen.getByRole("radiogroup", { name: "Body shape" })).getByRole("radio", { name: "Female" })).toBeChecked();
    expect(lastUrl(client).searchParams.get("rarity")).toBe("rare");
    expect(lastUrl(client).searchParams.get("wearableGender")).toBe("female");
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Status" })).getByRole("radio", { name: /^All$/ }));
    await waitFor(() => expect(lastUrl(client).pathname).toBe("/shop-api/v3/catalog/items"));
    expect(lastUrl(client).searchParams.get("rarity")).toBe("rare");
    expect(lastUrl(client).searchParams.get("wearableGender")).toBe("female");
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Body shape" })).getByRole("radio", { name: "Unisex" }));
    await waitFor(() => expect(lastUrl(client).searchParams.get("wearableGender")).toBe("unisex"));
    expect(screen.getByTestId("where")).toHaveTextContent("bodyShape=unisex");
  });

  it("offers the emote attributes only while browsing emotes", async () => {
    items("/shop/items?category=wearable");
    await screen.findAllByTestId("card");
    expect(screen.queryByRole("radiogroup", { name: "Play mode" })).toBeNull();
    expect(screen.queryByRole("switch", { name: "With sound" })).toBeNull();
    expect(screen.queryByRole("switch", { name: "With props" })).toBeNull();
  });

  it("sends the emote attributes on both feeds, restores them from the URL, and a chip removes one", async () => {
    const client = catalogClient();
    items("/shop/items?category=emote&emotePlayMode=loop&emoteSound=true", { client });
    await waitFor(() => expect(lastUrl(client).searchParams.get("emotePlayMode")).toBe("loop"));
    expect(lastUrl(client).pathname).toBe("/shop-api/v3/catalog/unified");
    expect(lastUrl(client).searchParams.get("emoteHasSound")).toBe("true");
    expect(within(screen.getByRole("radiogroup", { name: "Play mode" })).getByRole("radio", { name: "Loop" })).toBeChecked();
    fireEvent.click(screen.getByRole("switch", { name: "With props" }));
    await waitFor(() => expect(lastUrl(client).searchParams.get("emoteHasGeometry")).toBe("true"));
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Status" })).getByRole("radio", { name: /^All$/ }));
    await waitFor(() => expect(lastUrl(client).pathname).toBe("/shop-api/v3/catalog/items"));
    expect(lastUrl(client).searchParams.get("emotePlayMode")).toBe("loop");
    expect(lastUrl(client).searchParams.get("emoteHasSound")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Remove With sound filter" }));
    await waitFor(() => expect(lastUrl(client).searchParams.has("emoteHasSound")).toBe(false));
    expect(screen.getByTestId("where").textContent).not.toContain("emoteSound");
  });

  it("sorts what is on sale, offers no sale type, and reads the catalogue outside On Sale", async () => {
    const client = catalogClient();
    items("/shop/items", { client, marketplace: true });
    await screen.findAllByTestId("card");
    expect(screen.queryByText("Sale type")).toBeNull();
    fireEvent.click(screen.getByRole("combobox", { name: "Sort by" }));
    fireEvent.click(within(screen.getByTestId("sort-select")).getByRole("option", { name: /cheapest/i }));
    await waitFor(() => expect(lastUrl(client).searchParams.get("sortBy")).toBe("cheapest"));
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Status" })).getByRole("radio", { name: /^Not for Sale$/ }));
    await waitFor(() => expect(lastUrl(client).pathname).toBe("/shop-api/v3/catalog/items"));
  });

  it("empty with a query says what was searched", async () => {
    items("/shop/items?q=nothing", { scenario: "empty" });
    const empty = await screen.findByTestId("browse-empty");
    expect(empty).toHaveTextContent("We couldn't find any results for “nothing”");
    expect(within(empty).getByText("nothing").tagName).toBe("B");
  });

  it("a failed read says so and offers a retry", async () => {
    items("/shop/items", { scenario: "error" });
    expect(await screen.findByTestId("browse-error")).toHaveTextContent("Couldn't load items");
    expect(screen.getByTestId("browse-count")).toHaveTextContent("Item count unavailable");
    expect(screen.queryByTestId("browse-empty")).toBeNull();
  });

  it("an index outage is explained instead of an empty grid", async () => {
    items("/shop/items", { scenario: "outage" });
    const notice = await screen.findByTestId("index-notice");
    expect(notice).toHaveTextContent("Collectibles is temporarily unavailable.");
    expect(notice).not.toHaveTextContent("no complete pass yet");
    expect(screen.getByTestId("browse-count")).toHaveTextContent("Item count unavailable");
    expect(screen.queryByTestId("browse-empty")).toBeNull();
    expect(screen.queryByTestId("grid")).toBeNull();
  });

  it("the NAMEs category goes to the NAMEs page", async () => {
    items("/shop/items?category=names");
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/shop/names"));
    expect(screen.getByTestId("where")).not.toHaveTextContent("section=resale");
  });

  it("the NAMEs category opens the NAME resale browse for a visitor with the Marketplace", async () => {
    items("/shop/items?category=names", { marketplace: true });
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/shop/names?section=resale"));
  });

  it("add to cart keeps the listing, not a price", async () => {
    const { shopCart } = await import("@dcl/one-ui/apps/shop/wallet-account");
    shopCart.clear();
    items("/shop/items", { session: "web2" });
    const cards = await screen.findAllByTestId("card");
    const hat = cards.find((c) => within(c).queryByText("Nacho Hat") && !within(c).queryByTestId("card-resale"))!;
    fireEvent.click(within(hat).getByTestId("card-cart"));
    await waitFor(() => expect(shopCart.getSnapshot().lines).toHaveLength(1));
    expect(shopCart.getSnapshot().lines[0]).toMatchObject({ listing: { tradeId: "trade-primary-7", acquisition: "trade" }, method: null, seen: null });
  });
});

describe("creators and a collection in the URL", () => {
  const feedUrl = (client: ShopClient & { calls: { url: string }[] }): URL =>
    client.calls.map((c) => new URL(c.url)).filter((u) => /\/v3\/catalog\/(unified|items)$/.test(u.pathname)).at(-1)!;

  it("a collection and creators in the URL filter the first read; junk in them is ignored", async () => {
    const client = catalogClient();
    items(`/shop/items?collection=${COLLECTION}&creators=${CREATOR},nope`, { client });
    await screen.findAllByTestId("card");
    expect(feedUrl(client).searchParams.get("contractAddress")).toBe(COLLECTION);
    expect(feedUrl(client).searchParams.get("creator")).toBe(CREATOR);
    expect(await screen.findByRole("button", { name: "Remove Nacho Collection filter" })).toBeTruthy();
    // One chip for the creator besides the collection's; the junk address gets none.
    expect(screen.getAllByRole("button", { name: /^Remove .+ filter$/ })).toHaveLength(2);
  });
});

describe("a search across the creator-sales switch", () => {
  it("reads the page again with its running sales once creator sales turn on, and without them once they turn off", async () => {
    const key = `${COLLECTION.toLowerCase()}-${PRIMARY_WEARABLE.itemId}`;
    const client = catalogClient("ok", {
      "/v3/catalog/items": () => ({ data: [catalogRow(PRIMARY_WEARABLE)], total: 1 }),
      "/v3/catalog/unified": (url: URL) => ({
        data: url.searchParams.get("items")?.split(",").includes(key) ? [{ ...PRIMARY_WEARABLE, priceCredits: 14, compareAtCredits: 20 }] : [],
        total: 1,
      }),
    });
    items("/shop/items?q=hat", { client });
    expect(await screen.findByText(PRIMARY_WEARABLE.name)).toBeTruthy();
    expect(screen.queryByTestId("card-sale-badge")).toBeNull();
    act(() => primeRemoteFlags({ "dapps-shop-creator-sales": true }));
    expect(await screen.findByTestId("card-sale-badge")).toBeTruthy();
    act(() => primeRemoteFlags({}));
    await waitFor(() => expect(screen.queryByTestId("card-sale-badge")).toBeNull());
  });
});

describe("when a search's results settle", () => {
  it("should hand the list's reports the search, its count and its filters", async () => {
    vi.mocked(useListReports).mockClear();
    items("/shop/items?q=hat&rarities=epic", { client: catalogClient() });
    const shown = await screen.findAllByTestId("card");
    const last = vi.mocked(useListReports).mock.calls.at(-1)![0];
    expect(last).toMatchObject({ query: "hat", settled: true, filters: { rarities: ["epic"], smart: false, sort: "relevance" } });
    expect(last.resultCount).toBeGreaterThanOrEqual(shown.length);
    expect(vi.mocked(useListReports).mock.calls[0]![0].settled).toBe(false);
  });
});
