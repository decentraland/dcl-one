// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { onlineManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { resetShopQueries } from "@shop/discovery/queryCache";
import { landTokenId } from "@shop/land/contracts";
import { isMyLand } from "@shop/land/my-land";
import { DAY, estateResult, parcelResult, rentalListing, saleOrder } from "@/features/shop/land/fixtures";
import { FIXTURE_NOW } from "@/features/shop/market/fixtures";
import { fakeWallet, type FakeRoute } from "@/features/shop/market/testing";
import { mountShop } from "./market-test-harness";

const TX = `0x${"7".repeat(64)}`;
const LAND = parcelResult().nft.contractAddress;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: FIXTURE_NOW, shouldAdvanceTime: true });
  localStorage.clear();
  resetShopQueries();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const importable: FakeRoute = { method: "GET", path: /^\/v3\/catalog\/importable$/, reply: () => ({ body: { data: [] } }) };
const nfts = (rows: ReturnType<typeof parcelResult>[]): FakeRoute => ({
  method: "GET",
  path: /^\/v1\/nfts$/,
  reply: ({ url }) => {
    const ids = url.searchParams.getAll("id");
    const all = ids.length ? rows.filter((r) => ids.includes(r.nft.id.toLowerCase())) : rows;
    const skip = Number(url.searchParams.get("skip") ?? 0);
    return { body: { data: all.slice(skip, skip + Number(url.searchParams.get("first") ?? 100)), total: all.length } };
  },
});
const rentals = (results: ReturnType<typeof rentalListing>[]): FakeRoute => ({ method: "GET", path: /^\/v1\/rentals-listings$/, reply: () => ({ body: { ok: true, data: { results, total: results.length } } }) });
const running: FakeRoute = {
  method: "GET",
  path: /^\/v1\/rentals\/0x[0-9a-f]{40}$/,
  reply: () => ({ body: { ok: true, data: { lessorRentals: [], tenantRentals: [{ id: `${TX}:3`, contractAddress: LAND, tokenId: landTokenId(12, -4) }] } } }),
};
const rented = rentalListing({ id: "now", status: "executed", startedAt: FIXTURE_NOW - DAY, rentedDays: 7 });

