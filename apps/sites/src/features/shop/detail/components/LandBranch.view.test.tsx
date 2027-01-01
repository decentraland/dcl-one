// @vitest-environment jsdom
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { offerKey, reserveOfferAccept, resetCancelledOffersForTests, tokenKey } from "../../market/store/cancelledOffers";
import userEvent from "@testing-library/user-event";
import { CurrencyTips, type CurrencyTipChains } from "@dcl/one-ui";

import { BOOK } from "@shop/payment/fixtures";
import { bid as bidRow } from "../../market/fixtures";
import { landNetwork } from "@shop/land/contracts";
import { evmAddress, type EvmAddress } from "@shop/model/address";
import { catalogClient, fixtureHost, RESELLER, ShopHarness, type CatalogAnswers, type CatalogScenario } from "../../discovery/fixtures";
import { invalidateShopQueries } from "@shop/discovery/queryCache";
import { textWithoutHidden } from "../../../test-utils/visible-text";
import LandBranch, { LandTokenDetails } from "./LandBranch";
import { confirmGone, resetConfirmedForTests } from "../../market/lib/confirmed-sales";
import { setRpcTransport } from "../../market/lib/rpc";
import type { NftResult } from "@catalyst-api/market/NftResult";

const RENTALS = landNetwork(1).rentals;
const EARLIER_OWNER = evmAddress("0x00000000000000000000000000000000000a11ce");
const LESSOR = evmAddress("0x0000000000000000000000000000000000001e55");

const listing = (status: string, lessor: string, id = `rental-${status}`) => ({
  id,
  nftId: `${BOOK.land}-77`,
  category: "parcel",
  searchText: "corner lot",
  network: "ETHEREUM",
  chainId: 1,
  expiration: Date.now() + 86_400_000,
  signature: "0x",
  nonces: ["0", "0", "0"],
  tokenId: "77",
  contractAddress: BOOK.land,
  rentalContractAddress: RENTALS,
  lessor,
  tenant: status === "executed" ? BOOK.buyer : null,
  status,
  createdAt: 0,
  updatedAt: 0,
  startedAt: status === "executed" ? Date.now() - 86_400_000 : null,
  periods: [{ minDays: 1, maxDays: 30, pricePerDay: "1000000000000000000" }],
  target: "0x0000000000000000000000000000000000000000",
  rentedDays: status === "executed" ? 30 : null,
});

const parcel = ({ description = "A quiet corner.", owner = RESELLER, rental = null, estate = null }: { description?: string | null; owner?: string; rental?: unknown; estate?: { name: string; tokenId: string } | null } = {}) => ({
  nft: { id: `${BOOK.land}-77`, activeOrderId: null, category: "parcel", chainId: 1, contractAddress: BOOK.land, createdAt: 0, data: { parcel: { x: "12", y: "-4", description, estate } }, image: "", issuedId: null, itemId: null, name: "Corner Lot", network: "ETHEREUM", openRentalId: null, owner, tokenId: "77", soldAt: 0, updatedAt: 0, url: "" },
  order: null,
  rental,
});

/** The bids and rentals reads answering with no rows. */
const NO_ACTIVITY: CatalogAnswers = { "/v1/bids": { results: [], total: 0 }, "/v1/rentals-listings": { ok: true, data: { results: [], total: 0 } } };

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } })));
  invalidateShopQueries();
});

const restore: (() => void)[] = [];
/** Replaces a property for one test. */
function stub<T extends object>(target: T, key: string, value: unknown) {
  const had = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { value, configurable: true, writable: true });
  restore.push(() => (had ? Object.defineProperty(target, key, had) : delete (target as Record<string, unknown>)[key]));
}

afterEach(() => {
  while (restore.length) restore.pop()!();
  vi.unstubAllGlobals();
});

/** The map service's atlas: the page's parcel at 12,-4, a road north of it and Genesis Plaza two parcels east. */
function atlasFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const body = url.includes("/v1/tiles") ? { data: { "12,-4": { type: 9 }, "12,-3": { type: 7 }, "14,-4": { type: 8, name: "Genesis Plaza" } } } : [];
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
}

function renderLand({ nft = parcel(), answers = NO_ACTIVITY, account, chains, scenario = "ok" }: { nft?: { nft: object; order: object | null; rental: unknown }; answers?: CatalogAnswers; account?: EvmAddress; chains?: CurrencyTipChains; scenario?: CatalogScenario } = {}) {
  const client = catalogClient(scenario, { "/v1/nfts": { data: [nft], total: 1 }, "/v1/items": { data: [], total: 0 }, "/v3/catalog/unified": { data: [], total: 0 }, ...answers });
  const page = (
    <ShopHarness session="web3" client={client} host={account ? fixtureHost("web3", account) : undefined}>
      <QueryClientProvider client={new QueryClient()}>
        <LandBranch contractAddress={BOOK.land} tokenId="77" viewer={account ?? null} />
      </QueryClientProvider>
    </ShopHarness>
  );
  // `chains`: the currency tips of the Sites root, on those chains.
  render(chains ? <CurrencyTips chains={chains}>{page}</CurrencyTips> : page);
  return client;
}

/** The owner row's profile link. */
async function ownerLink(): Promise<HTMLElement> {
  const rows = await screen.findByTestId("land-attributes");
  return within(rows).findByRole("link", { name: (_, el) => el.getAttribute("href")?.startsWith("/shop/accounts/") ?? false });
}

