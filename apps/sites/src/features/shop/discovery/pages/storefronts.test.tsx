// @vitest-environment jsdom
import "../../test-setup";

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { ShopManaHeldContext } from "@dcl/one-ui/apps/shop/capabilities";
import { catalogClient, catalogRow, COLLECTION, CREATOR, ethereumRow, L1_MINT, PRIMARY_WEARABLE, ShopHarness, STORE_EMOTE, type CatalogAnswers, type CatalogScenario, type SessionKind } from "../fixtures";
import { invalidateShopQueries } from "@shop/discovery/queryCache";
import { marketplaceOn } from "../../market/testing-flags";
import Collection from "./Collection";
import Creator from "./Creator";
import Event from "./Event";

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
  invalidateShopQueries();
});
afterEach(() => vi.unstubAllGlobals());

function Where() {
  const { pathname, search } = useLocation();
  return <output data-testid="where">{pathname + search}</output>;
}

function mount(path: string, entry: string, element: ReactElement, scenario: CatalogScenario = "ok", overrides?: CatalogAnswers, { session, manaHeld = false }: { session?: SessionKind; manaHeld?: boolean | null } = {}) {
  const client = catalogClient(scenario, overrides);
  const shown = (held: boolean | null) => (
    <ShopHarness path={path} entry={entry} client={client} session={session}>
      <ShopManaHeldContext.Provider value={held}>
        {element}
        <Where />
      </ShopManaHeldContext.Provider>
    </ShopHarness>
  );
  const { rerender } = render(shown(manaHeld));
  return Object.assign(client, { hold: (held: boolean) => rerender(shown(held)) });
}

describe("the collection storefront", () => {
  it("names the collection and lists every item of it", async () => {
    const client = mount("/shop/collection/:contractAddress", `/shop/collection/${COLLECTION}`, <Collection />);
    expect(await screen.findByTestId("collection-hero-title")).toHaveTextContent("Nacho Collection");
    expect(await screen.findAllByTestId("card")).toHaveLength(3);
    const items = client.calls.map((c) => new URL(c.url)).find((u) => u.pathname === "/shop-api/v3/catalog/items")!;
    expect(items.searchParams.get("contractAddress")).toBe(COLLECTION);
    expect(items.searchParams.get("isOnSale")).toBeNull();
  });

  it("empty: says the collection has nothing, and offers to clear filters", async () => {
    mount("/shop/collection/:contractAddress", `/shop/collection/${COLLECTION}`, <Collection />, "empty");
    expect(await screen.findByTestId("collection-empty")).toHaveTextContent("This collection has no items to show.");
  });

  it("error: says so with a retry", async () => {
    mount("/shop/collection/:contractAddress", `/shop/collection/${COLLECTION}`, <Collection />, "error");
    expect(await screen.findByTestId("collection-error")).toHaveTextContent("Couldn't load this collection");
  });

  it("an index outage is explained", async () => {
    mount("/shop/collection/:contractAddress", `/shop/collection/${COLLECTION}`, <Collection />, "outage");
    expect(await screen.findByTestId("index-notice")).toBeTruthy();
    expect(screen.queryByTestId("collection-empty")).toBeNull();
  });
});

