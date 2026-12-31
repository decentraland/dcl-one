// @vitest-environment jsdom
import "../../test-setup";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useLocation } from "react-router";
import { useState } from "react";
import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { BOOK } from "@shop/payment/fixtures";
import { landNetwork } from "@shop/land/contracts";
import { readEstateAsShown } from "@shop/land/estate";
import type { EvmAddress } from "@shop/model/address";
import { catalogClient, fixtureHost, RESELLER, ShopHarness } from "../../discovery/fixtures";
import { invalidateShopQueries, peekShopQuery } from "@shop/discovery/queryCache";
import { APPROVAL_STILL_PENDING, TxPendingError } from "../../market/lib/tx";
import type { Trade } from "../../market/lib/trades";
import { buyTradeWithMana, executeLegacyOrder } from "../../market/purchase/executeOrder";
import { dismissRecords, pageRecords } from "../../market/ethereum/records";
import { purchaseKey } from "../../market/ethereum/venue";
import { markOfferCancelled, resetCancelledOffersForTests } from "../../market/store/cancelledOffers";
import { createFakeChain } from "@dcl/one-ui/apps/shop/checkout/fakes";
import { setShopChainReader } from "@/data/lib/shop/checkout/chain/rpc";
import { purchasesChangeHands, resetConfirmedForTests } from "../../market/lib/confirmed-sales";
import { setRpcTransport } from "../../market/lib/rpc";
import { fakeWallet } from "../../market/testing";
import { marketplaceOn } from "../../market/testing-flags";
import { rentalListing } from "../../land/fixtures";
import LandBranch from "./LandBranch";

// The wallet's side of the trade is not under test here: each test says how it ends.
vi.mock("@/features/shop/market/purchase/executeOrder", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../market/purchase/executeOrder")>()),
  buyTradeWithMana: vi.fn(async () => `0x${"e".repeat(64)}`),
  executeLegacyOrder: vi.fn(async () => `0x${"e".repeat(64)}`),
}));

// Nor is its seller's permission: the marketplace may take what is listed.
vi.mock("@/features/shop/market/purchase/sellerPermission", async (original) => ({
  ...(await original<typeof import("../../market/purchase/sellerPermission")>()),
  tradeSellerPermission: async () => "on",
  orderSellerPermission: async () => "on",
}));

vi.mock("@shop/land/estate", async (original) => ({ ...(await original<typeof import("@shop/land/estate")>()), readEstateAsShown: vi.fn() }));
// Nor is the wallet's ETH for the network fee: unread, so Buy never waits on it.
vi.mock("@/features/shop/market/ethereum/purchase", async (original) => ({ ...(await original<typeof import("../../market/ethereum/purchase")>()), readEthereumFee: vi.fn(async () => null) }));

const capability = vi.hoisted(() => ({ on: false }));
vi.mock("@/features/shop/market/ethereum/capability", () => ({ useEthereumByEmail: () => capability.on, holdWallet: () => {}, ethereumWalletNow: () => null }));
vi.mock("@/features/shop/detail/components/EthereumPay", () => ({
  default: ({ open, subject, item, listing, kept, onClose }: { open: boolean; subject: string; item: { kind: string }; listing: { tokenId: string; price: bigint; orderId: string | null; parcels?: object[] } | null; kept: { key: string } | null; onClose(): void }) =>
    !open ? null : !listing ? <div data-testid="ethereum-pay">kept {kept?.key} <button onClick={onClose}>Dismiss</button></div> : <div data-testid="ethereum-pay">{`${listing.tokenId} for ${listing.price} | ${subject} | ${item.kind} | ${listing.orderId} | ${JSON.stringify(listing.parcels)}`}</div>,
}));

/** `SOLD.contract`: the registry of the token the listing gives, when it isn't the LAND registry. */
const { PRICE, SOLD } = vi.hoisted(() => ({ PRICE: "4000000000000000000000", SOLD: { contract: null as string | null } }));
vi.mock("@/features/shop/market/lib/trades", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../market/lib/trades")>();
  const { manaToken } = await import("@shop/market/lib/contracts");
  // The listing the dialog reads: the order's own trade, that token for MANA on Ethereum.
  const trade = (id: string) =>
    ({
      id,
      type: "public_nft_order",
      contract: `0x${"4".repeat(40)}`,
      chainId: 1,
      sent: [{ assetType: actual.TRADE_ASSET.ERC721, contractAddress: SOLD.contract ?? BOOK.land, tokenId: "77", extra: "" }],
      received: [{ assetType: actual.TRADE_ASSET.ERC20, contractAddress: manaToken(1).address, amount: PRICE, extra: "", beneficiary: RESELLER }],
    }) as unknown as Trade;
  return { ...actual, fetchTrade: vi.fn(async (id: string) => trade(id)) };
});

const BOUGHT = "77";
const NEIGHBOUR = "78";
/** A parcel that is part of an Estate, as the node serves it. */
const INSIDE = { parcel: { x: BOUGHT, y: "-4", description: null, estate: { tokenId: "9", name: "Dragon City" } } };
const SALE = `0x${"d".repeat(64)}`;

type Listing = "trade" | "legacy order";
let listing: Listing = "trade";
/** The seller replaced the listing (another trade or order, another price) since the page was read. */
let replaced = false;
/** It was sold, or taken down. */
let ended = false;
/** What a read of a LAND waits for. */
let reading: Promise<void> | null = null;
/** What the read of its listings answers, once its own read has none. */
let listings: () => Promise<object[]> = async () => [];
/** Holds the node's answer that the parcel was reported as stolen; null when nothing was reported. */
let report: Promise<void> | null = null;

/** A parcel listed by RESELLER, through a signed trade or a legacy on-chain order. */
const parcel = (tokenId: string) => ({
  nft: { id: `${BOOK.land}-${tokenId}`, activeOrderId: `order-${tokenId}`, category: "parcel", chainId: 1, contractAddress: BOOK.land, createdAt: 0, data: { parcel: { x: tokenId, y: "-4", description: null, estate: null } }, image: "", issuedId: null, itemId: null, name: `Parcel ${tokenId},-4`, network: "ETHEREUM", openRentalId: null, owner: RESELLER, tokenId, soldAt: 0, updatedAt: 0, url: "" },
  order: ended ? null : { id: `order-${tokenId}${replaced ? "-b" : ""}`, marketplaceAddress: `0x${"8".repeat(40)}`, contractAddress: BOOK.land, tokenId, owner: RESELLER, buyer: null, price: replaced ? `${PRICE}0` : PRICE, status: "open", expiresAt: 1_900_000_000_000, createdAt: 1_780_000_000_000, updatedAt: 1_780_000_000_000, network: "ETHEREUM", chainId: 1, issuedId: null, tradeId: listing === "trade" ? `trade-${tokenId}${replaced ? "-b" : ""}` : null },
  rental: null,
});