describe("the LAND page", () => {
  it("lays out the design's land-info: breadcrumb, title, tags, description and the owner and coordinates rows", async () => {
    renderLand();
    expect(await screen.findByRole("heading", { level: 1, name: "Corner Lot" })).toBeInTheDocument();
    const crumbs = screen.getByRole("navigation", { name: "Breadcrumb" });
    expect(crumbs).toHaveTextContent("Shop›Land›Corner Lot");
    expect(screen.getByTestId("land-kind-tag")).toHaveTextContent("Parcel");
    expect(screen.getByText("A quiet corner.")).toBeInTheDocument();
    const rows = screen.getByTestId("land-attributes");
    expect(within(rows).getByText("Owner")).toBeInTheDocument();
    expect(within(rows).getByText("12, -4")).toBeInTheDocument();
    expect(screen.getByText(/^LAND can only be purchased with/)).toHaveTextContent("LAND can only be purchased with MANA on Ethereum.");
    expect(screen.getByRole("link", { name: /Jump In/i })).toHaveAttribute("href", "/play/?position=12,-4");
    expect(screen.getByRole("button", { name: "Copy coordinates" })).toBeInTheDocument();
  });

  it("hides the description when the LAND has none", async () => {
    renderLand({ nft: parcel({ description: null }) });
    await screen.findByRole("heading", { level: 1, name: "Corner Lot" });
    expect(screen.queryByText("No description")).toBeNull();
    expect(screen.queryByText("Description")).toBeNull();
  });

  describe("the owner row", () => {
    it("names whoever holds the LAND, not the lessor of an open listing an earlier owner left behind", async () => {
      renderLand({ nft: parcel({ rental: listing("open", EARLIER_OWNER) }) });
      expect(await ownerLink()).toHaveAttribute("href", `/shop/accounts/${RESELLER}`);
    });

    it("names nobody while the Rentals contract holds the LAND: it says where the LAND is, and never links the contract", async () => {
      renderLand({ nft: parcel({ owner: RENTALS, rental: listing("open", LESSOR) }) });
      const rows = await screen.findByTestId("land-attributes");
      expect(await within(rows).findByText("In the Rentals contract")).toBeInTheDocument();
      expect(within(rows).queryByRole("link", { name: (_, el) => el.getAttribute("href")?.startsWith("/shop/accounts/") ?? false })).toBeNull();
    });
  });

  describe("the activity", () => {
    it("shows what a LAND is for, and, once the reads answer with nothing, the empty offers with a way to make one, then the empty rentals", async () => {
      renderLand({ account: BOOK.buyer });
      expect(await screen.findByRole("heading", { name: "What can you do with a Land?" })).toBeInTheDocument();
      expect(await screen.findByText("There are no offers yet")).toBeInTheDocument();
      const activity = screen.getByTestId("land-activity");
      expect(within(activity).getByRole("link", { name: "Make an offer" })).toHaveAttribute("href", `/shop/token/${BOOK.land}/77/bid`);
      expect(screen.getByTestId("make-offer")).toHaveAttribute("href", `/shop/token/${BOOK.land}/77/bid`);
      fireEvent.click(screen.getByRole("tab", { name: "Rentals" }));
      expect(await screen.findByText("No rentals yet")).toBeInTheDocument();
    });

    it("says a failed read failed, with another try, instead of an empty history", async () => {
      renderLand({ answers: {} });
      expect(await screen.findByText("The offers could not be loaded")).toBeInTheDocument();
      expect(screen.queryByText("There are no offers yet")).toBeNull();
      expect(within(screen.getByTestId("land-activity")).getByRole("button", { name: "Try again" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("tab", { name: "Rentals" }));
      expect(await screen.findByText("The rentals could not be loaded")).toBeInTheDocument();
      expect(screen.queryByText("No rentals yet")).toBeNull();
    });

    it("shows neither the empty state nor the failure while the reads are still out", async () => {
      renderLand({ answers: { "/v1/bids": new Promise(() => {}), "/v1/rentals-listings": new Promise(() => {}) } });
      await screen.findByRole("heading", { name: "What can you do with a Land?" });
      const activity = screen.getByTestId("land-activity");
      expect(within(activity).queryByText("There are no offers yet")).toBeNull();
      expect(within(activity).queryByText("The offers could not be loaded")).toBeNull();
    });

    it("does not invite the owner to make an offer for their own LAND", async () => {
      renderLand({ account: RESELLER });
      expect(await screen.findByText("There are no offers yet")).toBeInTheDocument();
      const activity = screen.getByTestId("land-activity");
      expect(within(activity).getByText("Offers made for your LAND will show here.")).toBeInTheDocument();
      expect(within(activity).queryByRole("link", { name: "Make an offer" })).toBeNull();
    });

    it("invites the earlier owner of a stale open listing to make an offer, as the owner row names someone else", async () => {
      renderLand({ nft: parcel({ rental: listing("open", EARLIER_OWNER) }), account: EARLIER_OWNER });
      expect(await screen.findByText("There are no offers yet")).toBeInTheDocument();
      const activity = screen.getByTestId("land-activity");
      expect(within(activity).getByText("Be the first one to make an offer for this LAND.")).toBeInTheDocument();
      expect(within(activity).getByRole("link", { name: "Make an offer" })).toBeInTheDocument();
    });

    it("keeps the offers' empty state neutral while the Rentals contract holds the LAND, for its lessor too", async () => {
      renderLand({ nft: parcel({ owner: RENTALS, rental: listing("open", LESSOR) }), account: LESSOR });
      expect(await screen.findByText("There are no offers yet")).toBeInTheDocument();
      const activity = screen.getByTestId("land-activity");
      expect(within(activity).getByText("Offers open again once this LAND is back from its rental.")).toBeInTheDocument();
      expect(within(activity).queryByRole("link", { name: "Make an offer" })).toBeNull();
    });

    it("goes back to the last page of rentals when a later page comes back empty, and never says there are none", async () => {
      const rentals = Array.from({ length: 6 }, (_, i) => listing("executed", LESSOR, `rental-${i}`));
      let firstPageReads = 0;
      renderLand({
        answers: {
          ...NO_ACTIVITY,
          "/v1/rentals-listings": (url: URL) => {
            if (url.searchParams.get("offset") !== "0") return { ok: true, data: { results: [], total: 5 } };
            firstPageReads += 1;
            return { ok: true, data: { results: rentals.slice(0, 5), total: firstPageReads === 1 ? 6 : 5 } };
          },
        },
      });
      await screen.findByText("There are no offers yet");
      fireEvent.click(screen.getByRole("tab", { name: "Rentals" }));
      expect(await screen.findByText(/Showing 1-5\s+of 6/)).toBeInTheDocument();
      fireEvent.click(within(screen.getByRole("navigation", { name: "Latest rentals" })).getByRole("button", { name: "2" }));
      await waitFor(() => expect(firstPageReads).toBe(2));
      await waitFor(() => expect(within(screen.getByTestId("land-rentals")).getAllByRole("row")).toHaveLength(6));
      expect(screen.queryByText("No rentals yet")).toBeNull();
      // the shrunk history stays shrunk: back on Rentals after Offers, the old total is not read from the cache
      fireEvent.click(screen.getByRole("tab", { name: "Offers" }));
      fireEvent.click(screen.getByRole("tab", { name: "Rentals" }));
      await waitFor(() => expect(within(screen.getByTestId("land-rentals")).getAllByRole("row")).toHaveLength(6));
      expect(screen.queryByText(/of 6/)).toBeNull();
      expect(screen.queryByRole("navigation", { name: "Latest rentals" })).toBeNull();
    });

    it("goes back to the first page when the whole rental history empties, and keeps saying so after Offers", async () => {
      const rentals = Array.from({ length: 6 }, (_, i) => listing("executed", LESSOR, `rental-${i}`));
      let firstPageReads = 0;
      renderLand({
        answers: {
          ...NO_ACTIVITY,
          "/v1/rentals-listings": (url: URL) => {
            if (url.searchParams.get("offset") !== "0") return { ok: true, data: { results: [], total: 0 } };
            firstPageReads += 1;
            return { ok: true, data: firstPageReads === 1 ? { results: rentals.slice(0, 5), total: 6 } : { results: [], total: 0 } };
          },
        },
      });
      await screen.findByText("There are no offers yet");
      fireEvent.click(screen.getByRole("tab", { name: "Rentals" }));
      expect(await screen.findByText(/Showing 1-5\s+of 6/)).toBeInTheDocument();
      fireEvent.click(within(screen.getByRole("navigation", { name: "Latest rentals" })).getByRole("button", { name: "2" }));
      expect(await screen.findByText("No rentals yet")).toBeInTheDocument();
      await waitFor(() => expect(firstPageReads).toBe(2));
      fireEvent.click(screen.getByRole("tab", { name: "Offers" }));
      fireEvent.click(screen.getByRole("tab", { name: "Rentals" }));
      expect(await screen.findByText("No rentals yet")).toBeInTheDocument();
      expect(screen.queryByText(/of 6/)).toBeNull();
    });

    it("reads the page it goes back to once, when that page is not the first", async () => {
      const rentals = Array.from({ length: 11 }, (_, i) => listing("executed", LESSOR, `rental-${i}`));
      const offsets: string[] = [];
      renderLand({
        answers: {
          ...NO_ACTIVITY,
          // eleven rentals until page 3 is read, which finds ten
          "/v1/rentals-listings": (url: URL) => {
            const offset = url.searchParams.get("offset") ?? "0";
            offsets.push(offset);
            if (offset === "10") return { ok: true, data: { results: [], total: 10 } };
            return { ok: true, data: { results: rentals.slice(Number(offset), Number(offset) + 5), total: offset === "0" ? 11 : 10 } };
          },
        },
      });
      await screen.findByText("There are no offers yet");
      fireEvent.click(screen.getByRole("tab", { name: "Rentals" }));
      expect(await screen.findByText(/Showing 1-5\s+of 11/)).toBeInTheDocument();
      fireEvent.click(within(screen.getByRole("navigation", { name: "Latest rentals" })).getByRole("button", { name: "3" }));
      expect(await screen.findByText(/Showing 6-10\s+of 10/)).toBeInTheDocument();
      expect(offsets).toEqual(["0", "10", "5"]);
    });

    it("lists every rental of the LAND, newest first, a page at a time by offset", async () => {
      // created in order: rental 0 first, rental 13 last; each with its own tenant
      const tenant = (i: number) => evmAddress(`0x${(0x7e0000 + i).toString(16).padStart(40, "0")}`);
      const rentals = Array.from({ length: 14 }, (_, i) => ({ ...listing("executed", LESSOR, `rental-${i}`), tenant: tenant(i), createdAt: i }));
      const tenantLink = (i: number) => screen.queryByRole("link", { name: (_, el) => el.getAttribute("href") === `/shop/accounts/${tenant(i)}` });
      const client = renderLand({
        answers: {
          ...NO_ACTIVITY,
          // without `history` the service keeps only the newest rental of each LAND
          "/v1/rentals-listings": (url: URL) => {
            if (url.searchParams.get("history") !== "true") return { ok: true, data: { results: rentals.slice(0, 1), total: 1 } };
            // the service orders by creation, oldest first unless asked for `desc`
            const ordered = url.searchParams.get("sortDirection") === "desc" ? [...rentals].reverse() : rentals;
            const offset = Number(url.searchParams.get("offset") ?? 0);
            return { ok: true, data: { results: ordered.slice(offset, offset + Number(url.searchParams.get("limit"))), total: rentals.length } };
          },
        },
      });
      await screen.findByText("There are no offers yet");
      fireEvent.click(screen.getByRole("tab", { name: "Rentals" }));
      // five a page, so a page fits the activity's fixed height
      expect(await screen.findByText(/Showing 1-5\s+of 14/)).toBeInTheDocument();
      expect(tenantLink(13)).not.toBeNull();
      expect(tenantLink(0)).toBeNull();
      fireEvent.click(within(screen.getByRole("navigation", { name: "Latest rentals" })).getByRole("button", { name: "3" }));
      expect(await screen.findByText(/Showing 11-14\s+of 14/)).toBeInTheDocument();
      expect(tenantLink(0)).not.toBeNull();
      expect(tenantLink(13)).toBeNull();
      expect(client.calls.some((c) => c.url.includes("rentals-listings") && c.url.includes("history=true") && c.url.includes("limit=5") && c.url.includes("offset=10"))).toBe(true);
    });

    it("moves between Offers and Rentals with the arrow keys", async () => {
      renderLand();
      await screen.findByText("There are no offers yet");
      const offers = screen.getByRole("tab", { name: "Offers" });
      offers.focus();
      fireEvent.keyDown(offers, { key: "ArrowRight" });
      const rentals = screen.getByRole("tab", { name: "Rentals" });
      expect(rentals).toHaveFocus();
      expect(rentals).toHaveAttribute("aria-selected", "true");
      expect(await screen.findByText("No rentals yet")).toBeInTheDocument();
      fireEvent.keyDown(rentals, { key: "ArrowLeft" });
      expect(screen.getByRole("tab", { name: "Offers" })).toHaveFocus();
      expect(await screen.findByText("There are no offers yet")).toBeInTheDocument();
    });
  });

  it("reads Near and Road access from the atlas", async () => {
    atlasFetch();
    renderLand();
    const rows = await screen.findByTestId("land-attributes");
    expect(await within(rows).findByText("Genesis Plaza (≈ 1 parcel)")).toBeInTheDocument();
    expect(within(rows).getByText("Yes (North)")).toBeInTheDocument();
  });

  const PERIODS = [
    { minDays: 7, maxDays: 7, pricePerDay: "2000000000000000000" },
    { minDays: 30, maxDays: 30, pricePerDay: "1000000000000000000" },
  ];

  it("shows a LAND listed only for rent with no tabs: its price per day and periods, Rent to its rent page, and Make an offer", async () => {
    const rental = { ...listing("open", RESELLER), periods: PERIODS };
    renderLand({ nft: parcel({ rental }), account: BOOK.buyer });
    const box = await screen.findByTestId("land-sale-box");
    expect(within(box).queryByRole("tab")).toBeNull();
    expect(textWithoutHidden(within(box).getByTestId("land-rent-price"))).toMatch(/^2 MANA on [A-Za-z ]+\/ day\(7 or 30 days\)$/);
    // The period is chosen on the rent page.
    expect(within(box).queryByRole("combobox")).toBeNull();
    expect(within(box).getByTestId("land-rent")).toHaveAttribute("href", `/shop/token/${BOOK.land}/77/rent`);
    expect(within(box).getByTestId("land-rent")).not.toHaveAttribute("aria-disabled");
    expect(within(box).getByTestId("make-offer")).toBeInTheDocument();
    expect(screen.getByText(/^Rentals are paid in/)).toHaveTextContent("Rentals are paid in MANA on Ethereum.");
  });

  it("keeps the Sale and Rent tabs for a LAND both on sale and for rent, each with its own note", async () => {
    const user = userEvent.setup();
    const order = { id: "order-77", marketplaceAddress: `0x${"8".repeat(40)}`, contractAddress: BOOK.land, tokenId: "77", owner: RESELLER, buyer: null, price: "1500000000000000000000", status: "open", expiresAt: 1_900_000_000_000, createdAt: 1_780_000_000_000, updatedAt: 1_780_000_000_000, network: "ETHEREUM", chainId: 1, issuedId: null, tradeId: null };
    const land = parcel({ rental: { ...listing("open", RESELLER), periods: PERIODS } });
    renderLand({ nft: { ...land, nft: { ...land.nft, activeOrderId: "order-77" }, order }, account: BOOK.buyer });
    const box = await screen.findByTestId("land-sale-box");
    expect(within(box).getByRole("tabpanel", { name: "Sale" })).toBeInTheDocument();
    expect(within(box).queryByTestId("land-rent")).toBeNull();
    expect(screen.getByText(/^LAND can only be purchased/)).toBeInTheDocument();
    await user.click(within(box).getByRole("tab", { name: "Rent" }));
    expect(within(box).getByRole("tabpanel", { name: "Rent" })).toBeInTheDocument();
    expect(within(box).getByTestId("land-rent")).toHaveAttribute("href", `/shop/token/${BOOK.land}/77/rent`);
    expect(screen.getByText(/^Rentals are paid in/)).toBeInTheDocument();
  });

  it("gives its owner what they can do with it, in place of what a buyer is offered", async () => {
    renderLand({ nft: parcel({ owner: BOOK.buyer }), account: BOOK.buyer });
    const actions = within(await screen.findByTestId("land-owner-actions"));
    expect(actions.getByRole("link", { name: "Transfer" })).toHaveAttribute("href", `/shop/token/${BOOK.land}/77/transfer`);
    expect(actions.getByRole("link", { name: "Sell" })).toHaveAttribute("href", `/shop/token/${BOOK.land}/77/sell`);
    expect(screen.queryByRole("link", { name: "Manage" })).toBeNull();
    expect(screen.queryByTestId("make-offer")).toBeNull();
  });

  it("is nobody's to manage once its owner sent it away here, a reload included, until the page has its new owner", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    onTestFinished(resetConfirmedForTests);
    onTestFinished(setRpcTransport(async (_chain, method) => (method === "eth_call" ? `0x${RESELLER.slice(2).toLowerCase().padStart(64, "0")}` : Promise.reject(new Error("down")))));
    const own = parcel({ owner: BOOK.buyer, rental: listing("open", BOOK.buyer) });
    let served: object = own;
    let asked = 0;
    const answers = { ...NO_ACTIVITY, "/v1/nfts": () => (asked++, { data: [served], total: 1 }) };
    confirmGone({ contractAddress: BOOK.land, tokenId: "77", chainId: 1 }, BOOK.buyer);
    const kept = sessionStorage.getItem("dcl-shop-sent:v1")!;
    resetConfirmedForTests();
    sessionStorage.setItem("dcl-shop-sent:v1", kept);
    renderLand({ nft: own, answers, account: BOOK.buyer });
    // Its last owner still shows until the chain names another one, so the page is there first.
    const rows = await screen.findByTestId("land-attributes");
    expect(screen.getByTestId("land-sale-box")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole("link", { name: "Manage" })).toBeNull();
      expect(screen.queryByTestId("land-rent")).toBeNull();
      expect(within(rows).queryByRole("link", { name: (_, el) => el.getAttribute("href")?.startsWith("/shop/accounts/") ?? false })).toBeNull();
    });
    served = parcel({ owner: RESELLER });
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(await ownerLink()).toHaveAttribute("href", `/shop/accounts/${RESELLER}`);
    const before = asked;
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(asked).toBe(before);
  });

  it("sends its tenant to the Creator Hub while the rental runs", async () => {
    renderLand({ nft: parcel({ owner: RENTALS, rental: listing("executed", LESSOR) }), account: BOOK.buyer });
    expect(await screen.findByRole("link", { name: "Manage in Creator Hub" })).toHaveAttribute("href", "/download/creator-hub");
  });

  it.each(["the sale box", "the offers list"] as const)("should ask a signed-out visitor to sign in when they make an offer from %s, without leaving the LAND", async (from) => {
    const onSignIn = vi.fn();
    const client = catalogClient("ok", { "/v1/nfts": { data: [parcel()], total: 1 }, "/v1/items": { data: [], total: 0 }, "/v3/catalog/unified": { data: [], total: 0 }, ...NO_ACTIVITY });
    render(
      <ShopHarness session="signedOut" client={client} host={fixtureHost("signedOut", undefined, { onSignIn })}>
        <QueryClientProvider client={new QueryClient()}>
          <LandBranch contractAddress={BOOK.land} tokenId="77" />
        </QueryClientProvider>
      </ShopHarness>,
    );
    const place = await screen.findByTestId(from === "the sale box" ? "land-sale-box" : "land-activity");
    const offer = await within(place).findByRole("button", { name: "Make an offer" });
    expect(screen.queryAllByRole("link").filter((a) => a.getAttribute("href")?.endsWith("/77/bid"))).toHaveLength(0);
    fireEvent.click(offer);
    expect(onSignIn).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("heading", { level: 1, name: "Corner Lot" })).toBeInTheDocument();
  });

  it("a LAND reported as stolen says so and takes no offers", async () => {
    const line = "This item was reported as stolen. It can't be bought, sold or rented here.";
    renderLand({ answers: { ...NO_ACTIVITY, [`/v1/reported-tokens/1/${BOOK.land}/77`]: { ok: true, data: { reported: true } } } });
    await waitFor(() => expect(screen.getByTestId("make-offer")).toHaveAttribute("aria-disabled", "true"));
    expect(screen.getByTestId("make-offer")).toHaveAccessibleDescription(line);
    expect(screen.getByTestId("token-reported")).toHaveTextContent(line);
    expect(screen.getByTestId("token-reported")).toHaveAttribute("data-tone", "warning");
    expect(screen.queryByText(/^LAND can only be purchased with/)).toBeNull();
  });

  it("locks the sale box's offer while the Rentals contract holds the LAND, as the activity says", async () => {
    renderLand({ nft: parcel({ owner: RENTALS }) });
    const offer = await screen.findByTestId("make-offer");
    expect(offer).toHaveAttribute("aria-disabled", "true");
    expect(offer).not.toHaveAttribute("href");
    expect(offer).toHaveAttribute("title", "Offers open again once this LAND is back from its rental.");
    // a keyboard reaches it, and hears why it does nothing
    expect(offer.tagName).toBe("BUTTON");
    offer.focus();
    expect(offer).toHaveFocus();
    expect(offer).toHaveAccessibleDescription("Offers open again once this LAND is back from its rental.");
    // read once: the description's element is hidden, so the reading order does not reach it again
    expect(document.getElementById(offer.getAttribute("aria-describedby")!)).toHaveAttribute("hidden");
    const activity = screen.getByTestId("land-activity");
    expect(await within(activity).findByText("Offers open again once this LAND is back from its rental.")).toBeInTheDocument();
  });

  it("keeps the rows' own page in the summary while the next page is on its way", async () => {
    const rentals = Array.from({ length: 14 }, (_, i) => listing("executed", LESSOR, `rental-${i}`));
    renderLand({
      answers: {
        ...NO_ACTIVITY,
        "/v1/rentals-listings": (url: URL) => (url.searchParams.get("offset") === "5" ? new Promise(() => {}) : { ok: true, data: { results: rentals.slice(0, 5), total: 14 } }),
      },
    });
    await screen.findByText("There are no offers yet");
    fireEvent.click(screen.getByRole("tab", { name: "Rentals" }));
    expect(await screen.findByText(/Showing 1-5\s+of 14/)).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("navigation", { name: "Latest rentals" })).getByRole("button", { name: "2" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getByText(/Showing 1-5\s+of 14/)).toBeInTheDocument();
    expect(screen.queryByText(/Showing 6-10/)).toBeNull();
  });

  it("says a later rentals page failed instead of keeping the first page's rows under it", async () => {
    const rentals = Array.from({ length: 14 }, (_, i) => listing("executed", LESSOR, `rental-${i}`));
    renderLand({
      answers: {
        ...NO_ACTIVITY,
        "/v1/rentals-listings": (url: URL) => (url.searchParams.get("offset") === "5" ? Promise.reject(new Error("down")) : { ok: true, data: { results: rentals.slice(0, 5), total: 14 } }),
      },
    });
    await screen.findByText("There are no offers yet");
    fireEvent.click(screen.getByRole("tab", { name: "Rentals" }));
    expect(await screen.findByText(/Showing 1-5\s+of 14/)).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("navigation", { name: "Latest rentals" })).getByRole("button", { name: "2" }));
    expect(await screen.findByText("The rentals could not be loaded")).toBeInTheDocument();
    expect(screen.queryByText(/Showing 1-5/)).toBeNull();
  });

  describe("the share button", () => {
    const shareButton = () => screen.findByRole("button", { name: "Share Corner Lot" });

    it("opens the system share sheet with the LAND's name and address", async () => {
      const share = vi.fn(() => Promise.resolve());
      stub(navigator, "share", share);
      renderLand();
      fireEvent.click(await shareButton());
      expect(share).toHaveBeenCalledWith({ title: "Corner Lot", url: window.location.href });
    });

    it("copies the link when the share sheet is refused, but not when the visitor closes it", async () => {
      const writeText = vi.fn(() => Promise.resolve());
      stub(navigator, "clipboard", { writeText });
      const share = vi.fn().mockRejectedValueOnce(Object.assign(new Error("closed"), { name: "AbortError" })).mockRejectedValueOnce(Object.assign(new Error("denied"), { name: "NotAllowedError" }));
      stub(navigator, "share", share);
      renderLand();
      const button = await shareButton();
      await act(async () => {
        fireEvent.click(button);
      });
      expect(writeText).not.toHaveBeenCalled();
      await act(async () => {
        fireEvent.click(button);
      });
      expect(writeText).toHaveBeenCalledWith(window.location.href);
      expect(await screen.findByText("Link copied", { selector: "[role=status] *" })).toBeInTheDocument();
    });

    it("copies the link where there is no share sheet", async () => {
      const writeText = vi.fn(() => Promise.resolve());
      stub(navigator, "clipboard", { writeText });
      stub(navigator, "share", undefined);
      renderLand();
      const button = await shareButton();
      await act(async () => {
        fireEvent.click(button);
      });
      expect(writeText).toHaveBeenCalledWith(window.location.href);
    });
  });

  it("names the estate's owner on a parcel inside an estate, not the Estate registry", async () => {
    const ESTATE_OWNER = evmAddress("0x00000000000000000000000000000000000e5ae7");
    const estateNft = { nft: { ...parcel().nft, id: "estate-6394", category: "estate", contractAddress: landNetwork(1).estate, tokenId: "6394", owner: ESTATE_OWNER, name: "Dragon City", data: { estate: { size: 2, parcels: [{ x: 12, y: -4 }], description: null } } }, order: null, rental: null };
    renderLand({
      nft: parcel({ owner: landNetwork(1).estate, estate: { name: "Dragon City", tokenId: "6394" } }),
      answers: { ...NO_ACTIVITY, "/v1/nfts": (url: URL) => ({ data: [url.searchParams.get("tokenId") === "6394" ? estateNft : parcel({ owner: landNetwork(1).estate, estate: { name: "Dragon City", tokenId: "6394" } })], total: 1 }) },
    });
    expect(await ownerLink()).toHaveAttribute("href", `/shop/accounts/${ESTATE_OWNER}`);
    expect(screen.queryByRole("link", { name: (_, el) => el.getAttribute("href") === `/shop/accounts/${landNetwork(1).estate}` })).toBeNull();
  });

  it("names nobody when the estate a parcel names no longer lists it, or when a registry-held parcel names no estate", async () => {
    const ESTATE_OWNER = evmAddress("0x00000000000000000000000000000000000e5ae7");
    const inEstate = parcel({ owner: landNetwork(1).estate, estate: { name: "Dragon City", tokenId: "6394" } });
    // the estate now holds (13,-4) only
    const moved = { nft: { ...parcel().nft, id: "estate-6394", category: "estate", contractAddress: landNetwork(1).estate, tokenId: "6394", owner: ESTATE_OWNER, name: "Dragon City", data: { estate: { size: 1, parcels: [{ x: 13, y: -4 }], description: null } } }, order: null, rental: null };
    renderLand({ nft: inEstate, answers: { ...NO_ACTIVITY, "/v1/nfts": (url: URL) => ({ data: [url.searchParams.get("tokenId") === "6394" ? moved : inEstate], total: 1 }) } });
    await screen.findByRole("heading", { level: 1, name: "Corner Lot" });
    await waitFor(() => expect(screen.getByTestId("land-attributes")).toHaveTextContent("Estate"));
    expect(within(screen.getByTestId("land-attributes")).queryByText("Owner")).toBeNull();
    expect(screen.queryByRole("link", { name: (_, el) => el.getAttribute("href") === `/shop/accounts/${ESTATE_OWNER}` })).toBeNull();
    expect(screen.queryByRole("link", { name: (_, el) => el.getAttribute("href") === `/shop/accounts/${landNetwork(1).estate}` })).toBeNull();
  });

  it("names nobody for a registry-held parcel while its estate read is out or when it fails", async () => {
    const inEstate = parcel({ owner: landNetwork(1).estate, estate: { name: "Dragon City", tokenId: "6394" } });
    let estateReads = 0;
    let failEstate: (reason: Error) => void = () => {};
    renderLand({
      nft: inEstate,
      answers: {
        ...NO_ACTIVITY,
        "/v1/nfts": (url: URL) => {
          if (url.searchParams.get("tokenId") !== "6394") return { data: [inEstate], total: 1 };
          estateReads += 1;
          return new Promise((_, reject) => {
            failEstate = reject;
          });
        },
      },
    });
    await screen.findByRole("heading", { level: 1, name: "Corner Lot" });
    // the estate read is out
    await waitFor(() => expect(estateReads).toBe(1));
    expect(within(screen.getByTestId("land-attributes")).queryByText("Owner")).toBeNull();
    // and then it fails
    await act(async () => {
      failEstate(new Error("down"));
    });
    await waitFor(() => expect(within(screen.getByTestId("land-attributes")).getByText("Estate")).toBeInTheDocument());
    expect(within(screen.getByTestId("land-attributes")).queryByText("Owner")).toBeNull();
    expect(screen.queryByRole("link", { name: (_, el) => el.getAttribute("href") === `/shop/accounts/${landNetwork(1).estate}` })).toBeNull();
  });

  describe("a parcel inside an estate", () => {
    const ESTATE_OWNER = evmAddress("0x00000000000000000000000000000000000e5ae7");
    const inEstate = parcel({ owner: landNetwork(1).estate, estate: { name: "Dragon City", tokenId: "6394" } });
    const estate = (owner: string) => ({ nft: { ...parcel().nft, id: "estate-6394", category: "estate", contractAddress: landNetwork(1).estate, tokenId: "6394", owner, name: "Dragon City", data: { estate: { size: 2, parcels: [{ x: 12, y: -4 }], description: null } } }, order: null, rental: null });
    const reads = (owner: string): CatalogAnswers => ({ ...NO_ACTIVITY, "/v1/nfts": (url: URL) => ({ data: [url.searchParams.get("tokenId") === "6394" ? estate(owner) : inEstate], total: 1 }) });

    it("gives its estate's owner, who is named on it, no action of an owner on the parcel itself", async () => {
      renderLand({ nft: inEstate, answers: reads(ESTATE_OWNER), account: ESTATE_OWNER });
      expect(await ownerLink()).toHaveAttribute("href", `/shop/accounts/${ESTATE_OWNER}`);
      const box = screen.getByTestId("land-sale-box");
      expect(within(box).queryByTestId("land-owner-actions")).toBeNull();
      expect(within(box).queryByRole("link", { name: /sell|rent|manage|transfer/i })).toBeNull();
      expect(within(box).getByTestId("make-offer")).toHaveAttribute("aria-disabled", "true");
    });

    it("names nobody while the Rentals contract holds its estate", async () => {
      renderLand({ nft: inEstate, answers: reads(RENTALS) });
      const rows = await screen.findByTestId("land-attributes");
      expect(await within(rows).findByText("In the Rentals contract")).toBeInTheDocument();
      expect(within(rows).queryByRole("link", { name: (_, el) => el.getAttribute("href")?.startsWith("/shop/accounts/") ?? false })).toBeNull();
    });

    it("names its estate's owner in the item details too, never the Estate registry", async () => {
      const client = catalogClient("ok", { "/v1/nfts": (url: URL) => ({ data: [url.searchParams.get("tokenId") === "6394" ? estate(ESTATE_OWNER) : inEstate], total: 1 }) });
      render(
        <ShopHarness session="web3" client={client}>
          <QueryClientProvider client={new QueryClient()}>
            <LandTokenDetails result={inEstate as unknown as NftResult} />
          </QueryClientProvider>
        </ShopHarness>,
      );
      const details = screen.getByTestId("land-details");
      expect(await within(details).findByRole("link", { name: (_, el) => el.getAttribute("href") === `/shop/accounts/${ESTATE_OWNER}` })).toBeInTheDocument();
      expect(within(details).queryByRole("link", { name: (_, el) => el.getAttribute("href") === `/shop/accounts/${landNetwork(1).estate}` })).toBeNull();
    });
  });

  // Built in the test: its clock isn't the one the file is read under.
  it.each<[string, () => object, string]>([
    ["when its rental ends once somebody rented it", () => ({ ...listing("executed", LESSOR), expiration: Date.now() - 86_400_000, startedAt: Date.now() - 86_400_000, rentedDays: 7 }), "in 6 days"],
    ["when its listing ends while it is open", () => ({ ...listing("open", LESSOR), expiration: Date.now() + 3 * 86_400_000 }), "in 3 days"],
  ])("says %s", (_, rental, text) => {
    render(
      <ShopHarness session="web3" client={catalogClient("ok", {})}>
        <QueryClientProvider client={new QueryClient()}>
          <LandTokenDetails result={parcel({ owner: RENTALS, rental: rental() }) as unknown as NftResult} />
        </QueryClientProvider>
      </ShopHarness>,
    );
    expect(within(screen.getByTestId("land-details")).getByText("Rental expiration").parentElement).toHaveTextContent(text);
  });

  it("names nobody for a parcel the Estate registry holds when it names no estate", async () => {
    renderLand({ nft: parcel({ owner: landNetwork(1).estate }) });
    await screen.findByRole("heading", { level: 1, name: "Corner Lot" });
    expect(within(screen.getByTestId("land-attributes")).queryByText("Owner")).toBeNull();
    expect(screen.queryByRole("link", { name: (_, el) => el.getAttribute("href") === `/shop/accounts/${landNetwork(1).estate}` })).toBeNull();
  });

  describe("an open offer of the visitor's", () => {
    const BIDDER = evmAddress("0x00000000000000000000000000000000000b1dde");
    const bid = { id: "bid-1", bidder: BIDDER, seller: RESELLER, price: "1000000000000000000", network: "ETHEREUM", chainId: 1, contractAddress: BOOK.land, tokenId: "77", status: "open", createdAt: Date.now() - 60_000, expiresAt: Date.now() + 86_400_000, tradeId: null, fingerprint: "0x", blockchainId: "1", blockNumber: "1", updatedAt: Date.now() };
    const withBid: CatalogAnswers = { ...NO_ACTIVITY, "/v1/bids": { results: [bid], total: 1 } };
    const bidLinks = () => screen.queryAllByRole("link").filter((a) => a.getAttribute("href")?.endsWith("/77/bid"));

    it("can only be cancelled while the Rentals contract holds the LAND, and nothing leads to the bid page", async () => {
      renderLand({ nft: parcel({ owner: RENTALS }), answers: withBid, account: BIDDER });
      const activity = await screen.findByTestId("land-activity");
      expect(await within(activity).findByRole("link", { name: "Cancel" })).toBeInTheDocument();
      expect(within(activity).queryByRole("link", { name: "Update" })).toBeNull();
      expect(screen.getByTestId("make-offer")).not.toHaveAttribute("href");
      expect(bidLinks()).toHaveLength(0);
    });

    it("can only be cancelled on a parcel inside an estate, and nothing leads to the bid page", async () => {
      renderLand({ nft: parcel({ owner: landNetwork(1).estate, estate: { name: "Dragon City", tokenId: "6394" } }), answers: withBid, account: BIDDER });
      const activity = await screen.findByTestId("land-activity");
      expect(await within(activity).findByRole("link", { name: "Cancel" })).toBeInTheDocument();
      expect(within(activity).queryByRole("link", { name: "Update" })).toBeNull();
      expect(screen.getByTestId("make-offer")).not.toHaveAttribute("href");
      expect(bidLinks()).toHaveLength(0);
    });

    it.each([
      ["its bidder can only cancel it", BIDDER, "Cancel"],
      ["its owner can't accept it", RESELLER, null],
    ] as const)("on a LAND reported as stolen: %s", async (_, account, left) => {
      renderLand({ answers: { ...withBid, [`/v1/reported-tokens/1/${BOOK.land}/77`]: { ok: true, data: { reported: true } } }, account });
      const activity = await screen.findByTestId("land-activity");
      expect(await within(activity).findByText("Time Left")).toBeInTheDocument();
      await screen.findAllByText("This item was reported as stolen. It can't be bought, sold or rented here.");
      for (const name of ["Update", "Accept", "Cancel"]) expect(within(activity).queryAllByRole("link", { name })).toHaveLength(name === left ? 1 : 0);
    });

    it("one its owner accepted, and may still go through, is followed on a LAND reported as stolen", async () => {
      reserveOfferAccept(tokenKey({ chainId: 1, contractAddress: BOOK.land, tokenId: "77" }), { offer: offerKey({ ...bid, tradeId: undefined }) });
      onTestFinished(resetCancelledOffersForTests);
      renderLand({ answers: { ...withBid, [`/v1/reported-tokens/1/${BOOK.land}/77`]: { ok: true, data: { reported: true } } }, account: RESELLER });
      const activity = await screen.findByTestId("land-activity");
      expect(await within(activity).findByRole("link", { name: "View status" })).toHaveAttribute("href", expect.stringContaining(`/shop/token/${BOOK.land}/77/bids?bid=`));
      await screen.findByTestId("token-reported");
      expect(within(activity).getByRole("link", { name: "View status" })).toBeInTheDocument();
    });

    it("can be updated, and offers made, once the LAND is out of the Rentals contract", async () => {
      renderLand({ answers: withBid, account: BIDDER });
      const activity = await screen.findByTestId("land-activity");
      expect(await within(activity).findByRole("link", { name: "Update" })).toHaveAttribute("href", `/shop/token/${BOOK.land}/77/bid`);
      expect(within(activity).getByRole("link", { name: "Cancel" })).toBeInTheDocument();
      expect(screen.getByTestId("make-offer")).toHaveAttribute("href", `/shop/token/${BOOK.land}/77/bid`);
    });
  });

  it("asks for each bidder once, for the face and the name", async () => {
    const bidders = [1, 2, 3, 4].map((n) => `0x${`c${n}`.repeat(20)}`);
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const ids = (JSON.parse(String(init?.body ?? "{}")) as { ids?: string[] }).ids ?? [];
        asked.push(...ids.filter((id) => bidders.includes(id)));
        return new Response(JSON.stringify(ids.map((id) => ({ avatars: [{ ethAddress: id, userId: id, name: `N${id.slice(2, 4)}`, hasClaimedName: true, avatar: {} }] }))), { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    const bids = [...bidders, bidders[0]!].map((bidder, i) => bidRow({ id: `b${i}`, contractAddress: BOOK.land, tokenId: "77", chainId: 1, bidder }));
    renderLand({ answers: { ...NO_ACTIVITY, "/v1/bids": { results: bids, total: bids.length } } });
    const activity = await screen.findByTestId("land-activity");
    expect((await within(activity).findAllByRole("link", { name: "Nc1" }))).toHaveLength(2);
    expect([...asked].sort()).toEqual([...bidders].sort());
  });

  it("lists every open offer, past the hundred of one answer", async () => {
    const bids = Array.from({ length: 101 }, (_, i) => bidRow({ id: `b${i}`, contractAddress: BOOK.land, tokenId: "77", chainId: 1 }));
    renderLand({
      answers: {
        ...NO_ACTIVITY,
        "/v1/bids": (url: URL) => {
          const offset = Number(url.searchParams.get("offset"));
          return { results: bids.slice(offset, offset + 100), total: bids.length };
        },
      },
    });
    const list = await screen.findByTestId("land-bids");
    expect(within(list).getAllByText("Time Left")).toHaveLength(101);
  });

  it("names the tenant to the owner", async () => {
    const tenant = `0x${"d4".repeat(20)}`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify([{ avatars: [{ ethAddress: tenant, userId: tenant, name: "Tessa", hasClaimedName: true, avatar: {} }] }]), { status: 200, headers: { "content-type": "application/json" } })),
    );
    renderLand({ nft: parcel({ owner: RENTALS, rental: { ...listing("executed", EARLIER_OWNER), tenant, startedAt: Date.now() } }), account: EARLIER_OWNER });
    const name = await screen.findByText("Tessa");
    expect(name.closest("[data-tone]")).toHaveTextContent(/^Rented until .+Tessa rents it for .+ MANA a day/);
    expect(name).toHaveAttribute("title", tenant);
  });

  it("shows who sold, bought, let and rented by the name of their profile", async () => {
    const people = { [`0x${"5e".repeat(20)}`]: "Ada", [`0x${"b0".repeat(20)}`]: "Bo" };
    const [ada, bo] = Object.keys(people) as [string, string];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const ids = (JSON.parse(String(init?.body ?? "{}")) as { ids?: string[] }).ids ?? [];
        return new Response(JSON.stringify(ids.filter((id) => people[id]).map((id) => ({ avatars: [{ ethAddress: id, userId: id, name: people[id], hasClaimedName: true, avatar: {} }] }))), { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    renderLand({
      answers: {
        ...NO_ACTIVITY,
        "/v1/sales": { data: [{ id: "sale-1", seller: ada, buyer: bo, type: "order", timestamp: Date.now(), price: "1000000000000000000", network: "ETHEREUM", chainId: 1, contractAddress: BOOK.land, tokenId: "77", itemId: null, txHash: "0x" }], total: 1 },
        "/v1/rentals-listings": { ok: true, data: { results: [{ ...listing("executed", ada), tenant: bo }], total: 1 } },
      },
    });
    const sales = await screen.findByTestId("land-sales");
    expect((await within(sales).findAllByRole("link", { name: "Ada" }))[0]).toHaveAttribute("href", `/shop/accounts/${ada}`);
    expect(within(sales).getAllByRole("link", { name: "Bo" })[0]).toHaveAttribute("href", `/shop/accounts/${bo}`);
    fireEvent.click(screen.getByRole("tab", { name: "Rentals" }));
    const rentals = await screen.findByTestId("land-rentals");
    expect((await within(rentals).findAllByRole("link", { name: "Ada" }))[0]).toHaveAttribute("href", `/shop/accounts/${ada}`);
    expect(within(rentals).getAllByRole("link", { name: "Bo" })[0]).toHaveAttribute("href", `/shop/accounts/${bo}`);
  });

  describe("the latest sales", () => {
    it("say there are none once the read answers with no sales", async () => {
      renderLand({ answers: { ...NO_ACTIVITY, "/v1/sales": { data: [], total: 0 } } });
      const sales = await screen.findByTestId("land-sales");
      expect(within(sales).getByText("Latest Sales")).toBeInTheDocument();
      expect(within(sales).getByText("No sales yet")).toBeInTheDocument();
    });

    it("go back to the last page that has sales when a later page comes back empty, and never say there are none", async () => {
      const sale = (i: number) => ({ id: `sale-${i}`, seller: RESELLER, buyer: BOOK.buyer, type: "order", timestamp: Date.now() - i * 60_000, price: "1000000000000000000", network: "ETHEREUM", chainId: 1, contractAddress: BOOK.land, tokenId: "77", itemId: null, txHash: "0x" });
      let firstPageReads = 0;
      const client = renderLand({
        answers: {
          ...NO_ACTIVITY,
          // six sales at first; by the time page 2 is read, the index holds five
          "/v1/sales": (url: URL) => {
            if (url.searchParams.get("skip") !== "0") return { data: [], total: 5 };
            firstPageReads += 1;
            return { data: [0, 1, 2, 3, 4].map(sale), total: firstPageReads === 1 ? 6 : 5 };
          },
        },
      });
      const sales = await screen.findByTestId("land-sales");
      expect(await within(sales).findByText(/Showing 1-5\s+of 6/)).toBeInTheDocument();
      fireEvent.click(within(screen.getByRole("navigation", { name: "Latest Sales" })).getByRole("button", { name: "2" }));
      await waitFor(() => expect(firstPageReads).toBe(2));
      const again = await screen.findByTestId("land-sales");
      await waitFor(() => expect(within(again).getAllByRole("row")).toHaveLength(6));
      expect(within(again).queryByText("No sales yet")).toBeNull();
      expect(client.calls.filter((c) => c.url.includes("/v1/sales") && c.url.includes("skip=0"))).toHaveLength(2);
    });

    it("count the rows they show when the read names no total", async () => {
      const sale = { id: "sale-1", seller: RESELLER, buyer: BOOK.buyer, type: "order", timestamp: Date.now(), price: "1000000000000000000", network: "ETHEREUM", chainId: 1, contractAddress: BOOK.land, tokenId: "77", itemId: null, txHash: "0x" };
      renderLand({ answers: { ...NO_ACTIVITY, "/v1/sales": { data: [sale] } } });
      expect(await within(await screen.findByTestId("land-sales")).findByText("Showing 1-1 of 1")).toBeInTheDocument();
    });

    it("say a failed read failed, with another try", async () => {
      renderLand();
      const sales = await screen.findByTestId("land-sales");
      expect(await within(sales).findByText("The sales could not be loaded")).toBeInTheDocument();
      expect(within(sales).getByRole("button", { name: "Try again" })).toBeInTheDocument();
    });
  });

  it.each([
    ["the index is behind", "outage", "This LAND cannot be shown right now. This is a delay in our index.", "warning"],
    ["the read failed", "error", "This LAND could not be loaded.", "error"],
  ] as const)("says that it can't be shown when %s, without the server's own reason", async (_, scenario, text, tone) => {
    renderLand({ scenario });
    const notice = (await screen.findByText(text)).closest("[role=alert]");
    expect(notice).toHaveAttribute("data-tone", tone);
    expect(notice).toHaveTextContent(new RegExp(`^${text.replaceAll(".", "\\.")}\\s*Try again$`));
  });

  it("loads in the page's own layout: the breadcrumb, the preview and land-info placeholders", async () => {
    renderLand({ answers: { ...NO_ACTIVITY, "/v1/nfts": new Promise(() => {}) } });
    const page = await screen.findByTestId("land-branch");
    expect(page).toHaveAttribute("data-state", "loading");
    expect(page).toHaveClass("shop-landpdp");
    expect(within(page).getByTestId("land-preview-skeleton")).toBeInTheDocument();
  });
});

