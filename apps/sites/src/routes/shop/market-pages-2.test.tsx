// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";

import { BOOK } from "@shop/payment/fixtures";
import { LISTS, list, MANA } from "@/features/shop/market/fixtures";
import { DEFAULT_LIST_ID, getList } from "@shop/market/lib/favorites";
import { rarityMedia } from "@shop/discovery/lib/rarity";
import { listItemsQuery } from "@/features/shop/market/pages/FavoriteList";
import { createFavoritesStore } from "@/features/shop/market/store/favorites";
import { fakeShop, fakeWallet, type FakeReply, type FakeRoute } from "@/features/shop/market/testing";
import { mountShop, testIdentity } from "./market-test-harness";
import { ShopManaHeldContext } from "@dcl/one-ui/apps/shop/capabilities";
import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "react-router";

const catalogRow = (itemId: string, over: Record<string, unknown> = {}) => ({
  id: `${BOOK.collection}-${itemId}`,
  itemId,
  name: `Item ${itemId}`,
  thumbnail: "",
  url: "",
  urn: "",
  category: "wearable",
  contractAddress: BOOK.collection,
  rarity: "rare",
  available: 5,
  isOnSale: true,
  creator: BOOK.creator,
  data: {},
  network: "MATIC",
  chainId: 137,
  price: MANA(2),
  priceCredits: 12,
  ...over,
});
const catalog: FakeRoute = {
  method: "GET",
  path: /^\/v3\/catalog\/items$/,
  reply: ({ url }) => ({ body: { data: url.searchParams.getAll("id").map((id) => catalogRow(id.split("-")[1]!, id.endsWith("-8") ? { priceCredits: null } : {})), total: 2 } }),
};
const picks = (ids: string[]): FakeRoute => ({ method: "GET", path: /^\/v1\/lists\/[^/]+\/picks$/, reply: () => ({ body: { ok: true, data: { results: ids.map((itemId) => ({ itemId, createdAt: 1 })), total: ids.length } } }) });

beforeEach(() => localStorage.clear());

