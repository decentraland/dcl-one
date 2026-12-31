// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetShopQueries } from "@shop/discovery/queryCache";
import { landTokenId } from "@shop/land/contracts";
import { isMyLand } from "@shop/land/my-land";
import { patchManageCaches } from "@/features/shop/seller/lib/manage-cache";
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

  /** 60 LANDs, and what was asked of them. */
  const sixty = (path: string, route = nfts(Array.from({ length: 60 }, (_, i) => parcelResult({ x: i, y: 1 })))) => {
    const m = mountShop({ path, who: "web3", routes: [route, rentals([rented]), running, importable] });
    return { ...m, skips: () => m.shop.requests.filter((r) => r.url.pathname.endsWith("/v1/nfts")).map((r) => r.url.searchParams.get("skip")) };
  };
  const pager = () => within(screen.getByRole("navigation", { name: "LAND pages" }));
  const first = () => within(screen.getAllByTestId("land-card")[0]!).getAllByRole("link")[0];
  const at = (x: number) => `/shop/token/${LAND}/${landTokenId(x, 1)}`;

  it("shows the LAND by pages, as the catalogue, with the page in the address", async () => {
    const m = sixty("/shop/my-items?section=land");
    expect(await screen.findAllByTestId("land-card")).toHaveLength(48);
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    fireEvent.click(pager().getByRole("button", { name: "2" }));
    await waitFor(() => expect(screen.getAllByTestId("land-card")).toHaveLength(12));
    expect(first()).toHaveAttribute("href", at(48));
    expect([m.router.state.location.search, m.skips()]).toEqual(["?section=land&page=2", ["0", "48"]]);
    // Rented has no pages, and My LANDs starts again from its first.
    fireEvent.click(screen.getByRole("tab", { name: "Rented" }));
    expect(await screen.findByTestId("rented-land")).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "LAND pages" })).toBeNull();
    expect(m.router.state.location.search).toBe("?section=land&tab=rented");
    fireEvent.click(screen.getByRole("tab", { name: "My LANDs" }));
    await waitFor(() => expect(first()).toHaveAttribute("href", at(0)));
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

  it("says that a page of the LAND couldn't be read, and reads it again", async () => {
    let down = true;
    const all = nfts(Array.from({ length: 60 }, (_, i) => parcelResult({ x: i, y: 1 })));
    sixty("/shop/my-items?section=land", { ...all, reply: (request) => (down && request.url.searchParams.get("skip") === "48" ? { status: 500, body: { ok: false, message: "boom" } } : all.reply(request)) });
    await screen.findAllByTestId("land-card");
    fireEvent.click(pager().getByRole("button", { name: "2" }));
    expect(await screen.findByText("We couldn't load your LAND.", undefined, { timeout: 10_000 })).toBeInTheDocument();
    down = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getAllByTestId("land-card")).toHaveLength(12));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("takes the keyboard from Try again to the first LAND once it is read", async () => {
    let down = true;
    const all = nfts([parcelResult({ x: 0, y: 1 })]);
    sixty("/shop/my-items?section=land", { ...all, reply: (request) => (down ? { status: 500, body: { ok: false, message: "boom" } } : all.reply(request)) });
    const retry = await screen.findByRole("button", { name: "Try again" }, { timeout: 10_000 });
    retry.focus();
    down = false;
    fireEvent.click(retry, { detail: 0 });
    await screen.findAllByTestId("land-card");
    expect(first()).toHaveFocus();
  });

  it("takes the keyboard from Try again to the first LAND of the page before, when the last one turns out to be empty", async () => {
    let down = true;
    const all = nfts(Array.from({ length: 48 }, (_, i) => parcelResult({ x: i, y: 1 })));
    const m = sixty("/shop/my-items?section=land&page=2", { ...all, reply: (request) => (down ? { status: 500, body: { ok: false, message: "boom" } } : all.reply(request)) });
    const retry = await screen.findByRole("button", { name: "Try again" }, { timeout: 10_000 });
    retry.focus();
    down = false;
    fireEvent.click(retry, { detail: 0 });
    expect(await screen.findAllByTestId("land-card")).toHaveLength(48);
    expect(m.router.state.location.search).toBe("?section=land");
    expect(first()).toHaveFocus();
  });

  it("fills the page a LAND leaves with the next one of the list", async () => {
    const lands = Array.from({ length: 49 }, (_, i) => parcelResult({ x: i, y: 1 }));
    const m = sixty("/shop/my-items?section=land", nfts(lands));
    expect(await screen.findAllByTestId("land-card")).toHaveLength(48);
    const [gone] = lands.splice(0, 1);
    act(() => patchManageCaches(m.client, { address: m.wallet.address, contractAddress: LAND, tokenId: gone!.nft.tokenId }, { kind: "gone" }));
    await waitFor(() => expect(m.skips()).toEqual(["0", "0"]));
    await waitFor(() => expect(screen.getAllByTestId("land-card")).toHaveLength(48));
    expect(first()).toHaveAttribute("href", at(1));
  });

  it("says so under the LAND it still has when that page can't be read again, and reads the one that is missing", async () => {
    const lands = Array.from({ length: 49 }, (_, i) => parcelResult({ x: i, y: 1, order: i === 1 ? saleOrder(`${5n * 10n ** 18n}`) : null }));
    const all = nfts(lands);
    let down = false;
    const m = sixty("/shop/my-items?section=land", { ...all, reply: (request) => (down ? { status: 500, body: { ok: false, message: "boom" } } : all.reply(request)) });
    expect(await screen.findAllByTestId("land-card")).toHaveLength(48);
    down = true;
    const [gone] = lands.splice(0, 1);
    act(() => patchManageCaches(m.client, { address: m.wallet.address, contractAddress: LAND, tokenId: gone!.nft.tokenId }, { kind: "gone" }));
    expect(await screen.findByText("We couldn't load more of your LAND.", undefined, { timeout: 10_000 })).toBeInTheDocument();
    expect(screen.getAllByTestId("land-card")).toHaveLength(47);
    expect(screen.queryByRole("navigation", { name: "LAND pages" })).toBeNull();
    // Taking another off sale reads the page once more, and doesn't pass for having read it.
    act(() => patchManageCaches(m.client, { address: m.wallet.address, contractAddress: LAND, tokenId: lands[0]!.nft.tokenId }, { kind: "removed" }));
    expect(await screen.findByText("We couldn't load more of your LAND.", undefined, { timeout: 10_000 })).toBeInTheDocument();
    down = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getAllByTestId("land-card")).toHaveLength(48));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("doesn't bring back a LAND transferred while its page was being read", async () => {
    const lands = Array.from({ length: 49 }, (_, i) => parcelResult({ x: i, y: 1 }));
    const all = nfts(lands);
    let release = () => {};
    let held: Promise<void> | undefined = new Promise((resolve) => (release = resolve));
    const m = sixty("/shop/my-items?section=land&page=2", {
      ...all,
      reply: async (request) => {
        const answer = await all.reply(request);
        if (request.url.searchParams.get("skip") === "48") await held;
        return answer;
      },
    });
    await waitFor(() => expect(m.skips()).toEqual(["48"]));
    held = undefined;
    const [last] = lands.splice(48);
    act(() => patchManageCaches(m.client, { address: m.wallet.address, contractAddress: LAND, tokenId: last!.nft.tokenId }, { kind: "gone" }));
    release();
    expect(await screen.findAllByTestId("land-card")).toHaveLength(48);
    expect([m.router.state.location.search, m.skips()]).toEqual(["?section=land", ["48", "48", "0"]]);
    expect(first()).toHaveAttribute("href", at(0));
  });

  it("says so too when only an earlier count says that the page is no more", async () => {
    const all = nfts(Array.from({ length: 60 }, (_, i) => parcelResult({ x: i, y: 1 })));
    const m = sixty("/shop/my-items?section=land", { ...all, reply: (request) => (request.url.searchParams.get("skip") === "48" ? { status: 500, body: { ok: false, message: "boom" } } : all.reply(request)) });
    await screen.findAllByTestId("land-card");
    const [owned] = m.client.getQueryCache().findAll({ predicate: isMyLand });
    m.client.setQueryData([...owned!.queryKey.slice(0, -1), 1], { results: [], total: 48 }, { updatedAt: 1 });
    fireEvent.click(pager().getByRole("button", { name: "2" }));
    expect(await screen.findByText("We couldn't load your LAND.", undefined, { timeout: 10_000 })).toBeInTheDocument();
    expect(m.router.state.location.search).toBe("?section=land&page=2");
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