/** The open rental of that parcel. */
const rentalOf = (tokenId: string) => ({ id: "rental-1", nftId: `${BOOK.land}-${tokenId}`, category: "parcel", searchText: "", network: "ETHEREUM", chainId: 1, expiration: 1_990_000_000_000, signature: "0x", nonces: ["0", "0", "0"], tokenId, contractAddress: BOOK.land, rentalContractAddress: landNetwork(1).rentals, lessor: RESELLER, tenant: null, status: "open", createdAt: 0, updatedAt: 0, startedAt: null, periods: [{ minDays: 1, maxDays: 30, pricePerDay: "1000000000000000000" }], target: `0x${"0".repeat(40)}`, rentedDays: null });

/** Every read of one LAND (its token and open order, `/v1/nfts?tokenId=`), counted per parcel. */
let reads: Record<string, number> = {};

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } })));
  invalidateShopQueries();
  reads = {};
  replaced = false;
  ended = false;
  reading = null;
  listings = async () => [];
  report = null;
  SOLD.contract = null;
  // The buyer's wallet holds enough MANA for the price, on Ethereum.
  const chain = createFakeChain();
  chain.manaBalances.set(`1:${fakeWallet().address}`, 10n ** 24n);
  setShopChainReader(chain);
});

afterEach(() => {
  setShopChainReader(null);
  vi.unstubAllGlobals();
});

/** Where the page is: what the dialog's My items navigates to. */
let here = "";
function LocationProbe() {
  const location = useLocation();
  here = location.pathname + location.search;
  return null;
}

/** Buy can be pressed: on, and no longer reading what it waits for (the MANA balance, the network fee). */
const buyReady = (button: HTMLElement) =>
  waitFor(() => {
    expect(button).toBeEnabled();
    expect(button).not.toHaveAttribute("aria-busy", "true");
  });

/** The bought parcel's page and its neighbour's, side by side; the buyer opens Buy on the first. */
let signInAs: (account: EvmAddress, kind: "web2" | "web3" | "signedOut") => void = () => {};
async function openBuy(opts: { press?: boolean; /** Only the pages, with nothing pressed. */ visit?: boolean; onSignIn?: () => void } = {}) {
  const wallet = fakeWallet({ chainId: 1 });
  const nfts = async (url: URL) => {
    const tokenId = url.searchParams.get("tokenId");
    if (!tokenId) return { data: [], total: 0 };
    reads[tokenId] = (reads[tokenId] ?? 0) + 1;
    await reading;
    return { data: [parcel(tokenId)], total: 1 };
  };
  const reported = async () => (await report, { ok: true, data: { reported: report !== null } });
  const client = catalogClient("ok", { "/v1/nfts": nfts, "/v1/orders": async () => ({ data: await listings(), total: 0 }), "/v1/items": { data: [], total: 0 }, "/v3/catalog/unified": { data: [], total: 0 }, [`/v1/reported-tokens/1/${BOOK.land}/${BOUGHT}`]: reported });
  const host = fixtureHost("web3", wallet.address as EvmAddress, { provider: () => wallet });
  const queries = new QueryClient();
  const Page = () => {
    const [signedIn, setSignedIn] = useState(host);
    signInAs = (account, kind) => setSignedIn(fixtureHost(kind, account, { provider: () => wallet, onSignIn: opts.onSignIn }));
    return (
      <ShopWalletProvider host={signedIn}>
        <div data-testid="bought">
          <LandBranch contractAddress={BOOK.land} tokenId={BOUGHT} viewer={signedIn.identity?.signer ?? null} />
        </div>
        <div data-testid="neighbour">
          <LandBranch contractAddress={BOOK.land} tokenId={NEIGHBOUR} viewer={wallet.address} />
        </div>
      </ShopWalletProvider>
    );
  };
  render(
    <ShopHarness session="web3" host={host} client={client}>
      {/* The detail page's query client, which the dialog's balances live in. */}
      <QueryClientProvider client={queries}>
        <LocationProbe />
        <Page />
      </QueryClientProvider>
    </ShopHarness>,
  );
  if (opts.visit) return { ...reads };
  fireEvent.click(await within(screen.getByTestId("bought")).findByTestId("land-buy"));
  const confirm = await screen.findByTestId("order-buy");
  await buyReady(confirm);
  const before = { ...reads };
  expect(before).toEqual({ [BOUGHT]: 1, [NEIGHBOUR]: 1 });
  if (opts.press === false) return before;
  await act(async () => fireEvent.click(confirm));
  return before;
}

/** The dialog's own close (its corner button), as the buyer dismisses the notice. */
const close = () => fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]!);

/** How the wallet's side of the purchase ends, for the listing under test. */
function purchaseEnds(how: (opts: { onSubmitted?: (hash: string) => void }) => Promise<string>) {
  if (listing === "trade") vi.mocked(buyTradeWithMana).mockImplementationOnce(how);
  else vi.mocked(executeLegacyOrder).mockImplementationOnce(how);
}

