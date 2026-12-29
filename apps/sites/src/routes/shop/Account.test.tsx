// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { BOOK } from "@shop/payment/fixtures";
import { OWNED_NAMES, OWNED_WEARABLES } from "@/features/shop/market/fixtures";
import type { FakeRoute } from "@/features/shop/market/testing";
import { mountShop } from "./market-test-harness";
import { parseSection, sortOptions } from "@shop/market/lib/accountInventory";

const nfts = (seen: URLSearchParams[]): FakeRoute => ({
  method: "GET",
  path: /^\/v1\/nfts$/,
  reply: ({ url }) => {
    seen.push(url.searchParams);
    const rows = url.searchParams.get("category") === "ens" ? OWNED_NAMES : OWNED_WEARABLES;
    return { body: { data: rows, total: rows.length === 3 ? 1472 : rows.length } };
  },
});
/** What `/v2/catalog` says of an item on Ethereum: `wei` is what its cheapest copy on sale costs, if one is. */
const madeOnEthereum = (name: string, wei: string | null) => ({ id: `0xabc-${name}`, name, creator: BOOK.creator, contractAddress: "0xabc", itemId: "1", category: "wearable", rarity: "epic", network: "ETHEREUM", chainId: 1, thumbnail: "", price: "0", available: 0, isOnSale: false, minListingPrice: wei, minListingPriceCurrency: wei && "MANA" });
const catalog: FakeRoute = { method: "GET", path: /^\/v3\/catalog\/items$/, reply: () => ({ body: { data: [], total: 0 } }) };