describe("My favorites", () => {
  it("signed in: the default list's items, priced in credits, and an explicit outage for a missing quote (never MANA)", async () => {
    const { shopFavorites } = await import("@/features/shop/market/store/favorites");
    shopFavorites.reloadFor(null);
    mountShop({ path: "/shop/my-favorites", who: "web2", routes: [picks([`${BOOK.collection}-7`, `${BOOK.collection}-8`]), catalog] });
    const cards = await screen.findAllByTestId("shop-item-card");
    expect(cards).toHaveLength(2);
    expect(within(cards[0]!).getByTestId("shop-item-price")).toHaveTextContent("12");
    expect(within(cards[1]!).getByTestId("shop-credits-unavailable")).toHaveTextContent("Credits price unavailable");
    expect(document.body.textContent).not.toMatch(/MANA/);
  });

  it("an item on Ethereum is not for sale, whatever its row says, and never an outage of its price", async () => {
    const { shopFavorites } = await import("@/features/shop/market/store/favorites");
    shopFavorites.reloadFor(null);
    const onEthereum: FakeRoute = { method: "GET", path: /^\/v3\/catalog\/items$/, reply: () => ({ body: { data: [catalogRow("7", { chainId: 1, network: "ETHEREUM", priceCredits: null, isOnSale: true })], total: 1 } }) };
    mountShop({ path: "/shop/my-favorites", who: "web2", routes: [picks([`${BOOK.collection}-7`]), onEthereum] });
    const card = await screen.findByTestId("shop-item-card");
    expect(within(card).getByTestId("shop-item-price")).toHaveTextContent("Not for Sale");
    expect(within(card).queryByRole("button", { name: /add to cart/i })).toBeNull();
  });

  it("lists tab: only the signer's own lists, with create", async () => {
    const m = mountShop({ path: "/shop/my-favorites?tab=lists", who: "web3", routes: [picks([]), catalog, { method: "GET", path: /^\/v1\/lists$/, reply: () => ({ body: { ok: true, data: { results: LISTS, total: 3 } } }) }] });
    const rows = await screen.findAllByTestId("shop-list-row");
    expect(rows.map((r) => within(r).getByRole("link").textContent)).toEqual(["Winter fits", "Party pack"]);
    expect(within(rows[0]!).getByText("Private")).toBeInTheDocument();
    expect(within(rows[1]!).getByText("Shared")).toBeInTheDocument();
    expect(m.shop.requests.find((r) => r.url.pathname === "/shop-api/v1/lists")?.signed).toBe(true);
    // A host's own query client holds the page's reads.
    expect(m.client.getQueryCache().findAll({ queryKey: ["favorite-lists"] })).not.toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Create a list" }));
    fireEvent.click(await screen.findByRole("button", { name: "Create list" }));
    expect(await screen.findByText("Give the list a name.")).toBeInTheDocument();
  });

  it("a list card draws only the previews the catalogue returns with a picture, each over its rarity", async () => {
    const [seven, eight, nine] = [7, 8, 9].map((n) => `${BOOK.collection}-${n}`);
    const shown = { ...LISTS[1]!, previewOfItemIds: [seven!, eight!, nine!] };
    const none = { ...LISTS[2]!, previewOfItemIds: [eight!, nine!] };
    // 7 comes back with a picture, 8 without one, and 9 not at all.
    const pictures: FakeRoute = {
      method: "GET",
      path: /^\/v3\/catalog\/items$/,
      reply: ({ url }) => ({
        body: {
          data: url.searchParams
            .getAll("id")
            .filter((id) => !id.endsWith("-9"))
            .map((id) => catalogRow(id.split("-")[1]!, id.endsWith("-7") ? { thumbnail: "https://peer.example/t7.png", rarity: "epic" } : {})),
          total: 2,
        },
      }),
    };
    mountShop({ path: "/shop/my-favorites?tab=lists", who: "web3", routes: [picks([]), pictures, { method: "GET", path: /^\/v1\/lists$/, reply: () => ({ body: { ok: true, data: { results: [LISTS[0]!, shown, none], total: 3 } } }) }] });
    const rows = await screen.findAllByTestId("shop-list-row");
    await waitFor(() => expect(within(rows[0]!).getAllByTestId("coll-thumb-cell")).toHaveLength(1));
    const [cell] = within(rows[0]!).getAllByTestId("coll-thumb-cell");
    const epic = document.createElement("span");
    epic.style.backgroundImage = rarityMedia("epic");
    expect(cell!.style.backgroundImage).toBe(epic.style.backgroundImage);
    expect(cell!.querySelector("img")).not.toBeNull();
    expect(within(rows[1]!).queryByTestId("coll-thumb-cell")).toBeNull();
  });

  it("a host without a query client: the Saved tab, then the Lists tab, each read through the page's own client", async () => {
    const { shopFavorites } = await import("@/features/shop/market/store/favorites");
    shopFavorites.reloadFor(null);
    const m = mountShop({
      path: "/shop/my-favorites",
      who: "web3",
      hostQueryClient: false,
      routes: [picks([`${BOOK.collection}-7`]), catalog, { method: "GET", path: /^\/v1\/lists$/, reply: () => ({ body: { ok: true, data: { results: LISTS, total: 3 } } }) }],
    });
    expect(await screen.findAllByTestId("shop-item-card")).toHaveLength(1);
    await act(() => m.router.navigate("/shop/my-favorites?tab=lists"));
    const rows = await screen.findAllByTestId("shop-list-row");
    expect(rows.map((r) => within(r).getByRole("link").textContent)).toEqual(["Winter fits", "Party pack"]);
    expect(m.client.getQueryCache().getAll()).toHaveLength(0);
  });

  it("saves an item into several lists with one bulk pick of the difference", async () => {
    const { shopFavorites } = await import("@/features/shop/market/store/favorites");
    shopFavorites.reloadFor(null);
    const key = `${BOOK.collection}-7`;
    const m = mountShop({
      path: "/shop/my-favorites",
      who: "web3",
      routes: [
        picks([key]),
        catalog,
        { method: "GET", path: /^\/v1\/lists$/, reply: () => ({ body: { ok: true, data: { results: [{ ...LISTS[0]!, isItemInList: true }, { ...LISTS[1]!, isItemInList: false }, { ...LISTS[2]!, isItemInList: false }], total: 3 } } }) },
        { method: "POST", path: /^\/v1\/picks\//, reply: () => ({ body: { ok: true, data: { pickedByUser: true } } }) },
      ],
    });
    fireEvent.click(await screen.findByRole("button", { name: "Add to list" }));
    const picker = await screen.findByTestId("shop-save-to-lists");
    fireEvent.click(await within(picker).findByRole("checkbox", { name: /Winter fits/ }));
    fireEvent.click(within(picker).getByRole("checkbox", { name: /Favorites/ }));
    fireEvent.click(within(picker).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(m.shop.requests.find((r) => r.method === "POST")?.body).toEqual({ pickedFor: ["list-private"], unpickedFrom: [DEFAULT_LIST_ID] }));
    expect(m.shop.requests.find((r) => r.url.pathname === "/shop-api/v1/lists")?.url.searchParams.get("itemId")).toBe(key);
  });

  it("offers Add to cart beside Add to list only on a Polygon item its creator sells in Credits, and adds its listing", async () => {
    const { shopFavorites } = await import("@/features/shop/market/store/favorites");
    const { shopCart } = await import("@dcl/one-ui/apps/shop/wallet-account");
    shopFavorites.reloadFor(null);
    shopCart.clear();
    const ids = ["7", "8", "9", "10"].map((n) => `${BOOK.collection}-${n}`);
    const rows: Record<string, Record<string, unknown>> = {
      "7": { tradeId: "trade-7" },
      "8": { tradeId: "trade-8", priceCredits: null },
      "9": { tradeId: "trade-9", chainId: 1, network: "ETHEREUM" },
      "10": { tradeId: null },
    };
    mountShop({
      path: "/shop/my-favorites",
      who: "web3",
      routes: [
        picks(ids),
        { method: "GET", path: /^\/v3\/catalog\/items$/, reply: ({ url }) => ({ body: { data: url.searchParams.getAll("id").map((id) => catalogRow(id.split("-")[1]!, rows[id.split("-")[1]!])), total: 4 } }) },
      ],
    });
    const cards = await screen.findAllByTestId("shop-item-card");
    expect(cards).toHaveLength(4);
    const card = (name: string) => cards.find((c) => within(c).queryByText(name))!;
    const cart = within(card("Item 7")).getByRole("button", { name: "Add to cart: Item 7" });
    expect(within(card("Item 7")).getByRole("button", { name: "Add to list" })).toBeInTheDocument();
    for (const name of ["Item 8", "Item 9", "Item 10"]) expect(within(card(name)).queryByTestId("card-cart")).toBeNull();
    fireEvent.click(cart);
    await waitFor(() => expect(shopCart.getSnapshot().lines).toHaveLength(1));
    expect(shopCart.getSnapshot().lines[0]).toMatchObject({ listing: { tradeId: "trade-7" }, quantity: 1, provenance: { source: "favorites" } });
    shopCart.clear();
  });

  it("signed out: favorites from this browser, and a toggle stays local", () => {
    const store = createFavoritesStore();
    const item = { id: "x", key: `${BOOK.collection}-7`, name: "Jacket", thumbnail: "", contractAddress: BOOK.collection, itemId: "7", rarity: "rare", category: "wearable", chainId: 137, creator: BOOK.creator, isOnSale: true, available: 1, priceCredits: 5 };
    store.reloadFor(null);
    store.toggle(item);
    expect(JSON.parse(localStorage.getItem("shop-favorites")!)).toHaveProperty(`${BOOK.collection}-7`);
    store.toggle(item);
    expect(store.getState().items).toEqual({});
  });

  describe("a change the service refuses late", () => {
    const item = { id: "x", key: `${BOOK.collection}-7`, name: "Jacket", thumbnail: "", contractAddress: BOOK.collection, itemId: "7", rarity: "rare", category: "wearable", chainId: 137, creator: BOOK.creator, isOnSale: true, available: 1, priceCredits: 5 };
    /** A signed-in store, its list answering `listed`, and each press held until it is refused. */
    async function held(listed: string[]) {
      const refusals: (() => void)[] = [];
      const service = { listed };
      const list: FakeRoute = { method: "GET", path: /^\/v1\/lists\/[^/]+\/picks$/, reply: () => ({ body: { ok: true, data: { results: service.listed.map((itemId) => ({ itemId, createdAt: 1 })), total: service.listed.length } } }) };
      const pick: FakeRoute = { method: "POST", path: /^\/v1\/picks\/[^/]+$/, reply: () => new Promise<FakeReply>((resolve) => refusals.push(() => resolve({ status: 503, body: { ok: false } }))) };
      const { client } = fakeShop([list, catalog, pick]);
      const store = createFavoritesStore(() => client);
      const ready = () => waitFor(() => expect(store.getState().status).toBe("ready"));
      store.reloadFor(BOOK.buyer);
      await ready();
      const press = async () => {
        const sent = refusals.length;
        const answer = store.toggle(item)!;
        await waitFor(() => expect(refusals).toHaveLength(sent + 1));
        return { answer, refuse: refusals[sent]! };
      };
      return { store, service, ready, press, saved: () => store.isFavorite(item.key) };
    }

    it.each([
      ["a save", [], true],
      ["a removal", [item.key], false],
    ] as const)("takes %s back when the list wasn't read since", async (_, listed, wanted) => {
      const h = await held([...listed]);
      const { answer, refuse } = await h.press();
      expect(h.saved()).toBe(wanted);
      refuse();
      await expect(answer).resolves.toBe(false);
      expect(h.saved()).toBe(!wanted);
    });

    it.each([
      ["a save, the list now with it", [], [item.key]],
      ["a save, the list still without it", [], []],
      ["a removal, the list now without it", [item.key], []],
      ["a removal, the list still with it", [item.key], [item.key]],
    ] as const)("says it was refused, and leaves the list read since as it came: %s", async (_, before, after) => {
      const h = await held([...before]);
      const { answer, refuse } = await h.press();
      h.service.listed = [...after];
      h.store.retry();
      await h.ready();
      refuse();
      await expect(answer).resolves.toBe(false);
      expect(h.saved()).toBe(after.length > 0);
    });

    it("goes back to what the list says when it was pressed while the list loaded", async () => {
      const h = await held([item.key]);
      h.store.retry();
      const { answer, refuse } = await h.press();
      await h.ready();
      refuse();
      await expect(answer).resolves.toBe(false);
      expect(h.saved()).toBe(true);
    });

    it("leaves a later press of the same heart alone", async () => {
      const h = await held([]);
      const first = await h.press();
      const second = await h.press();
      expect(h.saved()).toBe(false);
      first.refuse();
      await expect(first.answer).resolves.toBe(true);
      expect(h.saved()).toBe(false);
      second.refuse();
      await expect(second.answer).resolves.toBe(false);
    });

    it("says nothing to the same account signed in again", async () => {
      const h = await held([]);
      const { answer, refuse } = await h.press();
      h.store.reloadFor(null);
      h.service.listed = [item.key];
      h.store.reloadFor(BOOK.buyer);
      await h.ready();
      refuse();
      await expect(answer).resolves.toBe(true);
      expect(h.saved()).toBe(true);
    });
  });
});

describe("One list: a private list is never rendered to another account", () => {
  const privateList = list({ id: "list-private", name: "Winter fits", description: "Only for me", isPrivate: true, userAddress: BOOK.buyer });

  it("a stranger gets 'private or does not exist' and its name and picks are never shown or requested", async () => {
    const m = mountShop({
      path: "/shop/my-favorites/list-private",
      who: "web3",
      wallet: fakeWallet(),
      routes: [{ method: "GET", path: /^\/v1\/lists\/list-private$/, reply: () => ({ body: { ok: true, data: privateList } }) }, picks([`${BOOK.collection}-7`]), catalog],
    });
    expect(await screen.findByTestId("shop-list-unavailable")).toHaveTextContent("This list is private or doesn't exist");
    expect(screen.queryByText("Winter fits")).toBeNull();
    expect(screen.queryByText("Only for me")).toBeNull();
    expect(m.shop.requests.some((r) => r.url.pathname.endsWith("/picks"))).toBe(false);
  });

  it("a list link is anyone's with the rollout on, once signed in: signed out, it asks to sign in and reads nothing", async () => {
    const m = mountShop({ path: "/shop/my-favorites/list-private", who: "signedOut", routes: [{ method: "GET", path: /^\/v1\/lists\/list-private$/, reply: () => ({ status: 401, body: { ok: false, message: "unauthorized" } }) }] });
    expect(await screen.findByText("Get Started")).toBeInTheDocument();
    expect(m.router.state.location.pathname).toBe("/shop/my-favorites/list-private");
    expect(m.shop.requests.some((r) => r.url.pathname.startsWith("/v1/lists"))).toBe(false);
  });

  it("marks both deletion choices as destructive when the owner opens the confirmation", async () => {
    const wallet = fakeWallet();
    mountShop({
      path: "/shop/my-favorites/list-private", who: "web3", wallet,
      routes: [
        { method: "GET", path: /^\/v1\/lists\/list-private$/, reply: () => ({ body: { ok: true, data: { ...privateList, userAddress: wallet.address } } }) },
        picks([]), catalog,
      ],
    });
    const open = await screen.findByRole("button", { name: "Delete list" });
    expect(open).toHaveAttribute("data-tone", "danger");
    fireEvent.click(open);
    const dialog = within(screen.getByRole("alertdialog", { name: "Delete list" }));
    expect(dialog.getByRole("button", { name: "Delete" })).toHaveAttribute("data-tone", "danger");
    expect(dialog.getByRole("button", { name: "Keep it" })).not.toHaveAttribute("data-tone");
  });

  it("the owner sees it, edits it, and can remove items", async () => {
    const wallet = fakeWallet();
    const own = { ...privateList, userAddress: wallet.address };
    const m = mountShop({
      path: "/shop/my-favorites/list-private",
      who: "web3",
      wallet,
      routes: [
        { method: "GET", path: /^\/v1\/lists\/list-private$/, reply: () => ({ body: { ok: true, data: own } }) },
        picks([`${BOOK.collection}-7`]),
        catalog,
        { method: "POST", path: /^\/v1\/picks\//, reply: () => ({ body: { ok: true, data: { pickedByUser: false } } }) },
        { method: "PUT", path: /^\/v1\/lists\/list-private$/, reply: ({ body }) => ({ body: { ok: true, data: { ...own, name: (body as { name: string }).name } } }) },
      ],
    });
    expect(await screen.findByRole("heading", { name: "Winter fits" })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Remove from list" }));
    await waitFor(() => expect(m.shop.requests.some((r) => r.method === "POST" && (r.body as { unpickedFrom?: string[] })?.unpickedFrom?.[0] === "list-private")).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "Edit list" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Winter 2026" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(m.shop.requests.find((r) => r.method === "PUT")?.body).toEqual({ name: "Winter 2026", private: true, description: "Only for me" }));
  });

  it("removing the last item refreshes My lists too: back on the lists at once, the card counts 0 items and draws no removed artwork", async () => {
    const wallet = fakeWallet();
    const item = `${BOOK.collection}-7`;
    let removed = false;
    const own = () => ({ ...privateList, userAddress: wallet.address, itemsCount: removed ? 0 : 1, previewOfItemIds: removed ? [] : [item] });
    const m = mountShop({
      path: "/shop/my-favorites?tab=lists",
      who: "web3",
      wallet,
      routes: [
        { method: "GET", path: /^\/v1\/lists$/, reply: () => ({ body: { ok: true, data: { results: [own()], total: 1 } } }) },
        { method: "GET", path: /^\/v1\/lists\/list-private$/, reply: () => ({ body: { ok: true, data: own() } }) },
        { method: "GET", path: /^\/v1\/lists\/[^/]+\/picks$/, reply: () => ({ body: { ok: true, data: { results: removed ? [] : [{ itemId: item, createdAt: 1 }], total: removed ? 0 : 1 } } }) },
        { method: "GET", path: /^\/v3\/catalog\/items$/, reply: ({ url }) => ({ body: { data: url.searchParams.getAll("id").map((id) => catalogRow(id.split("-")[1]!, { thumbnail: "https://example.com/item-7.png" })), total: 1 } }) },
        { method: "POST", path: /^\/v1\/picks\//, reply: () => { removed = true; return { body: { ok: true, data: { pickedByUser: false } } }; } },
      ],
    });
    // The Shop's own client keeps data fresh for 30 s, so going back reads the cache unless the removal invalidated it.
    m.client.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false, staleTime: 30_000 } });
    const row = await screen.findByTestId("shop-list-row");
    await waitFor(() => expect(row.querySelector("img")).not.toBeNull());
    expect(row).toHaveTextContent("1 item");
    expect(within(row).getByRole("link")).toHaveAttribute("href", "/shop/my-favorites/list-private");
    // In-app navigation, as the card's link does: the same client and cache.
    await act(() => m.router.navigate("/shop/my-favorites/list-private"));
    fireEvent.click(await screen.findByRole("button", { name: "Remove from list" }));
    fireEvent.click(screen.getByRole("link", { name: "Back to my lists" }));
    await waitFor(() => expect(screen.getByTestId("shop-list-row")).toHaveTextContent("0 items"));
    expect(screen.getByTestId("shop-list-row").querySelector("img")).toBeNull();
  });

  /** The owner's list page with one item, whose unpick answers `unpick`; `removed` once an unpick succeeds. */
  const removable = (unpick: () => FakeReply | Promise<FakeReply>, updatedAt?: (removed: boolean) => number) => {
    const wallet = fakeWallet();
    const item = `${BOOK.collection}-7`;
    const state = { removed: false };
    const own = () => ({ ...privateList, userAddress: wallet.address, ...(updatedAt ? { updatedAt: updatedAt(state.removed) } : {}) });
    const m = mountShop({
      path: "/shop/my-favorites/list-private",
      who: "web3",
      wallet,
      routes: [
        { method: "GET", path: /^\/v1\/lists\/list-private$/, reply: () => ({ body: { ok: true, data: own() } }) },
        { method: "GET", path: /^\/v1\/lists\/[^/]+\/picks$/, reply: () => ({ body: { ok: true, data: { results: state.removed ? [] : [{ itemId: item, createdAt: 1 }], total: state.removed ? 0 : 1 } } }) },
        catalog,
        { method: "POST", path: /^\/v1\/picks\//, reply: unpick },
      ],
    });
    // Each write the page sent: only unpicks of this item from this list are expected.
    const writes = () => m.shop.requests.filter((r) => r.method !== "GET");
    const unpicks = () => writes().filter((r) => (r.body as { unpickedFrom?: string[] })?.unpickedFrom?.[0] === "list-private");
    return { m, state, writes, unpicks };
  };

  it("a removal that fails says why and keeps the item; pressing again retries it", async () => {
    let attempt = 0;
    const page = removable(() => {
      attempt += 1;
      if (attempt === 1) return { status: 503, body: { ok: false, error: "The service is unavailable." } };
      page.state.removed = true;
      return { body: { ok: true, data: { pickedByUser: false } } };
    });
    fireEvent.click(await screen.findByRole("button", { name: "Remove from list" }));
    const failed = await screen.findByTestId("shop-list-remove-failed");
    expect(failed).toHaveAttribute("role", "alert");
    expect(failed).toHaveTextContent("Couldn't remove Item 7 from this list");
    expect(failed).toHaveTextContent("If it's still in the list, you can try again.");
    expect(screen.getAllByTestId("shop-item-card")).toHaveLength(1);
    const again = screen.getByRole("button", { name: "Remove from list" });
    expect(again).not.toHaveAttribute("aria-disabled", "true");
    fireEvent.click(again);
    await waitFor(() => expect(screen.queryAllByTestId("shop-item-card")).toHaveLength(0));
    expect(screen.queryByTestId("shop-list-remove-failed")).toBeNull();
    expect(page.unpicks()).toHaveLength(2);
    expect(page.writes()).toHaveLength(2);
  });

  /**
   * The owner's list page with Items 7, 8 and 9; each unpick waits for `answer(item, reply)`, and a successful one removes
   * it. Item 9 stays, so the list never empties: an empty list shows its empty state, not the alerts.
   */
  const removableThree = () => {
    const wallet = fakeWallet();
    const ids = ["7", "8", "9"].map((n) => `${BOOK.collection}-${n}`);
    const removed = new Set<string>();
    const pending = new Map<string, (reply: FakeReply) => void>();
    const m = mountShop({
      path: "/shop/my-favorites/list-private",
      who: "web3",
      wallet,
      routes: [
        { method: "GET", path: /^\/v1\/lists\/list-private$/, reply: () => ({ body: { ok: true, data: { ...privateList, userAddress: wallet.address } } }) },
        {
          method: "GET",
          path: /^\/v1\/lists\/[^/]+\/picks$/,
          reply: () => {
            const left = ids.filter((id) => !removed.has(id));
            return { body: { ok: true, data: { results: left.map((itemId) => ({ itemId, createdAt: 1 })), total: left.length } } };
          },
        },
        catalog,
        { method: "POST", path: /^\/v1\/picks\//, reply: ({ url }) => new Promise<FakeReply>((resolve) => pending.set(url.pathname.split("/").pop()!, resolve)) },
      ],
    });
    const item = (n: string) => ids.find((id) => id.endsWith(`-${n}`))!;
    /** Answers item `n`'s held unpick: a success removes it from the list, a failure keeps it. */
    const answer = async (n: string, ok: boolean) => {
      await waitFor(() => expect(pending.has(item(n))).toBe(true));
      const resolve = pending.get(item(n))!;
      pending.delete(item(n));
      if (ok) removed.add(item(n));
      await act(async () => resolve(ok ? { body: { ok: true, data: { pickedByUser: false } } } : { status: 503, body: { ok: false, error: "The service is unavailable." } }));
    };
    const card = (name: string) => screen.getAllByTestId("shop-item-card").find((c) => c.textContent?.includes(name));
    const press = (name: string) => fireEvent.click(within(card(name)!).getByRole("button", { name: "Remove from list" }));
    const alerts = () => screen.queryAllByTestId("shop-list-remove-failed").map((a) => a.textContent ?? "");
    /** Item `n` leaves or comes back from elsewhere (another tab), as the next read of the list will show. */
    const elsewhere = (n: string, listed: boolean) => (listed ? removed.delete(item(n)) : removed.add(item(n)));
    return { m, answer, card, press, alerts, elsewhere };
  };

  it.each([
    ["the first removal fails while the second runs", "7", "8"],
    ["the second removal fails while the first runs", "8", "7"],
  ])("%s: its alert names it, outlives the other's success and clears on its retry", async (_, failing, other) => {
    const page = removableThree();
    await screen.findAllByTestId("shop-item-card");
    page.press("Item 7");
    page.press("Item 8");
    await page.answer(failing, false);
    // The other removal is still running: the alert names only the item whose reply failed.
    expect(page.alerts()).toHaveLength(1);
    expect(page.alerts()[0]).toContain(`Couldn't remove Item ${failing} from this list`);
    expect(within(page.card(`Item ${other}`)!).getByRole("button", { name: "Remove from list" })).toHaveAttribute("aria-busy", "true");
    await page.answer(other, true);
    await waitFor(() => expect(page.card(`Item ${other}`)).toBeUndefined());
    // The other item's success and its disappearance leave the failed one's alert in place.
    expect(page.alerts()).toHaveLength(1);
    expect(page.alerts()[0]).toContain(`Couldn't remove Item ${failing} from this list`);
    page.press(`Item ${failing}`);
    await page.answer(failing, true);
    await waitFor(() => expect(page.card(`Item ${failing}`)).toBeUndefined());
    // Item 9 is still listed, so the alerts still render: the retried item's is gone.
    expect(page.card("Item 9")).toBeDefined();
    expect(page.alerts()).toEqual([]);
  });

  it("a failed removal's alert goes once a refreshed list no longer holds the item, and stays gone when it comes back", async () => {
    const page = removableThree();
    page.m.client.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false } });
    await screen.findAllByTestId("shop-item-card");
    page.press("Item 7");
    await page.answer("7", false);
    expect(page.alerts()).toHaveLength(1);
    // Item 7 leaves from elsewhere; the next refresh (Item 8's removal) no longer lists it.
    page.elsewhere("7", false);
    page.press("Item 8");
    await page.answer("8", true);
    await waitFor(() => expect(page.card("Item 7")).toBeUndefined());
    expect(page.alerts()).toEqual([]);
    // It comes back: listed again, with no stale alert.
    page.elsewhere("7", true);
    await act(() => page.m.client.invalidateQueries({ queryKey: ["favorite-list-items"] }));
    await waitFor(() => expect(page.card("Item 7")).toBeDefined());
    expect(page.alerts()).toEqual([]);
  });

  it("a failed removal's alert can be dismissed on its own, the item still listed and removable", async () => {
    const page = removableThree();
    await screen.findAllByTestId("shop-item-card");
    page.press("Item 7");
    page.press("Item 8");
    await page.answer("7", false);
    await page.answer("8", false);
    expect(page.alerts()).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss the alert about Item 7" }));
    expect(page.alerts()).toHaveLength(1);
    expect(page.alerts()[0]).toContain("Couldn't remove Item 8 from this list");
    expect(page.card("Item 7")).toBeDefined();
    expect(within(page.card("Item 7")!).getByRole("button", { name: "Remove from list" })).not.toHaveAttribute("aria-disabled", "true");
  });

  it.each([
    ["the items", "picks", "shop-list-refresh-failed"],
    ["the header", "list", "shop-list-head-refresh-failed"],
  ])("a removal that worked keeps the page when re-reading %s fails, and its retry reads again without a second removal", async (_, which, notice) => {
    const wallet = fakeWallet();
    const item = `${BOOK.collection}-7`;
    let removed = false;
    let failing = true;
    const failed = { status: 503, body: { ok: false, error: "The service is unavailable." } };
    const m = mountShop({
      path: "/shop/my-favorites/list-private",
      who: "web3",
      wallet,
      routes: [
        {
          method: "GET",
          path: /^\/v1\/lists\/list-private$/,
          reply: () => (which === "list" && removed && failing ? failed : { body: { ok: true, data: { ...privateList, userAddress: wallet.address } } }),
        },
        {
          method: "GET",
          path: /^\/v1\/lists\/[^/]+\/picks$/,
          reply: () =>
            which === "picks" && removed && failing
              ? failed
              : { body: { ok: true, data: { results: removed ? [] : [{ itemId: item, createdAt: 1 }], total: removed ? 0 : 1 } } },
        },
        catalog,
        { method: "POST", path: /^\/v1\/picks\//, reply: () => ((removed = true), { body: { ok: true, data: { pickedByUser: false } } }) },
      ],
    });
    m.client.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false } });
    fireEvent.click(await screen.findByRole("button", { name: "Remove from list" }));
    const shown = await screen.findByTestId(notice);
    // The removed item is off the page, the list is still shown (its header and its empty state), and no error page.
    expect(screen.queryAllByTestId("shop-item-card")).toHaveLength(0);
    expect(screen.getByTestId("shop-empty")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: privateList.name })).toBeInTheDocument();
    expect(screen.queryByTestId("shop-list-error")).toBeNull();
    failing = false;
    fireEvent.click(within(shown).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByTestId(notice)).toBeNull());
    expect(m.shop.requests.filter((r) => r.method === "POST")).toHaveLength(1);
  });

  it("a failed removal's alert belongs to its list: another list opened next shows none", async () => {
    const wallet = fakeWallet();
    const item = `${BOOK.collection}-7`;
    const lists: Record<string, ReturnType<typeof list>> = {
      "list-private": { ...privateList, userAddress: wallet.address },
      "list-other": list({ id: "list-other", name: "Summer fits", description: "Also mine", isPrivate: true, userAddress: wallet.address }),
    };
    const m = mountShop({
      path: "/shop/my-favorites/list-private",
      who: "web3",
      wallet,
      routes: [
        { method: "GET", path: /^\/v1\/lists\/list-[a-z]+$/, reply: ({ url }) => ({ body: { ok: true, data: lists[url.pathname.split("/").pop()!] } }) },
        { method: "GET", path: /^\/v1\/lists\/[^/]+\/picks$/, reply: () => ({ body: { ok: true, data: { results: [{ itemId: item, createdAt: 1 }], total: 1 } } }) },
        catalog,
        { method: "POST", path: /^\/v1\/picks\//, reply: () => ({ status: 503, body: { ok: false, error: "The service is unavailable." } }) },
      ],
    });
    fireEvent.click(await screen.findByRole("button", { name: "Remove from list" }));
    expect(await screen.findByTestId("shop-list-remove-failed")).toHaveTextContent("Couldn't remove Item 7 from this list");
    await act(() => m.router.navigate("/shop/my-favorites/list-other"));
    expect(await screen.findByRole("heading", { name: "Summer fits" })).toBeInTheDocument();
    await screen.findAllByTestId("shop-item-card");
    expect(screen.queryByTestId("shop-list-remove-failed")).toBeNull();
  });

  it("a failed removal's alert belongs to its viewer: another account signed in on the same page shows none", async () => {
    const wallet = fakeWallet();
    const item = `${BOOK.collection}-7`;
    // A shared list, so another account can read it too.
    const shared = { ...privateList, isPrivate: false, userAddress: wallet.address };
    const m = mountShop({
      path: "/shop/my-favorites/list-private",
      who: "web3",
      wallet,
      routes: [
        { method: "GET", path: /^\/v1\/lists\/list-private$/, reply: () => ({ body: { ok: true, data: shared } }) },
        { method: "GET", path: /^\/v1\/lists\/[^/]+\/picks$/, reply: () => ({ body: { ok: true, data: { results: [{ itemId: item, createdAt: 1 }], total: 1 } } }) },
        catalog,
        { method: "POST", path: /^\/v1\/picks\//, reply: () => ({ status: 503, body: { ok: false, error: "The service is unavailable." } }) },
      ],
    });
    fireEvent.click(await screen.findByRole("button", { name: "Remove from list" }));
    expect(await screen.findByTestId("shop-list-remove-failed")).toBeInTheDocument();
    // The other account's header and items are already read and fresh, so the page draws them at once, with no loading
    // screen in between that would remount the list on its own.
    const other = "0x00000000000000000000000000000000000000c1";
    m.client.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false, staleTime: 60_000 } });
    const read = await m.client.fetchQuery({ queryKey: ["favorite-list", "list-private", other], queryFn: () => getList(m.shop.client, "list-private", other) });
    await m.client.fetchInfiniteQuery(listItemsQuery(read, other));
    // The same page, client and router, with another account's session.
    m.rerender(
      <QueryClientProvider client={m.client}>
        <ShopWalletProvider host={{ ...m.host, identity: testIdentity(other) }}>
          <ShopManaHeldContext.Provider value={null}>
            <RouterProvider router={m.router} />
          </ShopManaHeldContext.Provider>
        </ShopWalletProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove from list" })).toBeNull());
    await screen.findAllByTestId("shop-item-card");
    expect(screen.queryByTestId("shop-list-remove-failed")).toBeNull();
  });

  it.each([403, 404])("a list whose items read is refused (%i) stays hidden through a failed read, until a read succeeds", async (status) => {
    const wallet = fakeWallet();
    let picks: "seven" | "refused" | "down" | "eight" = "seven";
    const m = mountShop({
      path: "/shop/my-favorites/list-private",
      who: "web3",
      wallet,
      routes: [
        { method: "GET", path: /^\/v1\/lists\/list-private$/, reply: () => ({ body: { ok: true, data: { ...privateList, userAddress: wallet.address } } }) },
        {
          method: "GET",
          path: /^\/v1\/lists\/[^/]+\/picks$/,
          reply: () =>
            picks === "refused"
              ? { status, body: { ok: false, error: "Not found." } }
              : picks === "down"
                ? { status: 503, body: { ok: false, error: "The service is unavailable." } }
                : { body: { ok: true, data: { results: [{ itemId: `${BOOK.collection}-${picks === "seven" ? 7 : 8}`, createdAt: 1 }], total: 1 } } },
        },
        catalog,
      ],
    });
    // The header stays as it was read; only the items are read again.
    m.client.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false, staleTime: 60_000 } });
    const reread = () => act(() => m.client.invalidateQueries({ queryKey: ["favorite-list-items"] }));
    await screen.findAllByTestId("shop-item-card");
    picks = "refused";
    await reread();
    expect(await screen.findByTestId("shop-list-unavailable")).toBeInTheDocument();
    expect(screen.queryAllByTestId("shop-item-card")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Remove from list" })).toBeNull();
    expect(screen.queryByTestId("shop-list-refresh-failed")).toBeNull();
    // A failed read after the refusal brings nothing back.
    picks = "down";
    await reread();
    await act(async () => {});
    expect(screen.getByTestId("shop-list-unavailable")).toBeInTheDocument();
    expect(screen.queryAllByTestId("shop-item-card")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Remove from list" })).toBeNull();
    // A read that succeeds draws what it read, and only that.
    picks = "eight";
    await reread();
    await waitFor(() => expect(screen.getAllByTestId("shop-item-card")).toHaveLength(1));
    expect(screen.getByTestId("shop-item-card")).toHaveTextContent("Item 8");
    expect(screen.queryByTestId("shop-list-unavailable")).toBeNull();
  });

  it("a removal that succeeds after the list was refused does not bring its items back", async () => {
    const wallet = fakeWallet();
    let refused = false;
    let held = false;
    let answer!: (reply: FakeReply) => void;
    const m = mountShop({
      path: "/shop/my-favorites/list-private",
      who: "web3",
      wallet,
      routes: [
        { method: "GET", path: /^\/v1\/lists\/list-private$/, reply: () => ({ body: { ok: true, data: { ...privateList, userAddress: wallet.address } } }) },
        {
          method: "GET",
          path: /^\/v1\/lists\/[^/]+\/picks$/,
          reply: () =>
            held
              ? new Promise<FakeReply>(() => {})
              : refused
                ? { status: 403, body: { ok: false, error: "Forbidden." } }
                : { body: { ok: true, data: { results: [7, 8].map((n) => ({ itemId: `${BOOK.collection}-${n}`, createdAt: 1 })), total: 2 } } },
        },
        catalog,
        { method: "POST", path: /^\/v1\/picks\//, reply: () => new Promise<FakeReply>((resolve) => (answer = resolve)) },
      ],
    });
    m.client.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false, staleTime: 60_000 } });
    await waitFor(() => expect(screen.getAllByTestId("shop-item-card")).toHaveLength(2));
    fireEvent.click(within(screen.getAllByTestId("shop-item-card")[0]!).getByRole("button", { name: "Remove from list" }));
    await waitFor(() => expect(answer).toBeDefined());
    refused = true;
    await act(() => m.client.invalidateQueries({ queryKey: ["favorite-list-items"] }));
    expect(await screen.findByTestId("shop-list-unavailable")).toBeInTheDocument();
    // The re-read the removal asks for is held, so the page shows what the removal itself left.
    held = true;
    await act(async () => answer({ body: { ok: true, data: { pickedByUser: false } } }));
    await act(async () => {});
    expect(screen.getByTestId("shop-list-unavailable")).toBeInTheDocument();
    expect(screen.queryAllByTestId("shop-item-card")).toHaveLength(0);
    expect(screen.queryByTestId("shop-empty")).toBeNull();
  });

  it("a list whose header read is refused stays hidden through a failed read, and draws only new items once readable again", async () => {
    const wallet = fakeWallet();
    let head: "ok" | "refused" | "down" = "ok";
    let item = 7;
    const m = mountShop({
      path: "/shop/my-favorites/list-private",
      who: "web3",
      wallet,
      routes: [
        {
          method: "GET",
          path: /^\/v1\/lists\/list-private$/,
          reply: () =>
            head === "refused"
              ? { status: 404, body: { ok: false, error: "Not found." } }
              : head === "down"
                ? { status: 503, body: { ok: false, error: "The service is unavailable." } }
                : { body: { ok: true, data: { ...privateList, userAddress: wallet.address } } },
        },
        { method: "GET", path: /^\/v1\/lists\/[^/]+\/picks$/, reply: () => ({ body: { ok: true, data: { results: [{ itemId: `${BOOK.collection}-${item}`, createdAt: 1 }], total: 1 } } }) },
        catalog,
      ],
    });
    m.client.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false, staleTime: 60_000 } });
    const reread = () => act(() => m.client.invalidateQueries({ queryKey: ["favorite-list"] }));
    await screen.findAllByTestId("shop-item-card");
    head = "refused";
    await reread();
    expect(await screen.findByTestId("shop-list-unavailable")).toBeInTheDocument();
    expect(screen.queryAllByTestId("shop-item-card")).toHaveLength(0);
    head = "down";
    await reread();
    await act(async () => {});
    expect(screen.getByTestId("shop-list-unavailable")).toBeInTheDocument();
    expect(screen.queryAllByTestId("shop-item-card")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Remove from list" })).toBeNull();
    // Readable again, with other picks: the items read before the refusal are never drawn.
    head = "ok";
    item = 8;
    await reread();
    await waitFor(() => expect(screen.getAllByTestId("shop-item-card")).toHaveLength(1));
    expect(screen.getByTestId("shop-item-card")).toHaveTextContent("Item 8");
  });

  it.each([
    ["the refresh drops the item before its removal fails", true],
    ["its removal fails before the refresh drops it", false],
  ])("a failed removal of an item a refresh no longer lists leaves no alert, also once it comes back: %s", async (_, refreshFirst) => {
    const page = removableThree();
    page.m.client.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false } });
    await screen.findAllByTestId("shop-item-card");
    page.press("Item 7");
    const refresh = async () => {
      page.elsewhere("7", false);
      await act(() => page.m.client.invalidateQueries({ queryKey: ["favorite-list-items"] }));
      await waitFor(() => expect(page.card("Item 7")).toBeUndefined());
    };
    if (refreshFirst) await refresh();
    await page.answer("7", false);
    if (!refreshFirst) await refresh();
    expect(page.alerts()).toEqual([]);
    page.elsewhere("7", true);
    await act(() => page.m.client.invalidateQueries({ queryKey: ["favorite-list-items"] }));
    await waitFor(() => expect(page.card("Item 7")).toBeDefined());
    expect(page.alerts()).toEqual([]);
  });

  describe("a list of more items than one read brings", () => {
    /** The owner's list of `count` items, newest first; `reads` are the offsets asked for. */
    function longList(count: number, { listed = () => true, answer }: { listed?: (n: number) => boolean; answer?: (offset: number) => FakeReply | Promise<FakeReply> | undefined } = {}) {
      const wallet = fakeWallet();
      const reads: number[] = [];
      const removed = new Set<string>();
      const ids = Array.from({ length: count }, (_, n) => `${BOOK.collection}-${n + 100}`);
      const m = mountShop({
        path: "/shop/my-favorites/list-private",
        who: "web3",
        wallet,
        routes: [
          { method: "GET", path: /^\/v1\/lists\/list-private$/, reply: () => ({ body: { ok: true, data: { ...privateList, userAddress: wallet.address } } }) },
          {
            method: "GET",
            path: /^\/v1\/lists\/[^/]+\/picks$/,
            reply: ({ url }) => {
              const offset = Number(url.searchParams.get("offset") ?? 0);
              reads.push(offset);
              const left = ids.filter((id) => !removed.has(id));
              const page = left.slice(offset, offset + Number(url.searchParams.get("limit")));
              return answer?.(offset) ?? { body: { ok: true, data: { results: page.map((itemId) => ({ itemId, createdAt: 1 })), total: left.length } } };
            },
          },
          {
            method: "GET",
            path: /^\/v3\/catalog\/items$/,
            reply: ({ url }) => {
              const rows = url.searchParams.getAll("id").map((id) => id.split("-")[1]!).filter((n) => listed(Number(n) - 100)).map((n) => catalogRow(n));
              return { body: { data: rows, total: rows.length } };
            },
          },
          { method: "POST", path: /^\/v1\/picks\//, reply: ({ url }) => (removed.add(url.pathname.split("/").pop()!), { body: { ok: true, data: { pickedByUser: false } } }) },
        ],
      });
      m.client.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false, staleTime: 60_000 } });
      const cards = () => screen.queryAllByTestId("shop-item-card");
      return { m, reads, cards, more: () => screen.queryByTestId("load-more") };
    }

    it("Load more brings the rest, once each, and goes", async () => {
      const { reads, cards, more } = longList(103);
      await waitFor(() => expect(cards()).toHaveLength(100));
      fireEvent.click(more()!);
      await waitFor(() => expect(cards()).toHaveLength(103));
      expect(new Set(cards().map((card) => card.textContent)).size).toBe(103);
      expect(reads).toEqual([0, 100]);
      expect(more()).toBeNull();
    });

    it("a list that fits one read offers no more", async () => {
      const { cards, more } = longList(2);
      await waitFor(() => expect(cards()).toHaveLength(2));
      expect(more()).toBeNull();
    });

    it("an item on a later page can be removed, and the pages are read again without a gap", async () => {
      const { reads, cards, more } = longList(103);
      await waitFor(() => expect(cards()).toHaveLength(100));
      fireEvent.click(more()!);
      await waitFor(() => expect(cards()).toHaveLength(103));
      reads.length = 0;
      const last = cards()[102]!;
      expect(last).toHaveTextContent("Item 202");
      fireEvent.click(within(last).getByText("Remove from list", { selector: "button *, button" }));
      await waitFor(() => expect(reads).toEqual([0, 100]));
      await waitFor(() => expect(cards()).toHaveLength(102));
      expect(more()).toBeNull();
    });

    it("a next page that fails keeps the items and offers to try it again, with no word about a refresh", async () => {
      let down = true;
      const { reads, cards, more } = longList(103, { answer: (offset) => (down && offset > 0 ? { status: 503, body: { ok: false, error: "The service is unavailable." } } : undefined) });
      await waitFor(() => expect(cards()).toHaveLength(100));
      fireEvent.click(more()!);
      await waitFor(() => expect(more()).toHaveTextContent("Try again"));
      expect(cards()).toHaveLength(100);
      expect(screen.queryByTestId("shop-list-refresh-failed")).toBeNull();
      down = false;
      fireEvent.click(more()!);
      await waitFor(() => expect(cards()).toHaveLength(103));
      expect(reads).toEqual([0, 100, 100]);
    });

    describe("read again", () => {
      const down: FakeReply = { status: 503, body: { ok: false, error: "The service is unavailable." } };
      const notice = () => screen.queryByTestId("shop-list-refresh-failed");
      let reply: (reply: FakeReply) => void;
      let held: boolean;
      let page: ReturnType<typeof longList>;

      beforeEach(async () => {
        held = false;
        page = longList(103, { answer: (offset) => (offset > 0 ? down : held ? new Promise((resolve) => (reply = resolve)) : undefined) });
        await waitFor(() => expect(page.cards()).toHaveLength(100));
        held = true;
      });

      /** Starts a refresh, which waits for `reply`. */
      const refresh = async (start: () => void) => {
        const before = page.reads.length;
        start();
        await waitFor(() => expect(page.reads).toHaveLength(before + 1));
        await act(async () => {});
      };
      const invalidate = () => void page.m.client.invalidateQueries({ queryKey: ["favorite-list-items"] });

      it("after a next page failed, it says nothing about the refresh until that fails too", async () => {
        fireEvent.click(page.more()!);
        await waitFor(() => expect(page.more()).toHaveTextContent("Try again"));
        await refresh(invalidate);
        expect(notice()).toBeNull();
        await act(async () => reply(down));
        await waitFor(() => expect(notice()).toBeInTheDocument());
      });

      it("a refresh that failed keeps its notice while it is tried again, until that works", async () => {
        await refresh(invalidate);
        await act(async () => reply(down));
        await waitFor(() => expect(notice()).toBeInTheDocument());
        await refresh(() => fireEvent.click(within(notice()!).getByRole("button", { name: "Try again" })));
        expect(notice()).toBeInTheDocument();
        await act(async () => reply({ body: { ok: true, data: { results: [], total: 0 } } }));
        await waitFor(() => expect(notice()).toBeNull());
      });
    });

    it("a next page that is refused hides the whole list", async () => {
      const { cards, more } = longList(103, { answer: (offset) => (offset > 0 ? { status: 403, body: { ok: false, error: "Forbidden." } } : undefined) });
      await waitFor(() => expect(cards()).toHaveLength(100));
      fireEvent.click(more()!);
      expect(await screen.findByTestId("shop-list-unavailable")).toBeInTheDocument();
      expect(cards()).toHaveLength(0);
      expect(more()).toBeNull();
    });

    it("a first page of items the Shop no longer lists is not an empty list", async () => {
      const { cards, more } = longList(103, { listed: (n) => n >= 100 });
      await waitFor(() => expect(more()).toBeInTheDocument());
      expect(screen.queryByTestId("shop-empty")).toBeNull();
      fireEvent.click(more()!);
      await waitFor(() => expect(cards()).toHaveLength(3));
    });
  });

  it("a second press while the removal runs sends nothing: one unpick, its button busy until it settles", async () => {
    let answer!: (reply: FakeReply) => void;
    const page = removable(() => new Promise<FakeReply>((resolve) => (answer = resolve)));
    fireEvent.click(await screen.findByRole("button", { name: "Remove from list" }));
    await waitFor(() => expect(page.unpicks()).toHaveLength(1));
    const busy = screen.getByRole("button", { name: "Remove from list" });
    expect(busy).toHaveAttribute("aria-disabled", "true");
    expect(busy).toHaveAttribute("aria-busy", "true");
    fireEvent.click(busy);
    fireEvent.click(busy);
    await act(async () => {});
    expect(page.writes()).toHaveLength(1);
    page.state.removed = true;
    await act(async () => answer({ body: { ok: true, data: { pickedByUser: false } } }));
    await waitFor(() => expect(screen.queryAllByTestId("shop-item-card")).toHaveLength(0));
    expect(page.writes()).toHaveLength(1);
  });

  it("a removal refreshes the header's Last updated, staying on the list", async () => {
    const now = Date.now();
    const page = removable(
      () => {
        page.state.removed = true;
        return { body: { ok: true, data: { pickedByUser: false } } };
      },
      (removed) => (removed ? now : now - 2 * 86_400_000),
    );
    // The Shop's own client keeps data fresh for 30 s, so the header reads its cache unless the removal invalidated it.
    page.m.client.setDefaultOptions({ queries: { retry: false, refetchOnWindowFocus: false, staleTime: 30_000 } });
    expect(await screen.findByText(/2 days ago/)).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Remove from list" }));
    expect(await screen.findByText(/less than a minute ago/)).toBeInTheDocument();
    expect(screen.queryByText(/2 days ago/)).toBeNull();
    expect(screen.getByRole("heading", { name: "Winter fits" })).toBeInTheDocument();
  });

  it("a shared list is readable by any web3 visitor, without edit controls", async () => {
    mountShop({
      path: "/shop/my-favorites/list-shared",
      who: "web3",
      routes: [{ method: "GET", path: /^\/v1\/lists\/list-shared$/, reply: () => ({ body: { ok: true, data: LISTS[2] } }) }, picks([`${BOOK.collection}-7`]), catalog],
    });
    expect(await screen.findByRole("heading", { name: "Party pack" })).toBeInTheDocument();
    expect(await screen.findAllByTestId("shop-item-card")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Edit list" })).toBeNull();
    expect(screen.getByRole("button", { name: "Copy link" })).toBeInTheDocument();
  });

  it("the default list is never shown as someone else's", async () => {
    const m = mountShop({ path: `/shop/my-favorites/${DEFAULT_LIST_ID}`, who: "signedOut", routes: [{ method: "GET", path: /^\/v1\/lists\/[^/]+$/, reply: () => ({ body: { ok: true, data: LISTS[0] } }) }] });
    expect(await screen.findByText("Get Started")).toBeInTheDocument();
    expect(m.shop.requests.some((r) => r.url.pathname.endsWith("/picks"))).toBe(false);
  });
});