describe("My items › LAND", () => {
  it("shows the parcels and estates it owns together, as the LAND page's cards, with no search nor filters over them", async () => {
    const m = mountShop({ path: "/shop/my-items?section=land", who: "web3", routes: [nfts([parcelResult({ order: saleOrder(`${500n * 10n ** 18n}`) }), estateResult()]), importable] });
    const cards = await screen.findAllByTestId("land-card");
    expect(cards).toHaveLength(2);
    expect(within(cards[0]!).getByText("500")).toBeInTheDocument();
    expect(within(cards[0]!).getAllByRole("link")[0]).toHaveAttribute("href", `/shop/token/${LAND}/${landTokenId(12, -4)}`);
    expect(screen.queryByTestId("land-card-buy")).toBeNull();
    expect(screen.queryByRole("searchbox", { name: "Search your items" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "On Sale" })).toBeNull();
    const query = m.shop.requests.find((r) => r.url.pathname.endsWith("/v1/nfts"))!.url.searchParams;
    expect([query.get("isLand"), query.get("category"), query.get("sortBy")]).toEqual(["true", null, "newest"]);
  });

  it("asks for the next LAND after the ones it shows", async () => {
    const m = mountShop({ path: "/shop/my-items?section=land", who: "web3", routes: [nfts(Array.from({ length: 60 }, (_, i) => parcelResult({ x: i, y: 1 }))), importable] });
    expect(await screen.findAllByTestId("land-card")).toHaveLength(48);
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => expect(screen.getAllByTestId("land-card")).toHaveLength(60));
    expect(m.shop.requests.filter((r) => r.url.pathname.endsWith("/v1/nfts")).map((r) => r.url.searchParams.get("skip"))).toEqual(["0", "48"]);
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("opens Rented from its pill and keeps it in the address; another section leaves it", async () => {
    const m = mountShop({ path: "/shop/my-items?section=land", who: "web3", routes: [nfts([parcelResult()]), rentals([rented, rentalListing({ id: "old", status: "claimed", startedAt: FIXTURE_NOW - 90 * DAY, rentedDays: 30 })]), running, importable] });
    await screen.findByTestId("land-card");
    expect(m.shop.requests.some((r) => r.url.pathname.includes("rentals"))).toBe(false);
    fireEvent.click(screen.getByRole("tab", { name: "Rented" }));
    const cards = await screen.findAllByTestId("rented-land");
    expect(cards).toHaveLength(2);
    const card = within(cards[0]!);
    expect(card.getByText(/^Rented until \w{3} \d{1,2}, \d{4} · 7 days · 14 MANA$/)).toBeInTheDocument();
    expect(card.getByRole("link", { name: "View transaction" })).toHaveAttribute("href", `https://etherscan.io/tx/${TX}`);
    expect(card.getByRole("link", { name: /Manage LAND/ })).toHaveAttribute("href", "/download/creator-hub");
    expect(within(screen.getByRole("region", { name: "Past rentals" })).getByText(/· 30 days · 30 MANA$/)).toBeInTheDocument();
    expect(m.router.state.location.search).toBe("?section=land&tab=rented");
    fireEvent.click(screen.getByRole("button", { name: "Bids" }));
    await waitFor(() => expect(m.router.state.location.search).toBe("?section=bids"));
  });

  describe("a LAND's operator, which the account may name as it rents", () => {
    const operated = (operator: string): FakeRoute => ({ ...running, reply: () => ({ body: { ok: true, data: { lessorRentals: [], tenantRentals: [{ id: `${TX}:3`, contractAddress: LAND, tokenId: landTokenId(12, -4), operator }] } } }) });
    const open = (operator: string) => mountShop({ path: "/shop/my-items?section=land&tab=rented", who: "web3", routes: [nfts([parcelResult()]), rentals([rented]), operated(operator), importable] });

    it("promises nothing to do on it when it is another wallet", async () => {
      open(`0x${"9".repeat(40)}`);
      const card = within(await screen.findByTestId("rented-land"));
      expect(card.getByRole("link", { name: "View transaction" })).toBeInTheDocument();
      expect(card.queryByText(/Here is what you can do with it/)).toBeNull();
      expect(card.queryByRole("link", { name: /Manage LAND/ })).toBeNull();
    });

    it("says what to do with it when it is the account itself, however its address is written", async () => {
      open(fakeWallet().address.replace(/[a-f]/g, (letter) => letter.toUpperCase()));
      const card = within(await screen.findByTestId("rented-land"));
      expect(card.getByRole("link", { name: "View transaction" })).toBeInTheDocument();
      expect(card.getByText(/Here is what you can do with it/)).toBeInTheDocument();
      expect(card.getByRole("link", { name: /Manage LAND/ })).toBeInTheDocument();
    });
  });

  it("lands on Rented from the old Marketplace's section, and goes back to My LANDs", async () => {
    const m = mountShop({ path: "/shop/my-items?section=on_rent", who: "web3", routes: [nfts([parcelResult()]), rentals([rented]), running, importable] });
    expect(await screen.findByTestId("rented-land")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "My LANDs" }));
    expect(await screen.findByTestId("land-card")).toBeInTheDocument();
    expect(m.router.state.location.search).toBe("?section=land");
  });

  it("with no LAND, each pill leads to the LAND page: what is for sale, or for rent", async () => {
    mountShop({ path: "/shop/my-items?section=land", who: "web3", routes: [nfts([]), rentals([]), importable] });
    expect(await screen.findByRole("link", { name: "See LAND for sale" })).toHaveAttribute("href", "/shop/lands");
    fireEvent.click(screen.getByRole("tab", { name: "Rented" }));
    expect(await screen.findByRole("link", { name: "See LAND for rent" })).toHaveAttribute("href", "/shop/lands?onlyOnRent=true");
  });

  it("says what could not be read, and reads it again", async () => {
    let down = true;
    const flaky: FakeRoute = { method: "GET", path: /^\/v1\/rentals-listings$/, reply: () => (down ? { status: 500, body: { ok: false, message: "boom" } } : { body: { ok: true, data: { results: [rented], total: 1 } } }) };
    mountShop({ path: "/shop/my-items?section=land&tab=rented", who: "web3", routes: [nfts([parcelResult()]), flaky, running, importable] });
    const retry = await screen.findByRole("button", { name: /try again|retry/i }, { timeout: 10_000 });
    expect(screen.getByText("We couldn't load the LAND you rented.")).toBeInTheDocument();
    down = false;
    fireEvent.click(retry);
    expect(await screen.findByTestId("rented-land")).toBeInTheDocument();
  });

  it("keeps the LAND it shows when the next page can't be read, and asks for that page again", async () => {
    let down = true;
    const all = nfts(Array.from({ length: 60 }, (_, i) => parcelResult({ x: i, y: 1 })));
    const flaky: FakeRoute = { ...all, reply: (request) => (down && request.url.searchParams.get("skip") === "48" ? { status: 500, body: { ok: false, message: "boom" } } : all.reply(request)) };
    mountShop({ path: "/shop/my-items?section=land", who: "web3", routes: [flaky, importable] });
    expect(await screen.findAllByTestId("land-card")).toHaveLength(48);
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByText("We couldn't load more of your LAND.", undefined, { timeout: 10_000 })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toHaveFocus();
    expect(screen.getAllByTestId("land-card")).toHaveLength(48);
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    down = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.getByRole("button", { name: "Loading…" })).toBeInTheDocument();
    expect(screen.queryByText("We couldn't load more of your LAND.")).toBeNull();
    await waitFor(() => expect(screen.getAllByTestId("land-card")).toHaveLength(60));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(within(screen.getAllByTestId("land-card")[48]!).getAllByRole("link")[0]).toHaveFocus();
  });

  it("asks for the next LAND once the ones it shows are read again, when it is asked meanwhile", async () => {
    let rows = Array.from({ length: 60 }, (_, i) => parcelResult({ x: i, y: 1 }));
    let answer = () => {};
    let held: Promise<void> | null = null;
    const slow: FakeRoute = { ...nfts([]), reply: async (request) => (await held, nfts(rows).reply(request)) };
    const m = mountShop({ path: "/shop/my-items?section=land", who: "web3", routes: [slow, importable] });
    expect(await screen.findAllByTestId("land-card")).toHaveLength(48);
    // It bought one, which comes first.
    rows = [parcelResult({ x: 99, y: 9 }), ...rows];
    held = new Promise((resolve) => (answer = resolve));
    act(() => void m.client.invalidateQueries({ predicate: isMyLand }));
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByRole("button", { name: "Loading…" })).toBeInTheDocument();
    answer();
    await waitFor(() => expect(screen.getAllByTestId("land-card")).toHaveLength(61));
    expect(m.shop.requests.filter((r) => r.url.pathname.endsWith("/v1/nfts")).map((r) => r.url.searchParams.get("skip"))).toEqual(["0", "0", "48"]);
    expect(within(screen.getAllByTestId("land-card")[0]!).getAllByRole("link")[0]).toHaveAttribute("href", `/shop/token/${LAND}/${landTokenId(99, 9)}`);
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  /** 60 LANDs shown up to the 48th, then one more bought, which comes first; `state` answers from then on. */
  async function bought(state: { down: boolean }) {
    let rows = Array.from({ length: 60 }, (_, i) => parcelResult({ x: i, y: 1 }));
    const route: FakeRoute = { ...nfts([]), reply: (request) => (state.down ? { status: 500, body: { ok: false, message: "boom" } } : nfts(rows).reply(request)) };
    const m = mountShop({ path: "/shop/my-items?section=land", who: "web3", routes: [route, importable] });
    expect(await screen.findAllByTestId("land-card")).toHaveLength(48);
    rows = [parcelResult({ x: 99, y: 9 }), ...rows];
    return { ...m, skips: () => m.shop.requests.filter((r) => r.url.pathname.endsWith("/v1/nfts")).map((r) => r.url.searchParams.get("skip")) };
  }
  const links = (cards = screen.getAllByTestId("land-card")) => cards.map((land) => within(land).getAllByRole("link")[0]!.getAttribute("href"));
  async function waitForLinks(checkCount: (count: number) => void) {
    // The previous page stays mounted during pagination. Read each card's link once the new page is present.
    const cards = await waitFor(() => {
      const visible = screen.getAllByTestId("land-card");
      checkCount(visible.length);
      return visible;
    });
    return links(cards);
  }
  const BOUGHT = `/shop/token/${LAND}/${landTokenId(99, 9)}`;

  it("reads the LAND it shows again before the next, when the last read of it failed", async () => {
    const state = { down: false };
    const m = await bought(state);
    state.down = true;
    await act(() => m.client.invalidateQueries({ predicate: isMyLand }));
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    // Still down: the LAND shown stays, and what it was asked for says that it failed.
    expect(await screen.findByText("We couldn't load more of your LAND.")).toBeInTheDocument();
    expect(links()).toHaveLength(48);
    state.down = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.getByRole("button", { name: "Loading…" })).toBeInTheDocument();
    const loaded = await waitForLinks((count) => expect(count).toBe(61));
    expect(new Set(loaded).size).toBe(61);
    expect(loaded[0]).toBe(BOUGHT);
    expect(m.skips()).toEqual(["0", "0", "0", "0", "48"]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("asks for no next LAND by itself when the tab is opened again after that failed", async () => {
    const state = { down: false };
    const m = await bought(state);
    state.down = true;
    await act(() => m.client.invalidateQueries({ predicate: isMyLand }));
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByText("We couldn't load more of your LAND.");
    state.down = false;
    fireEvent.click(screen.getByRole("tab", { name: "Rented" }));
    await waitFor(() => expect(screen.queryByTestId("land-card")).toBeNull());
    fireEvent.click(screen.getByRole("tab", { name: "My LANDs" }));
    expect(await screen.findByRole("button", { name: "Load more" })).toBeInTheDocument();
    await act(() => new Promise((done) => setTimeout(done, 100)));
    expect(links()).toHaveLength(48);
    expect(m.skips()).not.toContain("48");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says that no next LAND is on its way when a list already paged is opened again offline", async () => {
    onTestFinished(() => onlineManager.setOnline(true));
    const rows = Array.from({ length: 160 }, (_, i) => parcelResult({ x: i, y: 1 }));
    const m = mountShop({ path: "/shop/my-items?section=land", who: "web3", routes: [nfts(rows), importable] });
    const skips = () => m.shop.requests.filter((r) => r.url.pathname.endsWith("/v1/nfts")).map((r) => r.url.searchParams.get("skip"));
    await screen.findAllByTestId("land-card");
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await waitForLinks((count) => expect(count).toBe(96));
    fireEvent.click(screen.getByRole("tab", { name: "Rented" }));
    await waitFor(() => expect(screen.queryByTestId("land-card")).toBeNull());
    onlineManager.setOnline(false);
    await act(() => m.client.invalidateQueries({ predicate: isMyLand, refetchType: "none" }));
    fireEvent.click(screen.getByRole("tab", { name: "My LANDs" }));
    await screen.findAllByTestId("land-card");
    await waitFor(() => expect(m.client.getQueryCache().findAll({ predicate: isMyLand }).map((q) => q.state.fetchStatus)).toContain("paused"));
    expect(screen.queryByRole("button", { name: "Loading…" })).toBeNull();
    const loadMore = screen.getByRole("button", { name: "Load more" });
    expect(loadMore).toBeInTheDocument();
    // Asked for now, it waits for that read, and comes after it.
    fireEvent.click(loadMore);
    expect(await screen.findByRole("button", { name: "Loading…" })).toBeInTheDocument();
    act(() => onlineManager.setOnline(true));
    await waitForLinks((count) => expect(count).toBe(144));
    expect(skips()).toEqual(["0", "48", "0", "48", "96"]);
  });

  it("stops saying that the next LAND failed once the list is read again by itself", async () => {
    const state = { down: false };
    const m = await bought(state);
    state.down = true;
    await act(() => m.client.invalidateQueries({ predicate: isMyLand }));
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByText("We couldn't load more of your LAND.");
    state.down = false;
    await act(() => m.client.invalidateQueries({ predicate: isMyLand }));
    await waitFor(() => expect(links()[0]).toBe(BOUGHT));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Load more" })).toBeInTheDocument();
    expect(links()).toHaveLength(48);
    // A later read of the list that fails is of nothing asked for here.
    state.down = true;
    await act(() => m.client.invalidateQueries({ predicate: isMyLand }));
    // The page is drawn again a moment after the read ends.
    await act(() => new Promise((done) => setTimeout(done, 20)));
    expect(m.client.getQueryCache().findAll({ predicate: isMyLand }).map((q) => q.state.status)).toEqual(["error"]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Load more" })).toBeInTheDocument();
  });

  it("waits for a read that is paused while offline before asking for the next LAND", async () => {
    onTestFinished(() => onlineManager.setOnline(true));
    const m = await bought({ down: false });
    onlineManager.setOnline(false);
    act(() => void m.client.invalidateQueries({ predicate: isMyLand }));
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(await screen.findByRole("button", { name: "Loading…" })).toBeInTheDocument();
    expect(m.skips()).toEqual(["0"]);
    act(() => onlineManager.setOnline(true));
    const loaded = await waitForLinks((count) => expect(count).toBe(61));
    expect(loaded[0]).toBe(BOUGHT);
    expect(m.skips()).toEqual(["0", "0", "48"]);
  });

  it("keeps the next LAND on its way while it is paused offline, and asks for it once", async () => {
    onTestFinished(() => onlineManager.setOnline(true));
    const m = await bought({ down: false });
    onlineManager.setOnline(false);
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => expect(m.client.isFetching()).toBe(0));
    expect(m.client.getQueryCache().findAll({ predicate: isMyLand }).map((q) => q.state.fetchStatus)).toEqual(["paused"]);
    expect(screen.getByRole("button", { name: "Loading…" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    act(() => onlineManager.setOnline(true));
    await waitForLinks((count) => expect(count).toBeGreaterThan(48));
    expect(m.skips()).toEqual(["0", "48"]);
    expect(screen.queryByRole("button", { name: "Loading…" })).toBeNull();
  });

  it.each([
    ["offline", false],
    ["while it is read again offline", true],
  ])("keeps the next LAND asked for %s on its way when the other tab is opened meanwhile, and asks for it once", async (_, reread) => {
    onTestFinished(() => onlineManager.setOnline(true));
    const m = await bought({ down: false });
    onlineManager.setOnline(false);
    if (reread) act(() => void m.client.invalidateQueries({ predicate: isMyLand }));
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByRole("button", { name: "Loading…" });
    fireEvent.click(screen.getByRole("tab", { name: "Rented" }));
    await waitFor(() => expect(screen.queryByTestId("land-card")).toBeNull());
    fireEvent.click(screen.getByRole("tab", { name: "My LANDs" }));
    expect(await screen.findByRole("button", { name: "Loading…" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    act(() => onlineManager.setOnline(true));
    const loaded = await waitForLinks((count) => expect(count).toBeGreaterThan(48));
    expect(m.skips().filter((skip) => skip === "48")).toEqual(["48"]);
    // Read again first, the one it bought is there.
    if (reread) expect([loaded.length, loaded[0]]).toEqual([61, BOUGHT]);
  });

  it.each([["owned", "land-card"], ["rented", "rented-land"]])("keeps the LAND it shows, and says nothing, when reading the list again fails: %s", async (tab, testId) => {
    let down = false;
    const failing = (route: FakeRoute): FakeRoute => ({ ...route, reply: (request) => (down ? { status: 500, body: { ok: false, message: "boom" } } : route.reply(request)) });
    const m = mountShop({ path: `/shop/my-items?section=land&tab=${tab}`, who: "web3", routes: [failing(nfts([parcelResult()])), failing(rentals([rented])), running, importable] });
    await screen.findByTestId(testId);
    down = true;
    await act(() => m.client.invalidateQueries({ predicate: isMyLand }));
    expect(m.client.getQueryCache().findAll({ predicate: isMyLand }).map((q) => q.state.status)).toEqual(["error"]);
    expect(screen.getByTestId(testId)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