describe("the creator storefront", () => {
  it("lists the creator's items and switches to their collections", async () => {
    mount("/shop/items/creator/:address", `/shop/items/creator/${CREATOR}`, <Creator />);
    expect(await screen.findAllByTestId("card")).toHaveLength(3);
    fireEvent.click(await screen.findByTestId("creator-filter-collections"));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("collections"));
    expect(await screen.findByTestId("collection-card")).toHaveTextContent("Nacho Collection");
  });

  it("shares no class with a card's creator line, whose inline centring would shrink the page to its content", async () => {
    mount("/shop/items/creator/:address", `/shop/items/creator/${CREATOR}`, <Creator />);
    const [line] = await screen.findAllByTestId("creator");
    const page = screen.getByTestId("creator-page");
    expect([...page.classList].filter((c) => line!.classList.contains(c))).toEqual([]);
  });

  it("tells a creator with no work from a filter that excludes everything", async () => {
    mount("/shop/items/creator/:address", `/shop/items/creator/${CREATOR}`, <Creator />, "empty");
    expect(await screen.findByTestId("creator-empty")).toHaveTextContent("This creator hasn't published anything yet.");
  });

  it("filters that exclude everything say how many items the creator has", async () => {
    mount("/shop/items/creator/:address", `/shop/items/creator/${CREATOR}?rarities=unique`, <Creator />, "ok", {
      "/v3/catalog/items": (url: URL) => (url.searchParams.get("rarity") ? { data: [], total: 0 } : { data: [], total: 7 }),
    });
    expect(await screen.findByTestId("creator-empty-filters")).toHaveTextContent("This creator has 7 items");
  });

  /** The catalogue over these answers, and the page size of each read (the count of every item reads one row). */
  function countedItems(answer: (url: URL) => { data: unknown[]; total: number }) {
    const reads: (string | null)[] = [];
    const items = (url: URL) => {
      reads.push(url.searchParams.get("first"));
      return answer(url);
    };
    return { reads, items };
  }

  it.each([
    ["without filters", "", 0],
    ["sorted another way", "?sort=cheapest", 0],
    ["with a filter that leaves items", "?rarities=unique", 3],
  ])("doesn't count the creator's items %s, where the grid tells", async (_how, search, rows) => {
    const { reads, items } = countedItems(() => ({ data: [PRIMARY_WEARABLE, STORE_EMOTE, L1_MINT].slice(0, rows).map((row) => catalogRow(row)), total: rows }));
    mount("/shop/items/creator/:address", `/shop/items/creator/${CREATOR}${search}`, <Creator />, "ok", { "/v3/catalog/items": items });
    await screen.findAllByTestId(rows ? "card" : "creator-empty");
    await act(async () => {});
    expect(reads).toEqual(["48"]);
  });

  it.each(["?status=not_for_sale", "?priceMin=0", "?category=wearable&subCategory=Hair"])("counts them for the message of a filter that leaves none: %s", async (search) => {
    const { reads, items } = countedItems((url) => ({ data: [], total: url.searchParams.get("first") === "1" ? 7 : 0 }));
    mount("/shop/items/creator/:address", `/shop/items/creator/${CREATOR}${search}`, <Creator />, "ok", { "/v3/catalog/items": items });
    expect(await screen.findByTestId("creator-empty-filters")).toHaveTextContent("This creator has 7 items");
    expect(reads).toEqual(["48", "1"]);
  });

  it("error: says so with a retry", async () => {
    mount("/shop/items/creator/:address", `/shop/items/creator/${CREATOR}`, <Creator />, "error");
    expect(await screen.findByTestId("creator-error")).toHaveTextContent("Couldn't load this creator");
  });
});