describe("an Estate bought from its page with a wallet", () => {
  const estate = landNetwork(1).estate;
  const parcels = [{ x: 12, y: -4 }, { x: 13, y: -4 }];

  it.each<[Listing, string, boolean]>([
    ["legacy order", "is sold with the parcels the page shows", true],
    ["legacy order", "isn't sold when the registry holds others", false],
    ["trade", "is sold with the parcels the page shows", true],
    ["trade", "isn't sold when the registry holds others", false],
  ])("through a %s, %s", async (kind, _what, asShown) => {
    listing = kind;
    SOLD.contract = estate;
    const executor = vi.mocked(kind === "trade" ? buyTradeWithMana : executeLegacyOrder);
    executor.mockClear();
    const fingerprint = `0x${"ab".repeat(32)}` as const;
    vi.mocked(readEstateAsShown).mockReset().mockResolvedValue({ fingerprint, asShown });
    const { nft, order } = parcel(BOUGHT);
    const row = { nft: { ...nft, category: "estate", contractAddress: estate, name: "Dragon City", data: { estate: { size: 2, parcels, description: null } } }, order: { ...order, contractAddress: estate }, rental: null };
    const wallet = fakeWallet({ chainId: 1 });
    const client = catalogClient("ok", { "/v1/nfts": { data: [row], total: 1 }, "/v1/items": { data: [], total: 0 }, "/v3/catalog/unified": { data: [], total: 0 } });
    render(
      <ShopHarness session="web3" host={fixtureHost("web3", wallet.address as EvmAddress, { provider: () => wallet })} client={client}>
        <QueryClientProvider client={new QueryClient()}>
          <LandBranch contractAddress={estate} tokenId={BOUGHT} viewer={wallet.address} />
        </QueryClientProvider>
      </ShopHarness>,
    );
    fireEvent.click(await screen.findByTestId("land-buy"));
    await waitFor(() => expect(readEstateAsShown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chainId: 1 }), estate, BOUGHT, parcels, expect.anything()));
    if (asShown) {
      await buyReady(screen.getByTestId("order-buy"));
      await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
      // A trade carries the fingerprint its seller signed.
      expect(executor).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(kind === "trade" ? { trade: expect.anything() } : { fingerprint }));
    } else {
      expect(await screen.findByText(/This Estate's parcels changed/)).toBeInTheDocument();
      expect(screen.queryByTestId("order-buy")).toBeNull();
      expect(executor).not.toHaveBeenCalled();
    }
  });
});