describe("loading states", () => {
  it("each page says what it is loading while its reads are in flight", async () => {
    const { PENDING } = await import("@/features/shop/market/testing");
    const pending = (path: RegExp, method = "GET"): FakeRoute => ({ method, path, reply: PENDING });
    let view = mountShop({ path: "/shop/my-items", who: "web3", routes: [pending(/^\/v1\/nfts$/), pending(/^\/v3\/catalog\/importable$/)] });
    // My Items loads as the catalogue does: skeleton cards in its grid, announced as loading.
    const owned = await screen.findByRole("status", { name: "Loading your wearables…" });
    expect(within(owned).getAllByTestId("skeleton-card").length).toBeGreaterThan(0);
    view.unmount();
    view = mountShop({ path: "/shop/rankings", who: "web3", routes: [pending(/^\/v1\/volume\//), pending(/^\/v1\/rankings\//)] });
    expect(await screen.findByText("Loading rankings…")).toBeInTheDocument();
    view.unmount();
    view = mountShop({ path: "/shop/my-favorites/list-shared", who: "web3", routes: [pending(/^\/v1\/lists\/list-shared$/)] });
    expect(await screen.findByText("Loading the list…")).toBeInTheDocument();
    view.unmount();
    mountShop({ path: `/shop/token/${BOOK.collection}/1/bids`, who: "web3", routes: [pending(/^\/v1\/nfts$/)] });
    expect(await screen.findByText("Loading the item…")).toBeInTheDocument();
  });
});