describe.each([
  ["collection", "/shop/collection/:contractAddress", `/shop/collection/${COLLECTION}`, <Collection key="collection" />, "contractAddress", COLLECTION],
  ["creator", "/shop/items/creator/:address", `/shop/items/creator/${CREATOR}`, <Creator key="creator" />, "creator", CREATOR],
] as const)("the %s storefront's filters", (_, path, entry, page, scope, id) => {
  /** The reads of the page's grid: the creator's page also counts all it has. */
  const grid = (client: ReturnType<typeof catalogClient>) => client.calls.map((c) => new URL(c.url)).filter((u) => /\/(v3\/catalog\/items|v2\/catalog)$/.test(u.pathname) && u.searchParams.has("sortBy"));

  it("ignore Smart among emotes, and offer it elsewhere", async () => {
    const client = mount(path, `${entry}?category=emote&smart=true`, page);
    await screen.findAllByTestId("card");
    expect(Object.fromEntries(grid(client).at(-1)!.searchParams)).toMatchObject({ category: "emote" });
    expect(grid(client).at(-1)!.searchParams.has("isWearableSmart")).toBe(false);
    expect(screen.queryByRole("switch", { name: /smart/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Remove .*smart/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Wearables" }));
    await waitFor(() => expect(grid(client).at(-1)!.searchParams.get("isWearableSmart")).toBe("true"));
    expect(screen.getByRole("switch", { name: /smart/i })).toBeChecked();
  });

  it("leave an item whose copy is on sale out of Not for Sale, for who sees resales", async () => {
    onTestFinished(marketplaceOn());
    const client = mount(path, `${entry}?status=not_for_sale&sort=name`, page, "ok", {
      "/v3/catalog/items": { data: [], total: 0 },
      "/v2/catalog": { data: [ethereumRow("16", "Nobody's Hat", null)], total: 1 },
    });
    expect(await screen.findByTestId("card-link")).toHaveTextContent("Nobody's Hat");
    expect(grid(client).map((u) => [u.searchParams.get("network"), u.searchParams.get("isOnSale"), u.searchParams.get(scope)])).toEqual([
      ["MATIC", "false", id],
      ["ETHEREUM", "false", id],
      ["ETHEREUM", "false", id],
    ]);
    // The one order both reads have together.
    expect(grid(client).map((u) => u.searchParams.get("sortBy"))).toEqual(["newest", "newest", "newest"]);
    fireEvent.click(screen.getByRole("combobox", { name: "Sort by" }));
    expect(within(screen.getByTestId("sort-select")).getAllByRole("option").map((o) => o.textContent)).toEqual(["Newest"]);
  });

  it("count an item whose copy is on sale as On Sale, with its price, for who sees resales", async () => {
    onTestFinished(marketplaceOn());
    const client = mount(path, `${entry}?status=on_sale&sort=price-asc`, page, "ok", {
      "/v3/catalog/items": { data: [], total: 0 },
      "/v2/catalog": { data: [ethereumRow("15", "Pumpkin Mouth", 60)], total: 1 },
    });
    const card = await screen.findByTestId("card");
    expect(card).toHaveTextContent("Pumpkin Mouth");
    expect(within(card).getByTestId("card-price")).toHaveTextContent("60");
    expect(new Set(grid(client).map((u) => [u.searchParams.get("network"), u.searchParams.get("isOnSale"), u.searchParams.get("sortBy"), u.searchParams.get(scope)].join()))).toEqual(new Set([`MATIC,true,cheapest,${id}`, `ETHEREUM,true,cheapest,${id}`]));
    // Every order stays: each network's list comes in it.
    fireEvent.click(screen.getByRole("combobox", { name: "Sort by" }));
    expect(within(screen.getByTestId("sort-select")).getAllByRole("option")).toHaveLength(4);
  });

  it("no longer say Not for Sale of an item on Ethereum when reading them again fails", async () => {
    onTestFinished(marketplaceOn());
    const row = { data: [ethereumRow("16", "Nobody's Hat", null)], total: 1 };
    let read: () => unknown = () => row;
    mount(path, `${entry}?category=wearable&status=not_for_sale`, page, "ok", {
      "/v3/catalog/items": { data: [], total: 0 },
      "/v2/catalog": () => read(),
    });
    expect(await screen.findByTestId("card-nfs")).toHaveTextContent("Not for Sale");
    fireEvent.click(screen.getByRole("button", { name: "Emotes" }));
    await waitFor(() => expect(screen.queryByTestId("card")).toBeNull());
    vi.setSystemTime(Date.now() + 31_000);
    read = () => Promise.reject(new Error("down"));
    fireEvent.click(screen.getByRole("button", { name: "Wearables" }));
    expect(await screen.findByTestId(/^(collection|creator)-error$/)).toBeInTheDocument();
    expect(screen.queryByTestId("card-nfs")).toBeNull();
    // Nor back on it, until it is read.
    fireEvent.click(screen.getByRole("button", { name: "Emotes" }));
    await waitFor(() => expect(screen.queryByTestId("card")).toBeNull());
    let answer = () => {};
    const held = new Promise((resolve) => (answer = () => resolve(row)));
    read = () => held;
    fireEvent.click(screen.getByRole("button", { name: "Wearables" }));
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(screen.getByTestId("card")).toHaveTextContent("Nobody's Hat");
    expect(screen.queryByTestId("card-nfs")).toBeNull();
    answer();
    expect(await screen.findByTestId("card-nfs")).toHaveTextContent("Not for Sale");
  });

  it.each([
    ["holds MANA", true, ["/shop-api/v2/catalog", "/shop-api/v2/catalog", "/shop-api/v3/catalog/items"]],
    ["holds none", false, ["/shop-api/v3/catalog/items"]],
  ])("wait to know whether an email account sees resales before reading what isn't for sale: it %s", async (_, held, reads) => {
    onTestFinished(marketplaceOn());
    const client = mount(path, `${entry}?status=not_for_sale`, page, "ok", { "/v2/catalog": { data: [ethereumRow("16", "Nobody's Hat", null)], total: 1 } }, { session: "web2", manaHeld: null });
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(screen.getAllByTestId("skeleton-card").length).toBeGreaterThan(0);
    expect(screen.queryByTestId(/-empty|-error/)).toBeNull();
    expect(grid(client)).toEqual([]);
    client.hold(held);
    expect(await screen.findAllByTestId("card")).not.toHaveLength(0);
    expect(grid(client).map((u) => u.pathname).sort()).toEqual(reads);
  });

  it("read the emotes not for sale once, by name too, and offer no network", async () => {
    onTestFinished(marketplaceOn());
    const client = mount(path, `${entry}?category=emote&status=not_for_sale&sort=name`, page);
    await screen.findAllByTestId("card");
    expect(grid(client).map((u) => [u.pathname, u.searchParams.get("isOnSale"), u.searchParams.get("sortBy")])).toEqual([["/shop-api/v3/catalog/items", "false", "name"]]);
    expect(screen.queryByRole("button", { name: "Advanced filters" })).toBeNull();
  });

  it.each(["not_for_sale", "on_sale"])("keep one read of it for who doesn't: %s", async (status) => {
    const client = mount(path, `${entry}?status=${status}`, page);
    await screen.findAllByTestId("card");
    expect(grid(client).map((u) => [u.pathname, u.searchParams.get("network")])).toEqual([["/shop-api/v3/catalog/items", null]]);
  });
});

describe("the event page", () => {
  it("names the progress indicator while looking up the campaign", async () => {
    mount("/shop/*", "/shop/event", <Event />);
    expect(screen.getByRole("progressbar", { name: "Loading the event…" })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("progressbar", { name: "Loading the event…" })).toBeNull());
  });

  it("with no campaign configured, goes to the ordinary grid", async () => {
    mount("/shop/*", "/shop/event", <Event />);
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/shop/items"));
  });
});
