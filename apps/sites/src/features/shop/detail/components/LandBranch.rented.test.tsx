// @vitest-environment jsdom
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BOOK } from "@shop/payment/fixtures";
import { landNetwork } from "@shop/land/contracts";
import { invalidateShopQueries } from "@shop/discovery/queryCache";
import { evmAddress, type EvmAddress } from "@shop/model/address";
import { catalogClient, fixtureHost, RESELLER, ShopHarness, type CatalogAnswers } from "../../discovery/fixtures";
import { CONFIRMED_FOR_MS, confirmRented, purchasesChangeHands, resetConfirmedForTests } from "../../market/lib/confirmed-sales";
import { memoryRecords } from "../../market/ethereum/testing";
import { pageRecords, type SendRecord } from "../../market/ethereum/records";
import { rentKey } from "../../market/ethereum/venue";
import { setRpcTransport } from "../../market/lib/rpc";
import LandBranch from "./LandBranch";

const { rentals: RENTALS, estate: ESTATES } = landNetwork(1);
const LESSOR = RESELLER;
const TENANT = BOOK.buyer;
const OTHER = evmAddress("0x0000000000000000000000000000000000007e57");
const LAND = { contractAddress: BOOK.land, tokenId: "77", chainId: 1 };
const HELD = "Offers open again once this LAND is back from its rental.";
const KEY = "dcl-shop-rented:v1";

const listing = (contractAddress: string, over: object = {}) => ({
  id: "rental-1", nftId: `${contractAddress}-77`, category: "parcel", searchText: "", network: "ETHEREUM", chainId: 1, expiration: Date.now() + 86_400_000, signature: "0x", nonces: ["0", "0", "0"], tokenId: "77", contractAddress,
  rentalContractAddress: RENTALS, lessor: LESSOR, tenant: null, status: "open", createdAt: 0, updatedAt: 0, startedAt: null, periods: [{ minDays: 7, maxDays: 7, pricePerDay: "1000000000000000000" }], target: "0x0000000000000000000000000000000000000000", rentedDays: null, ...over,
});
type Row = { nft: Record<string, unknown>; order: object | null; rental: object | null };
/** Its owner's: on sale and for rent, as the reads have it until they know of the rental. */
const before = (contractAddress: string = BOOK.land): Row => ({
  nft: {
    id: `${contractAddress}-77`, activeOrderId: "order-1", category: contractAddress === ESTATES ? "estate" : "parcel", chainId: 1, contractAddress, createdAt: 0, image: "", issuedId: null, itemId: null, name: "Corner Lot", network: "ETHEREUM", openRentalId: "rental-1", owner: LESSOR, tokenId: "77", soldAt: 0, updatedAt: 0, url: "",
    data: contractAddress === ESTATES ? { estate: { size: 1, parcels: [{ x: 12, y: -4 }], description: null } } : { parcel: { x: "12", y: "-4", description: null, estate: null } },
  },
  order: { id: "order-1", tradeId: null, marketplaceAddress: RENTALS, contractAddress, tokenId: "77", owner: LESSOR, buyer: null, price: "5000000000000000000", status: "open", expiresAt: Date.now() + 86_400_000, createdAt: 0, updatedAt: 0, network: "ETHEREUM", chainId: 1, issuedId: null },
  rental: listing(contractAddress),
});
const rentedRow = (over: Partial<Row> = {}): Row => {
  const row = before();
  return { nft: { ...row.nft, owner: RENTALS, activeOrderId: null, openRentalId: null }, order: null, rental: listing(BOOK.land, { status: "executed", tenant: TENANT, startedAt: Date.now(), rentedDays: 7 }), ...over };
};

let served: Row;
let asked: number;
/** Who the chain says holds the LAND; null while it can't be read. */
let holds: string | null;
let undo: () => void;