describe.each<Listing>(["trade", "legacy order"])("a LAND bought from its page through a %s", (kind) => {
  beforeEach(() => {
    listing = kind;
  });

  it("a listing replaced while its dialog is open: the dialog says so, Buy stays off, and nothing is bought", async () => {
    await openBuy({ press: false });
    replaced = true;
    // The page reads the LAND again in place (its data kept while it does), and finds the new listing.
    await act(async () => invalidateShopQueries("nothing-cached-under-this"));
    expect(await screen.findByTestId("purchase-changed")).toHaveTextContent("This listing changed. Close and review it again.");
    const confirm = screen.getByTestId("order-buy");
    expect(confirm).toBeDisabled();
    const executor = vi.mocked(kind === "trade" ? buyTradeWithMana : executeLegacyOrder);
    const calls = executor.mock.calls.length;
    await act(async () => fireEvent.click(confirm));
    expect(executor.mock.calls.length).toBe(calls);
  });

  it("a report read while its dialog is open: the dialog says so, and nothing is bought", async () => {
    let release = (): void => undefined;
    report = new Promise<void>((r) => (release = r));
    await openBuy({ press: false });
    await act(async () => release());
    expect(await screen.findByTestId("purchase-changed")).toHaveTextContent("This item was reported as stolen. It can't be bought, sold or rented here.");
    const confirm = screen.getByTestId("order-buy");
    expect(confirm).toBeDisabled();
    const executor = vi.mocked(kind === "trade" ? buyTradeWithMana : executeLegacyOrder);
    const calls = executor.mock.calls.length;
    await act(async () => fireEvent.click(confirm));
    expect(executor.mock.calls.length).toBe(calls);
  });

  it("a purchase already sent stays on screen when the report is read", async () => {
    let release = (): void => undefined;
    report = new Promise<void>((r) => (release = r));
    purchaseEnds(async (opts) => {
      opts.onSubmitted?.(SALE);
      throw new TxPendingError(SALE, "The purchase");
    });
    await openBuy();
    await screen.findByTestId("order-pending");
    await act(async () => release());
    expect(screen.getByTestId("order-pending")).toBeInTheDocument();
  });

  it("My items after the purchase opens the LAND shelf, where the parcel bought is", async () => {
    await openBuy();
    await screen.findByTestId("order-complete");
    fireEvent.click(screen.getByRole("button", { name: "Go to my items" }));
    expect(here).toBe("/shop/my-items?section=land");
  });

  it("keeps its success up, then reads that LAND again once it closes, and not its neighbour", async () => {
    const before = await openBuy();
    // The success screen (its title and the status region both say so).
    expect(await screen.findByTestId("order-complete")).toBeTruthy();
    // Not read under the success: a read empties the page until it answers, and would take the dialog with it.
    // My items has read what the LAND looks like, to show it at once.
    const during = { ...before, [BOUGHT]: before[BOUGHT]! + 1 };
    expect(reads).toEqual(during);

    // Both dialogs, on the checkout dialogs' shell, close with Continue shopping.
    fireEvent.click(screen.getByRole("button", { name: "Continue shopping" }));
    await waitFor(() => expect(reads[BOUGHT]).toBe(during[BOUGHT]! + 1));
    expect(reads[NEIGHBOUR]).toBe(before[NEIGHBOUR]);
    // The page says whose it is before its reads do, and offers nobody else's actions on it.
    const page = within(screen.getByTestId("bought"));
    expect(await page.findByTestId("token-bought")).toHaveTextContent("You bought this. It can take a few minutes before you can sell or transfer it.");
    expect(page.queryByTestId("land-buy")).toBeNull();
    expect(page.queryByTestId("make-offer")).toBeNull();
    expect(page.queryByText("Owner")).toBeNull();
    expect(page.queryByText(/not listed for sale|can only be purchased/)).toBeNull();
  });

  it("says whose it is after a reload too, while the server still names the seller", async () => {
    await openBuy();
    await screen.findByTestId("order-complete");
    cleanup();
    const kept = sessionStorage.getItem("dcl-shop-bought:v1")!;
    resetConfirmedForTests();
    sessionStorage.setItem("dcl-shop-bought:v1", kept);
    invalidateShopQueries();
    onTestFinished(
      setRpcTransport(async (_chain, method) => {
        if (method === "eth_call") return `0x${fakeWallet().address.slice(2).toLowerCase().padStart(64, "0")}`;
        throw new Error("down");
      }),
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    await openBuy({ visit: true });
    const page = within(screen.getByTestId("bought"));
    for (const wait of [1_000, 60_000]) {
      await act(async () => void (await vi.advanceTimersByTimeAsync(wait)));
      expect(await page.findByTestId("token-bought")).toBeInTheDocument();
      expect(page.queryByTestId("land-buy")).toBeNull();
      expect(page.queryByTestId("make-offer")).toBeNull();
      expect(page.queryByText("Owner")).toBeNull();
    }
    // The one beside it, not bought, still sells.
    expect(within(screen.getByTestId("neighbour")).getByTestId("land-buy")).toBeInTheDocument();
  });

  it.each(["web2", "web3"] as const)("shows the review to nobody else once a %s account signs in, nor again on its own", async (kind) => {
    await openBuy({ press: false });
    const buyer = fakeWallet().address as EvmAddress;
    act(() => signInAs(BOOK.reseller, kind));
    expect(screen.queryByTestId("order-buy")).toBeNull();
    act(() => signInAs(buyer, "web3"));
    expect(await within(screen.getByTestId("bought")).findByTestId("land-buy")).toBeTruthy();
    expect(screen.queryByTestId("order-buy")).toBeNull();
  });

  it("follows the purchase to its end before another wallet can buy, and shows it nothing of it", async () => {
    const executor = vi.mocked(listing === "trade" ? buyTradeWithMana : executeLegacyOrder);
    executor.mockClear();
    let settle!: () => void;
    const receipt = new Promise<void>((resolve) => (settle = resolve));
    purchaseEnds(async (opts) => {
      opts.onSubmitted?.(SALE);
      await receipt;
      return SALE;
    });
    const before = await openBuy();
    act(() => signInAs(BOOK.buyer, "web3"));
    const buy = within(screen.getByTestId("bought")).getByTestId("land-buy");
    expect(buy).toHaveAttribute("aria-busy", "true");
    expect(screen.getByTestId("land-buy-waits")).toHaveTextContent("Another purchase from this page is still finishing. You can buy once it ends.");
    expect(buy).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(buy);
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => settle());
    expect(screen.queryByTestId("order-complete")).toBeNull();
    await waitFor(() => expect(reads[BOUGHT]).toBeGreaterThan(before[BOUGHT]!));
    expect(screen.queryByRole("dialog")).toBeNull();
    await buyReady(await within(screen.getByTestId("bought")).findByTestId("land-buy"));
    expect(executor).toHaveBeenCalledOnce();
  });

  it("promises nothing of My items to a buyer who signed out and back in while it confirmed", async () => {
    let settle!: () => void;
    const receipt = new Promise<void>((resolve) => (settle = resolve));
    purchaseEnds(async (opts) => {
      opts.onSubmitted?.(SALE);
      await receipt;
      return SALE;
    });
    await openBuy();
    const buyer = fakeWallet().address as EvmAddress;
    act(() => (purchasesChangeHands(null, buyer), signInAs(buyer, "signedOut")));
    act(() => (purchasesChangeHands(buyer, null), signInAs(buyer, "web3")));
    await act(async () => settle());
    const complete = await screen.findByTestId("order-complete");
    expect(complete).toHaveTextContent("Your purchase was successful!");
    expect(screen.queryByText(/is yours|My Items\./)).toBeNull();
    expect(sessionStorage.getItem("dcl-shop-bought:v1")).toBeNull();
  });

  it("says whose it is once it confirms, though its dialog was closed", async () => {
    let owner: string = RESELLER;
    onTestFinished(
      setRpcTransport(async (_chain, method) => {
        if (method === "eth_call") return `0x${owner.slice(2).toLowerCase().padStart(64, "0")}`;
        if (method === "eth_getTransactionReceipt") return owner === RESELLER ? null : { status: "0x1" };
        throw new Error("down");
      }),
    );
    purchaseEnds(async (opts) => {
      opts.onSubmitted?.(SALE);
      throw new TxPendingError(SALE, "The purchase");
    });
    await openBuy();
    await screen.findByTestId("order-pending");
    close();
    const page = within(screen.getByTestId("bought"));
    expect(await page.findByTestId("land-buy")).toBeInTheDocument();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    owner = fakeWallet().address;
    await act(async () => void (await vi.advanceTimersByTimeAsync(31_000)));
    expect(await page.findByTestId("token-bought")).toBeInTheDocument();
    expect(page.queryByTestId("land-buy")).toBeNull();
    expect(page.queryByTestId("make-offer")).toBeNull();
  });

  it("still leads who signed out meanwhile to sign in, with no wait for that purchase", async () => {
    let settle!: () => void;
    const receipt = new Promise<void>((resolve) => (settle = resolve));
    purchaseEnds(async (opts) => {
      opts.onSubmitted?.(SALE);
      await receipt;
      return SALE;
    });
    const signIn = vi.fn();
    await openBuy({ onSignIn: signIn });
    act(() => signInAs(BOOK.buyer, "signedOut"));
    const buy = within(screen.getByTestId("bought")).getByTestId("land-buy");
    expect(buy).not.toHaveAttribute("aria-busy", "true");
    expect(screen.queryByTestId("land-buy-waits")).toBeNull();
    fireEvent.click(buy);
    expect(signIn).toHaveBeenCalledOnce();
    await act(async () => settle());
  });

  it("with the sale still confirming, keeps the notice up, then reads that LAND again once it closes, and not its neighbour", async () => {
    purchaseEnds(async (opts) => {
      opts.onSubmitted?.(SALE);
      throw new TxPendingError(SALE, "The purchase");
    });
    const before = await openBuy();
    expect(await within(await screen.findByTestId("order-pending")).findByText(/Your purchase was sent, and the network hasn't confirmed it yet/)).toBeTruthy();
    // Not read under the notice: a read empties the page until it answers, and would take the dialog with it.
    expect(reads).toEqual(before);

    close();
    await waitFor(() => expect(reads[BOUGHT]).toBe(before[BOUGHT]! + 1));
    expect(reads[NEIGHBOUR]).toBe(before[NEIGHBOUR]);
    expect(await within(screen.getByTestId("bought")).findByTestId("land-buy")).toBeTruthy();
  });

  it.each(["success", "pending"] as const)("reads that LAND again when the sale's %s arrives after the page was left", async (end) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    purchaseEnds(async (opts) => {
      opts.onSubmitted?.(SALE);
      await gate;
      if (end === "pending") throw new TxPendingError(SALE, "The purchase");
      return SALE;
    });
    await openBuy();
    const bought = ["land-token", BOOK.land.toLowerCase(), BOUGHT];
    const neighbour = ["land-token", BOOK.land.toLowerCase(), NEIGHBOUR];
    // Back while the sale's receipt is awaited: nothing has armed the read yet.
    cleanup();
    expect(peekShopQuery(bought, Infinity)).toBeDefined();

    await act(async () => release());
    await waitFor(() => expect(peekShopQuery(bought, Infinity)).toBeUndefined());
    expect(peekShopQuery(neighbour, Infinity)).toBeDefined();
  });

  it("leaves that LAND's read alone when only the approval was confirming as the page was left", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    purchaseEnds(async () => {
      await gate;
      throw new TxPendingError(`0x${"a".repeat(64)}`, "The MANA approval");
    });
    await openBuy();
    const bought = ["land-token", BOOK.land.toLowerCase(), BOUGHT];
    cleanup();
    await act(async () => release());
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(peekShopQuery(bought, Infinity)).toBeDefined();
  });

  it("reads nothing again when only the MANA approval was still confirming", async () => {
    purchaseEnds(async () => {
      throw new TxPendingError(`0x${"a".repeat(64)}`, "The MANA approval");
    });
    const before = await openBuy();
    expect(await within(await screen.findByTestId("order-pending")).findByText(APPROVAL_STILL_PENDING, { exact: false })).toBeTruthy();

    close();
    // A read would empty the page until it answers: its Buy is still there at once, and nothing was asked for.
    expect(screen.queryByTestId("land-trade-buy") ?? screen.queryByTestId("legacy-order-buy")).toBeNull();
    expect(within(screen.getByTestId("bought")).getByTestId("land-buy")).toBeTruthy();
    await act(async () => {});
    expect(reads).toEqual(before);
  });
});