describe("a LAND page for a web3 kind the host only guessed (a sign-in it never recorded)", () => {
  it("shows none of LAND's Ethereum actions, as for an email account", async () => {
    const account = "0x00000000000000000000000000000000000a11ce" as EvmAddress;
    const client = catalogClient("ok", { "/v1/nfts": { data: [parcel()], total: 1 }, "/v1/items": { data: [], total: 0 }, "/v3/catalog/unified": { data: [], total: 0 }, ...NO_ACTIVITY });
    render(
      <ShopHarness session="web3" client={client} host={fixtureHost("web3", account, { web3Usable: false })}>
        <QueryClientProvider client={new QueryClient()}>
          <LandBranch contractAddress={BOOK.land} tokenId="77" viewer={account} />
        </QueryClientProvider>
      </ShopHarness>,
    );
    expect(await screen.findByTestId("land-attributes")).toBeInTheDocument();
    expect(screen.queryByTestId("make-offer")).toBeNull();
    expect(screen.queryByTestId("land-buy")).toBeNull();
  });

});

describe("a LAND page's MANA amounts, for a reader before any hover", () => {
  /** A test build's chains, where each network's MANA has its own name. */
  const TEST_CHAINS = { ethereum: 11155111, polygon: 80002 };
  const listed = (network: "ETHEREUM" | "MATIC") => ({
    ...parcel(),
    nft: { ...parcel().nft, activeOrderId: "order-77" },
    order: { id: "order-77", marketplaceAddress: `0x${"8".repeat(40)}`, contractAddress: BOOK.land, tokenId: "77", owner: RESELLER, buyer: null, price: "1500000000000000000000", status: "open", expiresAt: 1_900_000_000_000, createdAt: 1_780_000_000_000, updatedAt: 1_780_000_000_000, network, chainId: network === "MATIC" ? 80002 : 11155111, issuedId: null, tradeId: null },
  });

  it.each([
    ["ETHEREUM", "MANA on Sepolia"],
    ["MATIC", "MANA on Polygon Amoy"],
  ] as const)("reads a listing's price on %s with the MANA its mark names", async (network, name) => {
    renderLand({ nft: listed(network), chains: TEST_CHAINS });
    const price = await screen.findByTestId("land-price");
    expect(textWithoutHidden(price)).toMatch(new RegExp(`^1,500 ${name}\\b`));
    await userEvent.hover(price.querySelector("svg")!);
    expect(screen.getAllByRole("tooltip").map((tip) => tip.textContent)).toEqual([name]);
  });

  it("draws no tip on the empty sales' illustration, while the listing's price still names its MANA", async () => {
    renderLand({ nft: listed("ETHEREUM"), answers: { ...NO_ACTIVITY, "/v1/sales": { data: [], total: 0 } }, chains: TEST_CHAINS });
    const sales = await screen.findByTestId("land-sales");
    await within(sales).findByText("No sales yet");
    await userEvent.hover(sales.querySelector("svg")!);
    expect(screen.queryAllByRole("tooltip")).toEqual([]);
    await userEvent.hover((await screen.findByTestId("land-price")).querySelector("svg")!);
    expect(screen.getAllByRole("tooltip").map((tip) => tip.textContent)).toEqual(["MANA on Sepolia"]);
  });

  it("reads the rental price per day with its MANA", async () => {
    renderLand({ nft: parcel({ rental: listing("open", EARLIER_OWNER) }), chains: TEST_CHAINS });
    expect(textWithoutHidden(await screen.findByTestId("land-rent-price"))).toMatch(/^1 MANA on Sepolia\/ day/);
  });

  it("reads each sale's price with its own network's MANA", async () => {
    const sale = (i: number, network: string) => ({ id: `sale-${i}`, seller: RESELLER, buyer: BOOK.buyer, type: "order", timestamp: Date.now() - i * 60_000, price: "1000000000000000000", network, chainId: 1, contractAddress: BOOK.land, tokenId: "77", itemId: null, txHash: "0x" });
    renderLand({ answers: { ...NO_ACTIVITY, "/v1/sales": { data: [sale(0, "ETHEREUM"), sale(1, "MATIC")], total: 2 } }, chains: TEST_CHAINS });
    const sales = await screen.findByTestId("land-sales");
    await waitFor(() => expect(within(sales).getAllByRole("row")).toHaveLength(3));
    const [, first, second] = within(sales).getAllByRole("row").map(textWithoutHidden);
    expect(first).toContain("1 MANA on Sepolia");
    expect(second).toContain("1 MANA on Polygon Amoy");
  });

  it("names the MANA on the production chains with no host", async () => {
    renderLand({ nft: listed("ETHEREUM") });
    expect(textWithoutHidden(await screen.findByTestId("land-price"))).toMatch(/^1,500 MANA on Ethereum\b/);
  });
});