describe("Account (upstream Marketplace AccountPage)", () => {
  it("opens on Collectibles > All Assets with not-on-sale included, and prices resales only in MANA", async () => {
    const seen: URLSearchParams[] = [];
    mountShop({ path: `/shop/accounts/${BOOK.creator}`, who: "web3", routes: [nfts(seen), catalog] });
    expect(await screen.findByTestId("creator-hero")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy address" })).toBeInTheDocument();
    const tiles = await screen.findAllByTestId("shop-asset-tile");
    expect(tiles).toHaveLength(3);
    expect(screen.getByTestId("browse-count")).toHaveTextContent("1,472 Items");
    expect(screen.getByRole("tab", { name: "Collectibles" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("button", { name: "All assets" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByTestId("filter-chips")).toBeNull();
    const q = seen[0]!;
    expect(q.get("owner")).toBe(BOOK.creator.toLowerCase());
    expect(q.get("category")).toBeNull();
    expect(q.get("isOnSale")).toBeNull();
    expect(within(tiles[0]!).getByTestId("shop-asset-price")).toHaveTextContent("12.5");
    expect(document.body.textContent).not.toMatch(/credits/i);
  });

  it("draws each NFT on the catalogue's card: the shared shop card, VIEW to the token's page, and NOT FOR SALE when unlisted", async () => {
    mountShop({ path: `/shop/accounts/${BOOK.creator}`, who: "web3", routes: [nfts([]), catalog] });
    const tiles = await screen.findAllByTestId("shop-asset-tile");
    for (const tile of tiles) {
      // The design system's shop-card (ShopCard, catalogue variant), as My Items and the catalogue draw it.
      expect(tile.tagName).toBe("ARTICLE");
      expect(tile).toHaveAttribute("data-rarity");
      expect(within(tile).getByTestId("card-view").getAttribute("href")).toMatch(new RegExp(`^/shop/token/0x[0-9a-f]+/\\d+$`));
    }
    expect(tiles.some((t) => within(t).queryByTestId("card-nfs"))).toBe(true);
  });

  it("switches sections in the filters, and to Originals in the tabs", async () => {
    const seen: URLSearchParams[] = [];
    const { router } = mountShop({ path: `/shop/accounts/${BOOK.creator}`, who: "web3", routes: [nfts(seen), catalog] });
    await screen.findAllByTestId("shop-asset-tile");
    fireEvent.click(screen.getByRole("button", { name: "NAMEs" }));
    await waitFor(() => expect(seen.at(-1)!.get("category")).toBe("ens"));
    fireEvent.click(screen.getByRole("button", { name: "Lands on rent" }));
    await waitFor(() => expect(seen.at(-1)!.get("tenant")).toBe(BOOK.creator.toLowerCase()));
    expect(screen.queryByRole("button", { name: "Status" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Originals" }));
    expect(await screen.findByTestId("shop-empty")).toHaveTextContent("This account hasn't created any items of this kind.");
    expect(screen.getByRole("heading", { name: "Originals" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Lands" })).toBeNull();
    expect(router.state.location.search).toBe("?assetType=item&section=wearables");
  });

  it("counts what it made on Ethereum as on sale by its copies, and offers only the order what isn't for sale has", async () => {
    const seen: string[] = [];
    const of = (path: RegExp, rows: (url: URL) => unknown[]): FakeRoute => ({ method: "GET", path, reply: ({ url }) => (seen.push(`${url.pathname.replace("/shop-api", "")} ${url.searchParams.get("isOnSale")} ${url.searchParams.get("sortBy")}`), { body: { data: rows(url), total: rows(url).length } }) });
    mountShop({
      path: `/shop/accounts/${BOOK.creator}?assetType=item&section=wearables&onlyOnSale=true&sortBy=cheapest`,
      who: "web3",
      routes: [nfts([]), of(/^\/v3\/catalog\/items$/, () => []), of(/^\/v2\/catalog$/, (url) => (url.searchParams.get("isOnSale") === "true" ? [madeOnEthereum("Pumpkin", `60${"0".repeat(18)}`)] : [madeOnEthereum("Nobody", null)]))],
    });
    expect(within(await screen.findByTestId("card")).getByTestId("card-price")).toHaveTextContent("60");
    expect(new Set(seen)).toEqual(new Set(["/v3/catalog/items true cheapest", "/v2/catalog true cheapest"]));
    seen.length = 0;
    fireEvent.click(screen.getByRole("radio", { name: "Not for Sale" }));
    expect(await screen.findByText("Nobody")).toBeInTheDocument();
    expect(screen.queryByText("Pumpkin")).toBeNull();
    expect(new Set(seen)).toEqual(new Set(["/v3/catalog/items false newest", "/v2/catalog false newest"]));
    fireEvent.click(screen.getByRole("combobox", { name: /^Sort by/ }));
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Newest"]);
  });

  it.each([
    ["isn't known to see resales yet, once it is", undefined, []],
    ["doesn't see resales, and again once it does", false, ["/v3/catalog/items"]],
  ])("reads what it made on sale for an account that %s", async (_, manaHeld, before) => {
    const seen: string[] = [];
    const of = (path: RegExp): FakeRoute => ({ method: "GET", path, reply: ({ url }) => (seen.push(url.pathname.replace("/shop-api", "")), { body: { data: [], total: 0 } }) });
    const { setHost } = mountShop({ path: `/shop/accounts/${BOOK.creator}?assetType=item&section=wearables&onlyOnSale=true`, who: "web2", manaHeld, routes: [nfts([]), of(/^\/v3\/catalog\/items$/), of(/^\/v2\/catalog$/)] });
    await screen.findByTestId("creator-hero");
    await act(async () => new Promise((resolve) => setTimeout(resolve, 60)));
    expect([...new Set(seen)]).toEqual(before);
    setHost({ walletKind: "web3" });
    await waitFor(() => expect(new Set(seen)).toEqual(new Set(["/v3/catalog/items", "/v2/catalog"])));
  });

  it("puts what isn't for sale in its one order, whatever a link says, and leaves what one holds in any", async () => {
    const order = () => screen.getByRole("combobox", { name: /^Sort by/ });
    mountShop({ path: `/shop/accounts/${BOOK.creator}?assetType=item&section=wearables&onlyNotOnSale=true&sortBy=name`, who: "web3", routes: [nfts([]), catalog, { ...catalog, path: /^\/v2\/catalog$/ }] });
    await screen.findByTestId("shop-empty");
    expect(order()).toHaveTextContent("Newest");
    fireEvent.click(screen.getByRole("tab", { name: "Collectibles" }));
    await screen.findAllByTestId("shop-asset-tile");
    fireEvent.click(screen.getByRole("radio", { name: "Not for Sale" }));
    fireEvent.click(order());
    expect((await screen.findAllByRole("option")).map((o) => o.textContent)).toEqual(["Newest", "Name"]);
  });

  it("no longer says Not for Sale of what it made once reading that again fails", async () => {
    let down = false;
    const onEthereum: FakeRoute = { method: "GET", path: /^\/v2\/catalog$/, reply: () => (down ? { status: 503, body: { ok: false } } : { body: { data: [madeOnEthereum("Nobody", null)], total: 1 } }) };
    const { client } = mountShop({ path: `/shop/accounts/${BOOK.creator}?assetType=item&section=wearables&onlyNotOnSale=true`, who: "web3", routes: [nfts([]), catalog, onEthereum] });
    expect(await screen.findByTestId("card-nfs")).toHaveTextContent("Not for Sale");
    down = true;
    await act(() => client.invalidateQueries({ queryKey: ["account-browse"] }));
    await waitFor(() => expect(screen.queryByTestId("card-nfs")).toBeNull());
    expect(screen.getByTestId("card")).toHaveTextContent("Nobody");
  });

  it("filters by a row, a rarity and the status, and clears them", async () => {
    const seen: URLSearchParams[] = [];
    const { router } = mountShop({ path: `/shop/accounts/${BOOK.creator}`, who: "signedOut", routes: [nfts(seen), catalog] });
    await screen.findAllByTestId("shop-asset-tile");
    fireEvent.click(screen.getByRole("button", { name: "Wearables" }));
    fireEvent.click(await screen.findByRole("button", { name: "Upper Body" }));
    await waitFor(() => expect(seen.at(-1)!.get("wearableCategory")).toBe("upper_body"));
    fireEvent.click(screen.getByRole("button", { name: "Rarity" }));
    fireEvent.click(within(screen.getByTestId("rarity-filter")).getByRole("button", { name: "Mythic" }));
    await waitFor(() => expect(seen.at(-1)!.get("itemRarity")).toBe("mythic"));
    fireEvent.click(screen.getByRole("radio", { name: "On Sale" }));
    await waitFor(() => expect(seen.at(-1)!.get("isOnSale")).toBe("true"));
    fireEvent.click(screen.getByRole("radio", { name: "Not for Sale" }));
    await waitFor(() => expect(seen.at(-1)!.get("isOnSale")).toBe("false"));
    expect(router.state.location.search).toBe("?assetType=nft&section=wearables_upper_body&rarities=mythic&onlyNotOnSale=true");
    const chips = within(screen.getByTestId("filter-chips"));
    for (const chip of ["Upper Body", "Mythic", "Not for Sale"]) expect(chips.getByText(chip)).toBeInTheDocument();
    fireEvent.click(chips.getByRole("button", { name: "Clear all" }));
    await waitFor(() => expect(router.state.location.search).toBe("?assetType=nft&section=wearables"));
    expect(seen.at(-1)!.get("isOnSale")).toBeNull();
  });

  it("keeps the rarity and the sort when only the category changes, and drops them for another section", async () => {
    const { router } = mountShop({ path: `/shop/accounts/${BOOK.creator}?section=wearables_upper_body&rarities=mythic&sortBy=name`, who: "signedOut", routes: [nfts([]), catalog] });
    await screen.findAllByTestId("shop-asset-tile");
    const search = () => Object.fromEntries(new URLSearchParams(router.state.location.search));
    fireEvent.click(within(screen.getByTestId("filter-chips")).getByRole("button", { name: /Upper Body/ }));
    await waitFor(() => expect(search().section).toBe("wearables"));
    expect(search()).toMatchObject({ rarities: "mythic", sortBy: "name" });
    fireEvent.click(await screen.findByRole("button", { name: "Head" }));
    await waitFor(() => expect(search().section).toBe("wearables_head"));
    expect(search()).toMatchObject({ rarities: "mythic", sortBy: "name" });
    fireEvent.click(screen.getByRole("button", { name: "Lands" }));
    await waitFor(() => expect(search().section).toBe("land"));
    expect(search()).not.toHaveProperty("rarities");
    expect(search()).not.toHaveProperty("sortBy");
  });

  it("closes the filters' sheet on a pick", async () => {
    mountShop({ path: `/shop/accounts/${BOOK.creator}`, who: "signedOut", routes: [nfts([]), catalog] });
    await screen.findAllByTestId("shop-asset-tile");
    fireEvent.click(screen.getByRole("button", { name: /^Filters/i }));
    expect(screen.getByTestId("browse-sidebar")).toHaveAttribute("data-open", "true");
    fireEvent.click(screen.getByRole("button", { name: "Lands" }));
    expect(screen.getByTestId("browse-sidebar")).not.toHaveAttribute("data-open");
  });

  it("opens a link's section, status and sort", async () => {
    const seen: URLSearchParams[] = [];
    mountShop({ path: `/shop/accounts/${BOOK.creator}?section=wearables_head&onlyOnSale=true&sortBy=cheapest&rarities=epic_nothing`, who: "signedOut", routes: [nfts(seen), catalog] });
    await screen.findAllByTestId("shop-asset-tile");
    const asked = seen[0]!;
    expect([asked.get("isWearableHead"), asked.get("isOnSale"), asked.get("sortBy"), ...asked.getAll("itemRarity")]).toEqual(["true", "true", "cheapest", "epic"]);
    expect(screen.getByRole("combobox", { name: /^Sort by/ })).toHaveTextContent("Cheapest");
  });

  it("searches this account's items once the typing rests, and empties the field with Clear all", async () => {
    const seen: URLSearchParams[] = [];
    const none: FakeRoute = { method: "GET", path: /^\/v1\/nfts$/, reply: ({ url }) => { seen.push(url.searchParams); return { body: { data: [], total: 0 } }; } };
    mountShop({ path: `/shop/accounts/${BOOK.creator}`, who: "signedOut", routes: [none, catalog] });
    expect(await screen.findByTestId("shop-empty")).toHaveTextContent("This account doesn't hold any items of this kind.");
    const field = screen.getByRole("searchbox", { name: "Search items" });
    fireEvent.change(field, { target: { value: "visor" } });
    await waitFor(() => expect(seen.at(-1)!.get("search")).toBe("visor"));
    expect(seen.filter((q) => q.get("search"))).toHaveLength(1);
    expect(await screen.findByText("Nothing matches these filters")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    await waitFor(() => expect(seen.at(-1)!.get("search")).toBeNull());
    expect(field).toHaveValue("");
  });

  it("offers to try again when the list can't be read", async () => {
    let down = true;
    const flaky: FakeRoute = { method: "GET", path: /^\/v1\/nfts$/, reply: () => (down ? { status: 500, body: {} } : { body: { data: OWNED_WEARABLES, total: 3 } }) };
    mountShop({ path: `/shop/accounts/${BOOK.creator}`, who: "signedOut", routes: [flaky, catalog] });
    expect(await screen.findByTestId("shop-error")).toBeInTheDocument();
    expect(screen.getByTestId("browse-count")).toHaveTextContent("Item count unavailable");
    down = false;
    fireEvent.click(within(screen.getByTestId("shop-error")).getByRole("button", { name: "Try again" }));
    expect(await screen.findAllByTestId("shop-asset-tile")).toHaveLength(3);
  });

  it("parses upstream section names and sort options", () => {
    expect(parseSection("names", "nft")).toBe("ens");
    expect(parseSection("land", "item")).toBe("wearables");
    expect(parseSection(null, "nft")).toBe("all");
    expect(sortOptions("nft", false).map((o) => o.value)).toEqual(["newest", "name"]);
    expect(sortOptions("nft", true)[0]!.value).toBe("recently_listed");
  });
});