function page({ account = TENANT as EvmAddress | null, contract = BOOK.land as string }: { account?: EvmAddress | null; contract?: string } = {}) {
  const answers: CatalogAnswers = { "/v1/nfts": () => (asked++, { data: [served], total: 1 }), "/v1/items": { data: [], total: 0 }, "/v3/catalog/unified": { data: [], total: 0 }, "/v1/orders": { data: [], total: 0 }, "/v1/bids": { results: [], total: 0 }, "/v1/rentals-listings": { ok: true, data: { results: [], total: 0 } } };
  return render(
    <ShopHarness session={account ? "web3" : "signedOut"} client={catalogClient("ok", answers)} host={account ? fixtureHost("web3", account) : undefined}>
      <QueryClientProvider client={new QueryClient()}>
        <LandBranch contractAddress={contract} tokenId="77" viewer={account} />
      </QueryClientProvider>
    </ShopHarness>,
  );
}
const box = () => screen.findByTestId("land-sale-box");
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const rent = (over: object = {}, token = LAND, account: string = TENANT) => confirmRented(token, { listing: "rental-1", days: 7, sentAt: Date.now(), ...over }, account);
/** The page is loaded again in the same tab. */
function reload() {
  const kept = sessionStorage.getItem(KEY);
  cleanup();
  invalidateShopQueries();
  resetConfirmedForTests();
  if (kept) sessionStorage.setItem(KEY, kept);
}
async function onSale() {
  expect(await screen.findByRole("tab", { name: "Rent" })).toBeInTheDocument();
  expect(screen.getByTestId("land-buy")).toBeEnabled();
  expect(within(await box()).getByTestId("make-offer")).toHaveAttribute("href", expect.stringMatching(/\/77\/bid$/));
}
async function asRented() {
  await waitFor(() => expect(within(screen.getByTestId("land-sale-box")).getByTestId("make-offer")).toHaveAttribute("aria-disabled", "true"));
  for (const id of ["land-buy", "land-price", "land-rent", "land-rent-price"]) expect(screen.queryByTestId(id)).toBeNull();
  expect(within(screen.getByTestId("land-sale-box")).getByTestId("make-offer")).toHaveAccessibleDescription(HELD);
  expect(await within(screen.getByTestId("land-activity")).findByText(HELD)).toBeInTheDocument();
  expect(screen.queryByText(/Be the first one to make an offer/)).toBeNull();
  expect(screen.queryAllByRole("link").filter((a) => a.getAttribute("href")?.endsWith("/bid"))).toEqual([]);
}