describe("a LAND's page its person comes back to", () => {
  const back = () => act(async () => (focusManager.setFocused(false), focusManager.setFocused(true)));
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => {
    focusManager.setFocused(undefined);
    vi.useRealTimers();
  });
  const wait = () => act(async () => void (await vi.advanceTimersByTimeAsync(6_000)));

  it("reads it once, and shows what changed", async () => {
    await openBuy({ visit: true });
    const page = within(screen.getByTestId("bought"));
    await page.findByTestId("land-buy");
    const asked = reads[BOUGHT]!;
    replaced = true;
    await wait();
    const before = screen.getByTestId("bought").textContent;
    await back();
    await waitFor(() => expect(screen.getByTestId("bought").textContent).not.toBe(before));
    expect(reads[BOUGHT]).toBe(asked + 1);
  });

  it.each<Listing>(["trade", "legacy order"])("says it is gone in the dialog of a %s opened while it was read", async (kind) => {
    listing = kind;
    await openBuy({ visit: true });
    const buy = await within(screen.getByTestId("bought")).findByTestId("land-buy");
    await wait();
    let answer!: () => void;
    reading = new Promise((resolve) => (answer = resolve));
    await back();
    fireEvent.click(buy);
    await buyReady(await screen.findByTestId("order-buy"));
    ended = true;
    await act(async () => answer());
    expect(await screen.findByTestId("seller-permission")).toHaveTextContent("This listing is no longer available.");
    expect(screen.queryByTestId("order-buy")).toBeNull();
    expect(screen.queryByTestId("purchase-changed")).toBeNull();
    close();
    await waitFor(() => expect(screen.queryByTestId("seller-permission")).toBeNull());
    expect(within(screen.getByTestId("bought")).queryByTestId("land-buy")).toBeNull();
  });

  it.each([
    ["are still being read", () => new Promise<object[]>(() => {})],
    ["couldn't be read", () => Promise.reject(new Error("down"))],
  ])("doesn't say it is gone while its listings %s, and sells nothing", async (_what, answers) => {
    await openBuy({ visit: true });
    const buy = await within(screen.getByTestId("bought")).findByTestId("land-buy");
    await wait();
    let answer!: () => void;
    reading = new Promise((resolve) => (answer = resolve));
    await back();
    fireEvent.click(buy);
    await buyReady(await screen.findByTestId("order-buy"));
    ended = true;
    listings = vi.fn(answers);
    await act(async () => answer());
    await waitFor(() => expect(listings).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId("order-buy")).toBeDisabled());
    expect(screen.queryByTestId("seller-permission")).toBeNull();
  });

  it("waits while a purchase is open on it", async () => {
    const before = await openBuy({ press: false });
    await wait();
    await back();
    expect(reads[BOUGHT]).toBe(before[BOUGHT]);
    close();
    await waitFor(() => expect(reads[BOUGHT]).toBe(before[BOUGHT]! + 1));
  });
});