describe("the page of a LAND on sale and for rent, which the account rented here", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } })));
    invalidateShopQueries();
    [served, asked, holds] = [before(), 0, RENTALS];
    undo = setRpcTransport(async (_chain, method) => (method === "eth_call" && holds ? `0x${holds.slice(2).toLowerCase().padStart(64, "0")}` : Promise.reject(new Error("down"))));
  });
  afterEach(() => {
    cleanup();
    undo();
    resetConfirmedForTests();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("should offer to buy it and to make an offer when the account rented nothing", async () => {
    page();
    await onSale();
  });

  it("should show it as rented while the reads don't have the rental", async () => {
    rent();
    page();
    await asRented();
    expect(await box()).toHaveTextContent(`You are renting this parcel until ${new Date(Date.now() + 7 * 86_400_000).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })}.`);
    expect(screen.getByRole("link", { name: "Manage in Creator Hub" })).toBeInTheDocument();
    expect(screen.getByTestId("land-attributes")).toHaveTextContent("In the Rentals contract");
  });

  it("should still show it so after a reload", async () => {
    rent();
    page();
    await asRented();
    reload();
    page();
    await asRented();
  });

  it("should show an Estate so too", async () => {
    served = before(ESTATES);
    rent({}, { ...LAND, contractAddress: ESTATES });
    page({ contract: ESTATES });
    await asRented();
    expect(await box()).toHaveTextContent("You are renting this estate until");
  });

  it("should not say until when if the server dropped the listing and doesn't have the rental", async () => {
    served = { ...before(), rental: null };
    rent();
    page();
    await asRented();
    expect(await box()).toHaveTextContent("Currently not listed for sale");
    // That is for an owner who claimed it back.
    expect(screen.queryByText(/is still in the Rentals contract/)).toBeNull();
  });

  describe("when it extended the rental it had", () => {
    const DAY = 86_400_000;
    const held = (rental: object): Row => ({ ...rentedRow(), rental });

    it("should give no end of its own while the reads only have the listing it took", async () => {
      served = held(listing(BOOK.land));
      rent({ days: 30 });
      page();
      await asRented();
      expect(await box()).toHaveTextContent("Currently not listed for sale");
      expect(await box()).not.toHaveTextContent("until");
      expect(screen.queryByText(/is still in the Rentals contract/)).toBeNull();
    });

    it("should show the end the server has while that is the one from before", async () => {
      served = held(listing(BOOK.land, { id: "rental-0", status: "executed", tenant: TENANT, startedAt: Date.now() - 10 * DAY, rentedDays: 30 }));
      rent({ days: 30 });
      page();
      await asRented();
      const end = new Date(Date.now() + 20 * DAY).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
      expect(await box()).toHaveTextContent(`You are renting this parcel until ${end}.`);
    });
  });

  it.each([
    ["another account", OTHER, LAND],
    ["nobody signed in", null, LAND],
    ["another token", TENANT, { ...LAND, tokenId: "78" }],
    ["the same address on another network", TENANT, { ...LAND, chainId: 137 }],
  ])("should change nothing for %s", async (_, account, token) => {
    rent({}, token);
    page({ account });
    expect(await screen.findByTestId("land-buy")).toBeEnabled();
    await act(async () => {});
    expect(within(await box()).getByTestId("make-offer")).not.toHaveAttribute("aria-disabled");
    const first = asked;
    await pass(60_000);
    expect(asked).toBe(first);
  });

  it("should end once the reads have the rental, and read no more", async () => {
    rent();
    page();
    await asRented();
    const first = asked;
    await pass(3_500);
    expect(asked).toBe(first + 1);
    served = rentedRow();
    await pass(7_000);
    await asRented();
    expect(sessionStorage.getItem(KEY)).toBeNull();
    const last = asked;
    await pass(5 * 60_000);
    expect(asked).toBe(last);
  });

  it("should go on while the reads have the LAND in the Rentals contract and its listing still open", async () => {
    rent();
    served = rentedRow({ rental: listing(BOOK.land) });
    page();
    await asRented();
    await pass(10_000);
    await asRented();
    expect(sessionStorage.getItem(KEY)).not.toBeNull();
  });

  it("should end, with no way to buy it, when the reads have the rental and a sale its owner no longer can make", async () => {
    rent();
    served = rentedRow({ order: before().order });
    page();
    await asRented();
    await waitFor(() => expect(sessionStorage.getItem(KEY)).toBeNull());
    await pass(CONFIRMED_FOR_MS + 60_000);
    await asRented();
  });

  it("should read at most every 30 seconds, and nothing while the page is hidden", async () => {
    rent();
    page();
    await asRented();
    await pass(60_000);
    const settled = asked;
    await pass(60_000);
    expect(asked - settled).toBeLessThanOrEqual(2);
    expect(asked - settled).toBeGreaterThan(0);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const then = asked;
    await pass(2 * 60_000);
    expect(asked).toBe(then);
    hidden.mockReturnValue(false);
    await pass(5_000);
    expect(asked).toBeGreaterThan(then);
    hidden.mockRestore();
  });

  it("should offer it again at the limit when the Rentals contract no longer holds it", async () => {
    rent();
    page();
    await asRented();
    holds = LESSOR;
    await pass(CONFIRMED_FOR_MS - 60_000);
    await asRented();
    await pass(70_000);
    await onSale();
    expect(sessionStorage.getItem(KEY)).toBeNull();
    const last = asked;
    await pass(5 * 60_000);
    expect(asked).toBe(last);
  });

  it("should offer it again at the limit when the chain can't be read", async () => {
    holds = null;
    rent();
    page();
    await asRented();
    await pass(CONFIRMED_FOR_MS + 30_000);
    await onSale();
  });

  it("should not offer it again at the limit while the Rentals contract holds it, until it doesn't", async () => {
    rent();
    page();
    await asRented();
    await pass(CONFIRMED_FOR_MS + 30_000);
    await asRented();
    holds = LESSOR;
    await pass(CONFIRMED_FOR_MS + 30_000);
    await onSale();
  });

  it("should not count the limit again after a reload, and show nothing of it past that until the chain says the contract holds it", async () => {
    rent();
    await pass(CONFIRMED_FOR_MS - 60_000);
    reload();
    holds = LESSOR;
    page();
    await asRented();
    await pass(70_000);
    await onSale();

    rent();
    vi.setSystemTime(Date.now() + CONFIRMED_FOR_MS + 1_000);
    reload();
    page();
    await onSale();
    await waitFor(() => expect(sessionStorage.getItem(KEY)).toBeNull());

    rent();
    vi.setSystemTime(Date.now() + CONFIRMED_FOR_MS + 1_000);
    reload();
    holds = RENTALS;
    page();
    await asRented();
  });

  it("should end when the account leaves, and not come back with it", async () => {
    purchasesChangeHands(TENANT, null);
    rent();
    purchasesChangeHands(OTHER, TENANT);
    expect(sessionStorage.getItem(KEY)).toBeNull();
    // One that confirms once its tenant left isn't kept either.
    rent();
    expect(sessionStorage.getItem(KEY)).toBeNull();
    purchasesChangeHands(TENANT, OTHER);
    page();
    await onSale();
  });

  describe("sent by an email account, which left the rent before it was told how it ended", () => {
    const record = (over: Partial<SendRecord> = {}): SendRecord => ({ purchase: rentKey(1, BOOK.land, "77"), step: "buy", attempt: "a", hash: `0x${"ab".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: Date.now() - 120_000, days: "7", outcome: "success", block: "9", settledAt: Date.now() - 60_000, ...over });
    const records = memoryRecords();
    beforeEach(() => void vi.spyOn(pageRecords, "show").mockImplementation((account) => records.show(account)));
    afterEach(() => vi.restoreAllMocks());

    it("should show it as rented when its records have it mined, for what is left of the limit", async () => {
      records.write(TENANT, [record()]);
      holds = null;
      page();
      await asRented();
      expect(await box()).toHaveTextContent("You are renting this parcel until");
      await pass(CONFIRMED_FOR_MS - 30_000);
      await onSale();
    });

    it("should show it as rented once its records have it mined, with the page already open", async () => {
      const sent = record({ outcome: undefined, settledAt: undefined, block: undefined });
      // One from before, long over.
      const old = record({ hash: `0x${"cd".repeat(32)}`, nonce: 2, sentAt: Date.now() - 3 * 86_400_000, settledAt: Date.now() - 3 * 86_400_000 });
      records.write(TENANT, [old, sent]);
      page();
      await onSale();
      await pass(6_000);
      await onSale();
      records.write(TENANT, [old, { ...sent, outcome: "success", block: "9", settledAt: Date.now() }]);
      await pass(3_000);
      await asRented();
      // And it looks no more.
      const shows = vi.mocked(pageRecords.show).mock.calls.length;
      await pass(60_000);
      expect(vi.mocked(pageRecords.show).mock.calls.length).toBe(shows);
    });

    it("should go on offering it when the one on its way fails with the page open", async () => {
      const sent = record({ outcome: undefined, settledAt: undefined, block: undefined });
      records.write(TENANT, [sent]);
      page();
      await onSale();
      records.write(TENANT, [{ ...sent, outcome: "reverted", block: "9", settledAt: Date.now() }]);
      await pass(6_000);
      await onSale();
      expect(sessionStorage.getItem(KEY)).toBeNull();
    });

    it.each<[string, Partial<SendRecord> | (() => Partial<SendRecord>)]>([
      ["still on its way", { outcome: undefined, settledAt: undefined, block: undefined }],
      ["reverted", { outcome: "reverted" }],
      ["dropped", { outcome: "dropped", block: undefined }],
      ["refused", { outcome: "refused", settledAt: undefined, block: undefined }],
      ["only its MANA approval", { step: "approve", days: undefined }],
      ["mined longer ago than the limit", () => ({ sentAt: Date.now() - CONFIRMED_FOR_MS - 120_000, settledAt: Date.now() - CONFIRMED_FOR_MS - 60_000 })],
      ["sent a day ago, and only now seen mined", () => ({ sentAt: Date.now() - 86_400_000 })],
      ["of another LAND", { purchase: rentKey(1, BOOK.land, "78") }],
    ])("should change nothing for one %s", async (_, over) => {
      records.write(TENANT, [record(typeof over === "function" ? over() : over)]);
      page();
      await onSale();
      expect(sessionStorage.getItem(KEY)).toBeNull();
    });
  });

  it("should keep nothing of a rental sent a day ago or more, which may be over", async () => {
    rent({ sentAt: Date.now() - 86_400_000 });
    page();
    await onSale();
  });
});