describe("an email account on a LAND for sale", () => {
  const page = (row: object = parcel(BOUGHT), contractAddress: string = BOOK.land, bids: object[] = [], remoteFlags?: Record<string, boolean>, host?: ReturnType<typeof fixtureHost>) => {
    const client = catalogClient("ok", { "/v1/nfts": (url: URL) => (url.searchParams.get("tokenId") ? { data: [row], total: 1 } : { data: [], total: 0 }), "/v1/items": { data: [], total: 0 }, "/v3/catalog/unified": { data: [], total: 0 }, "/v1/bids": { results: bids, total: bids.length } });
    render(
      <ShopHarness session="web2" client={client} remoteFlags={remoteFlags} host={host}>
        <QueryClientProvider client={new QueryClient()}>
          <LandBranch contractAddress={contractAddress} tokenId={BOUGHT} viewer={BOOK.buyer} />
        </QueryClientProvider>
      </ShopHarness>,
    );
  };

  afterEach(() => {
    capability.on = false;
  });

  describe("that it owns", () => {
    /** BOOK.buyer's own parcel: not on sale unless `order`, or lent through the Rentals contract. */
    const owned = ({ order = false, lent = false }: { order?: boolean; lent?: boolean } = {}) => {
      const row = parcel(BOUGHT);
      return {
        ...row,
        nft: { ...row.nft, owner: lent ? landNetwork(1).rentals : BOOK.buyer, activeOrderId: order ? row.nft.activeOrderId : null },
        order: order ? { ...row.order, owner: BOOK.buyer } : null,
        rental: lent ? { ...rentalOf(BOUGHT), lessor: BOOK.buyer, tenant: RESELLER, status: "executed", startedAt: 1_780_000_000_000, rentedDays: 30 } : null,
      };
    };

    it("transfers it from its page, from its own address, with no Manage", async () => {
      capability.on = true;
      page(owned());
      expect(await screen.findByTestId("land-transfer")).toHaveAttribute("href", `/shop/token/${BOOK.land}/${BOUGHT}/transfer`);
      expect(screen.queryByTestId("land-manage")).toBeNull();
    });

    it.each([
      ["while it can't send on Ethereum", {}, false],
      ["while it is on sale", { order: true }, true],
      ["while the Rentals contract holds it", { lent: true }, true],
    ])("offers no transfer %s", async (_, over, sends) => {
      capability.on = sends;
      page(owned(over));
      expect(await screen.findByTestId("land-sale-box")).toBeInTheDocument();
      await act(async () => {});
      expect(screen.queryByTestId("land-transfer")).toBeNull();
    });

    it("offers no transfer of an Estate with no parcels, which its registry doesn't transfer", async () => {
      capability.on = true;
      const row = owned();
      const estate = landNetwork(1).estate;
      page({ ...row, nft: { ...row.nft, category: "estate", contractAddress: estate, name: "Dragon City", data: { estate: { size: 0, parcels: [], description: null } } } }, estate);
      expect(await screen.findByTestId("land-sale-box")).toBeInTheDocument();
      await act(async () => {});
      expect(screen.queryByTestId("land-transfer")).toBeNull();
    });
  });

  it.each([
    ["can send there", true],
    ["can't send there", false],
  ])("is sent to the rent page of a LAND listed for rent on Ethereum when it %s", async (_, sends) => {
    capability.on = sends;
    const { nft } = parcel(BOUGHT);
    page({ nft: { ...nft, activeOrderId: null }, order: null, rental: rentalOf(BOUGHT) });
    expect(await screen.findByTestId("land-rent-price")).toBeInTheDocument();
    await act(async () => {});
    // Its period is chosen on the rent page, as for a web3 account (LandBranch.view.test.tsx).
    if (sends) expect(screen.getByTestId("land-rent")).toHaveAttribute("href", expect.stringMatching(/\/rent$/));
    else expect(screen.queryByTestId("land-rent")).toBeNull();
  });

  it("sees the price and no way to buy it while it can't send on Ethereum", async () => {
    page();
    expect(await screen.findByTestId("land-price")).toBeTruthy();
    for (const id of ["land-buy", "make-offer"]) expect(screen.queryByTestId(id)).toBeNull();
  });

  it.each([
    ["asks to sign in again beside the price while email accounts buy on Ethereum", true],
    ["shows the price alone while they don't", false],
  ])("whose sign-in here ended: %s", async (_, on) => {
    capability.on = false;
    const signIn = vi.fn();
    page(parcel(BOUGHT), BOOK.land, [], { "dapps-shop-ethereum-by-email": on }, fixtureHost("web2", undefined, { signerAway: () => "managed", provider: () => null, onSignIn: signIn }));
    expect(await screen.findByTestId("land-price")).toBeTruthy();
    await act(async () => {});
    expect(screen.queryByTestId("land-buy")).toBeNull();
    expect(screen.queryByText(/wallet/i)).toBeNull();
    if (!on) return expect(screen.queryByTestId("land-sign-in")).toBeNull();
    expect(screen.getByTestId("land-sign-in-again")).toHaveTextContent(/^Sign in again to continue\.$/);
    fireEvent.click(screen.getByTestId("land-sign-in"));
    expect(signIn).toHaveBeenCalledOnce();
  });

  it("buys it from its own address where it can, and makes an offer, but still sees no rent nor manage", async () => {
    capability.on = true;
    listing = "trade";
    page();
    fireEvent.click(await screen.findByTestId("land-buy"));
    expect(await screen.findByTestId("ethereum-pay")).toHaveTextContent(`${BOUGHT} for ${PRICE} | This LAND | LAND | null | undefined`);
    expect(screen.queryByTestId("order-buy")).toBeNull();
    expect(screen.getByTestId("make-offer")).toHaveAttribute("href", `/shop/token/${BOOK.land}/${BOUGHT}/bid`);
    for (const id of ["land-rent", "land-manage"]) expect(screen.queryByTestId(id)).toBeNull();
  });

  it.each([
    ["what it signed, where it can send on Ethereum", "trade", true, true],
    ["nothing while it can't", "trade", false, false],
    ["an older listing too", "legacy order", true, true],
  ] as const)("takes its own LAND off sale: %s", async (_, kind, on, shown) => {
    capability.on = on;
    listing = kind;
    const own = parcel(BOUGHT);
    page({ ...own, nft: { ...own.nft, owner: BOOK.buyer } });
    await screen.findByTestId("land-price");
    if (shown) expect(await screen.findByTestId("land-remove")).toHaveAttribute("href", `/shop/token/${BOOK.land}/${BOUGHT}/cancel`);
    else expect(screen.queryByTestId("land-remove")).toBeNull();
    expect(screen.queryByTestId("land-manage")).toBeNull();
  });

  it.each([
    ["while it may sell there", true, null, "", true],
    ["not with the email trading switch off", false, null, "", false],
    ["not while that switch is unknown", undefined, null, "", false],
    ["one already on sale", true, "keep", "", true],
    ["one the Rentals contract holds", true, null, "rented", true],
    ["an Estate with LAND", true, null, "estate", true],
  ])("sends the owner to its manage page to put its LAND up for sale or for rent: %s", async (_, trading, order, where, shown) => {
    const rented = where === "rented";
    capability.on = true;
    onTestFinished(marketplaceOn());
    const own = parcel(BOUGHT);
    const estate = where === "estate";
    const { rentals, ...net } = landNetwork(1);
    const land = estate ? net.estate : net.land;
    const as = estate ? { category: "estate", data: { estate: { size: 1, parcels: [{ x: 12, y: -4 }], description: null } } } : {};
    const rental = rented ? rentalListing({ status: "executed", tenant: RESELLER, startedAt: Date.now(), rentedDays: 7, tokenId: BOUGHT, contractAddress: land, lessor: BOOK.buyer } as never) : null;
    page({ ...own, ...(order ? {} : { order: null }), rental, nft: { ...own.nft, contractAddress: land, owner: rented ? rentals : BOOK.buyer, ...as } } as never, land, [], trading === undefined ? undefined : { "dapps-shop-email-trading": trading });
    await screen.findByTestId("land-sale-box");
    if (shown) expect(await screen.findByTestId("land-manage")).toHaveAttribute("href", `/shop/token/${land}/${BOUGHT}/manage`);
    else expect(screen.queryByTestId("land-manage")).toBeNull();
    // What sells it is there.
    expect(screen.queryByRole("link", { name: "List for sale" })).toBeNull();
  });

  it.each([
    ["to put it up for sale or for rent", false, true, true],
    ["to claim it back", true, false, true],
    ["not with the email trading switch off and nothing rented", false, false, false],
  ])("sends an owner whose signer isn't here to its manage page %s", async (_, lent, trading, shown) => {
    onTestFinished(marketplaceOn());
    const own = parcel(BOUGHT);
    const { land, rentals } = landNetwork(1);
    const rental = lent ? rentalListing({ status: "executed", tenant: RESELLER, startedAt: Date.UTC(2026, 0, 1), rentedDays: 7, tokenId: BOUGHT, contractAddress: land, lessor: BOOK.buyer } as never) : null;
    const host = fixtureHost("web2", BOOK.buyer, { provider: null, signerAway: () => "managed" });
    page({ ...own, order: null, rental, nft: { ...own.nft, contractAddress: land, owner: lent ? rentals : BOOK.buyer } }, land, [], { "dapps-shop-ethereum-by-email": true, "dapps-shop-email-trading": trading }, host);
    await screen.findByTestId("land-sale-box");
    if (shown) expect(await screen.findByTestId("land-manage")).toHaveAttribute("href", `/shop/token/${land}/${BOUGHT}/manage`);
    else expect(screen.queryByTestId("land-manage")).toBeNull();
  });

  it("whose signer isn't here isn't asked to sign in for an Estate with no parcels, which nobody can rent", async () => {
    capability.on = false;
    onTestFinished(marketplaceOn());
    const own = parcel(BOUGHT);
    const { estate } = landNetwork(1);
    const host = fixtureHost("web2", BOOK.buyer, { provider: null, signerAway: () => "managed", onSignIn: vi.fn() });
    const nft = { ...own.nft, category: "estate", contractAddress: estate, owner: RESELLER, data: { estate: { size: 0, parcels: [], description: null } } };
    page({ order: null, rental: rentalListing({ status: "open", tokenId: BOUGHT, contractAddress: estate }), nft }, estate, [], { "dapps-shop-ethereum-by-email": true }, host);
    expect(await screen.findByTestId("land-rent-price")).toBeInTheDocument();
    await act(async () => {});
    expect(screen.queryByTestId("land-rent-sign-in")).toBeNull();
    expect(screen.queryByTestId("land-rent-sign-in-again")).toBeNull();
  });

  it.each([
    ["asks to sign in again in the place of Rent while email accounts rent on Ethereum", true],
    ["shows the rent price alone while they don't", false],
  ])("whose signer isn't here, on a LAND for rent: %s", async (_, on) => {
    capability.on = false;
    onTestFinished(marketplaceOn());
    const own = parcel(BOUGHT);
    const { land } = landNetwork(1);
    const signIn = vi.fn();
    const host = fixtureHost("web2", BOOK.buyer, { provider: null, signerAway: () => "managed", onSignIn: signIn });
    page({ ...own, order: null, rental: rentalListing({ status: "open", tokenId: BOUGHT, contractAddress: land }), nft: { ...own.nft, contractAddress: land, owner: RESELLER } }, land, [], { "dapps-shop-ethereum-by-email": on }, host);
    expect(await screen.findByTestId("land-rent-price")).toBeInTheDocument();
    await act(async () => {});
    expect(screen.queryByTestId("land-rent")).toBeNull();
    expect(screen.queryByText(/wallet/i)).toBeNull();
    if (!on) return expect(screen.queryByTestId("land-rent-sign-in")).toBeNull();
    expect(screen.getByTestId("land-rent-sign-in-again")).toHaveTextContent(/^Sign in again to continue\.$/);
    fireEvent.click(screen.getByTestId("land-rent-sign-in"));
    expect(signIn).toHaveBeenCalledOnce();
  });

  it.each([
    ["Remove listing", "land-remove", true],
    ["Transfer", "land-transfer", false],
  ])("draws Manage and %s, one over the other, each in its own look", async (_, other, onSale) => {
    capability.on = true;
    listing = "legacy order";
    onTestFinished(marketplaceOn());
    const own = parcel(BOUGHT);
    const { land } = landNetwork(1);
    page({ ...own, ...(onSale ? {} : { order: null }), nft: { ...own.nft, contractAddress: land, owner: BOOK.buyer } }, land, [], { "dapps-shop-email-trading": true });
    const looks = [await screen.findByTestId("land-manage"), await screen.findByTestId(other)].map((button) => button.dataset.variant);
    expect(looks).toEqual(["secondary", onSale ? "text" : "dark"]);
  });

  it.each([
    ["a listing to remove", { status: "open", nonces: ["0", "0", "0"] }, false, true, true],
    ["a LAND to claim back", { status: "executed", tenant: RESELLER, startedAt: Date.UTC(2026, 0, 1), rentedDays: 7 }, true, true, true],
    ["a rental still under way", { status: "executed", tenant: RESELLER, startedAt: Date.now(), rentedDays: 7 }, true, true, false],
    ["an ended listing", { status: "cancelled" }, false, true, false],
    ["a listing, while it can't send on Ethereum", { status: "open", nonces: ["0", "0", "0"] }, false, false, false],
  ] as const)("sends the owner to its manage page for %s: %#", async (_, over, inContract, on, shown) => {
    capability.on = on;
    listing = "trade";
    const own = parcel(BOUGHT);
    const rental = rentalListing({ ...over, tokenId: BOUGHT, contractAddress: BOOK.land, lessor: BOOK.buyer } as never);
    page({ ...own, nft: { ...own.nft, owner: inContract ? landNetwork(1).rentals : BOOK.buyer }, rental } as never);
    await screen.findByTestId("land-sale-box");
    if (shown) expect(await screen.findByTestId("land-manage")).toHaveAttribute("href", `/shop/token/${BOOK.land}/${BOUGHT}/manage`);
    else expect(screen.queryByTestId("land-manage")).toBeNull();
  });

  it.each([
    ["its own offer", BOOK.buyer, true, 1],
    ["its own offer while it can't send on Ethereum", BOOK.buyer, false, 0],
    ["somebody else's offer", BOOK.reseller, true, 0],
  ])("cancels %s from its page: %s, %s", async (_whose, bidder, sends, buttons) => {
    capability.on = sends;
    const now = vi.getRealSystemTime();
    page(undefined, undefined, [{ id: "bid-1", tradeId: "trade-1", tradeContractAddress: `0x${"0f".repeat(20)}`, bidder, seller: BOOK.creator, price: "120000000000000000000", status: "open", createdAt: now - 1_000, expiresAt: now + 86_400_000, chainId: 1, network: "ETHEREUM", contractAddress: BOOK.land, tokenId: BOUGHT }]);
    expect(await screen.findByText("Time Left")).toBeInTheDocument();
    const cancel = screen.queryAllByRole("button", { name: "Cancel" });
    expect(cancel).toHaveLength(buttons);
    if (!cancel[0]) return;
    fireEvent.click(cancel[0]);
    expect(await screen.findByTestId("cancel-offer")).toHaveTextContent("120");
    fireEvent.click(screen.getByRole("button", { name: "Keep it" }));
    onTestFinished(resetCancelledOffersForTests);
    act(() => markOfferCancelled("trade-1"));
    expect(screen.getByText("Cancelled")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  });

  it.each([
    ["once it may sell there", { "dapps-shop-email-trading": true }, {}, true],
    ["not with the email trading switch off", {}, {}, false],
    ["not one of the older kind", { "dapps-shop-email-trading": true }, { tradeId: undefined, tradeContractAddress: undefined }, false],
    ["not on a parcel inside an Estate", { "dapps-shop-email-trading": true }, {}, false, { data: INSIDE }],
  ])("accepts an offer on its own LAND: %s", async (_, flags, over, shown, nft: object = {}) => {
    capability.on = true;
    const now = vi.getRealSystemTime();
    const own = parcel(BOUGHT);
    const LAND = landNetwork(1).land;
    page({ ...own, nft: { ...own.nft, contractAddress: LAND, owner: BOOK.buyer, ...nft } }, LAND, [{ id: "bid-1", tradeId: "trade-1", tradeContractAddress: `0x${"0f".repeat(20)}`, bidder: BOOK.reseller, seller: BOOK.buyer, price: "120000000000000000000", status: "open", createdAt: now - 1_000, expiresAt: now + 86_400_000, chainId: 1, network: "ETHEREUM", contractAddress: LAND, tokenId: BOUGHT, ...over }], { "dapps-shop-marketplace-features": true, ...flags });
    expect(await screen.findByText("Time Left")).toBeInTheDocument();
    if (shown) expect(await screen.findByRole("link", { name: "Accept" })).toHaveAttribute("href", `/shop/token/${LAND}/${BOUGHT}/bids?bid=bid-1`);
    else expect(screen.queryByRole("link", { name: "Accept" })).toBeNull();
  });

  it("calls an Estate an Estate, and hands the purchase its order and the parcels on the page", async () => {
    capability.on = true;
    listing = "legacy order";
    const { nft, order } = parcel(BOUGHT);
    const estate = landNetwork(1).estate;
    const parcels = [{ x: 12, y: -4 }, { x: 13, y: -4 }];
    page({ nft: { ...nft, category: "estate", contractAddress: estate, name: "Dragon City", data: { estate: { size: 2, parcels, description: null } } }, order: { ...order, contractAddress: estate }, rental: null }, estate);
    fireEvent.click(await screen.findByTestId("land-buy"));
    expect(await screen.findByTestId("ethereum-pay")).toHaveTextContent(`${BOUGHT} for ${PRICE} | This Estate | Estate | order-${BOUGHT} | ${JSON.stringify(parcels)}`);
  });

  it("sells no Estate with no parcels and takes no offer on it, as the registry doesn't transfer one", async () => {
    capability.on = true;
    listing = "legacy order";
    const { nft, order } = parcel(BOUGHT);
    const estate = landNetwork(1).estate;
    page({ nft: { ...nft, category: "estate", contractAddress: estate, name: "Dragon City", data: { estate: { size: 0, parcels: [], description: null } } }, order: { ...order, contractAddress: estate }, rental: null }, estate);
    expect(await screen.findByTestId("land-price")).toBeTruthy();
    expect(screen.queryByTestId("land-buy")).toBeNull();
    expect(screen.getByTestId("make-offer")).toHaveAttribute("aria-disabled", "true");
    const why = "This Estate has no parcels, so it can't be bought or receive offers.";
    expect(screen.getByTestId("make-offer")).toHaveAccessibleDescription(why);
    expect(screen.getByText(why, { selector: ".shop-landpdp__note" })).toBeInTheDocument();
  });

  it.each([
    ["nothing else", null],
    ["a rental, which the page would otherwise start on", true],
  ])("still shows what the account sent for a LAND that isn't listed any more, with %s on it", async (_what, forRent) => {
    capability.on = true;
    const purchase = purchaseKey({ kind: "legacy", order: { contractAddress: BOOK.land, tokenId: BOUGHT, price: "1", chainId: 1 }, item: { name: "", kind: "" } }, 1);
    localStorage.setItem(`dcl:shop:eth-sends:v1:${BOOK.buyer.toLowerCase()}`, JSON.stringify([{ purchase, step: "buy", attempt: "a", hash: `0x${"1".repeat(64)}`, nonce: 1, maxFee: "1", sentAt: vi.getRealSystemTime() }]));
    onTestFinished(() => localStorage.clear());
    const { nft } = parcel(BOUGHT);
    page({ nft: { ...nft, activeOrderId: null }, order: null, rental: forRent && rentalOf(BOUGHT) });
    fireEvent.click(await screen.findByRole("button", { name: "View purchase" }));
    expect(await screen.findByTestId("ethereum-pay")).toHaveTextContent(`kept ${purchase}`);
  });

  it("shows the rent once the purchase that put Sale beside it is dismissed, though Sale was picked", async () => {
    capability.on = true;
    const purchase = purchaseKey({ kind: "legacy", order: { contractAddress: BOOK.land, tokenId: BOUGHT, price: "1", chainId: 1 }, item: { name: "", kind: "" } }, 1);
    localStorage.setItem(`dcl:shop:eth-sends:v1:${BOOK.buyer.toLowerCase()}`, JSON.stringify([{ purchase, step: "buy", attempt: "a", hash: `0x${"1".repeat(64)}`, nonce: 1, maxFee: "1", sentAt: vi.getRealSystemTime() }]));
    onTestFinished(() => localStorage.clear());
    const { nft } = parcel(BOUGHT);
    page({ nft: { ...nft, activeOrderId: null }, order: null, rental: rentalOf(BOUGHT) });
    fireEvent.click(await screen.findByRole("tab", { name: "Sale" }));
    fireEvent.click(screen.getByRole("button", { name: "View purchase" }));
    await screen.findByTestId("ethereum-pay");
    dismissRecords(pageRecords, BOOK.buyer, purchase);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(await screen.findByTestId("land-rent-price")).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Sale" })).toBeNull();
  });
});
