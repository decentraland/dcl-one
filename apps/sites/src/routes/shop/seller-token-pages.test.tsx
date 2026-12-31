// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { AttemptBusyError, AttemptEndedError } from "@shop/checkout/chain/attempts";
import { cancellationTarget, useRemovalBlock } from "@/features/shop/seller/components/listingCancellation";
import { withCancellation } from "@/features/shop/market/store/cancellationAttempts";
import { signedMarket, emptyBooks, earlierPolygon, emptyOrder } from "./listing-test-setup";
import { payTheFee } from "@/features/shop/market/components/payFee.testing";
import { onlineManager, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { freshReview } from "@dcl/one-ui/apps/shop/checkout/fresh-review";
import { reviewAttempt } from "@shop/model/review";
import { decodeFunctionData, parseAbi, toFunctionSelector, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { resetApprovalQueueForTests } from "@web-core/approvalQueue";

import { myLandKey } from "@shop/land/my-land";
import { CHAIN } from "@shop/model/chain";
import { BOOK } from "@shop/payment/fixtures";
import { FIXTURE_NOW, MANA, nftRow, RECEIVED_BIDS } from "@/features/shop/market/fixtures";
import { AcceptOfferDialog } from "@/features/shop/market/components/AcceptOfferDialog";
import { toMyAsset } from "@shop/market/lib/api";
import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { COLLECTION_V2_ABI, ERC20_ABI, ERC721_ABI, deployedOffChainMarketplaces, latestOffChainMarketplace, LEGACY_MARKETPLACE, LEGACY_MARKETPLACE_ABI, MARKETPLACE_ABI, manaToken } from "@shop/market/lib/contracts";
import { TRADE_ASSET, createManaListing, ensureApproval, onChainTrade, resetPendingPermissionsForTests, type Trade } from "@/features/shop/market/lib/trades";
import type { OnChainTrade } from "@shop/market/lib/sendIntent";
import { tradeSignatureKeys } from "@shop/market/lib/signatureKeys";
import { registerBoundSigner } from "@shop/market/lib/intentProvider";
import { formatDate } from "@/features/shop/market/components/kit";
import type { ReceiptLog } from "@/features/shop/market/lib/tx";
import { dateInputMs, dateInputValue } from "@/features/shop/market/pages/tokenActionUi";
import { createDollarListing, fakeChain, fakeWallet, manaStub, orderCancelledLog, STALL, type FakeRoute } from "@/features/shop/market/testing";
import { mountShop, permissionNote } from "./market-test-harness";
import { liveTradeId, markListingCancelled } from "@/features/shop/market/lib/dead-listings";
import { setShopCapabilities } from "@dcl/one-ui/apps/shop/capabilities";

const MARKET = latestOffChainMarketplace(CHAIN.POLYGON).address;
const ERC721_APPROVAL = toFunctionSelector("setApprovalForAll(address,bool)");
const CANCEL_ORDER = toFunctionSelector("cancelOrder(address,uint256)");
const COLLECTION_META_TX = toFunctionSelector("executeMetaTransaction(address,bytes,bytes32,bytes32,uint8)");
let restoreChain: (() => void) | null = null;
const originalFetch = globalThis.fetch;
let relayOk = true;
/** What the relay answers while `relayOk` is off: it sent nothing, unless a test says otherwise. */
let refusal: () => Response | Promise<Response>;
let relayed: Hex[] = [];
/** What the network logs for a transaction: the on-chain order that a removal took down, in the tests that have one. */
let takenDown: ReceiptLog[] = [];
type ChainOrder = { id: string; owner: string; marketplaceAddress: string; contractAddress: string; tokenId: string; price: string; expiresAt: number };
/** The order that the chain's books hold, until the relay takes it down. */
let inBook: ChainOrder | null = null;
/** The book of `order` holds it, and the relay takes it down with a receipt that names it. */
const takes = (order: ChainOrder) => {
  inBook = order;
  takenDown = [orderCancelledLog(order.marketplaceAddress, order.id, order.owner, order)];
};
const books = Object.fromEntries(Object.entries(emptyBooks).map(([address, book]) => [address, { ...book, answer: () => {
  const gone = relayOk && relayed.some((call) => call.includes(CANCEL_ORDER.slice(2)));
  if (!inBook || gone || inBook.marketplaceAddress.toLowerCase() !== address.toLowerCase()) return emptyOrder;
  return [inBook.id, inBook.owner, inBook.contractAddress, BigInt(inBook.price), BigInt(inBook.expiresAt)];
} }]));
/** The relay's answer is lost: it may have sent it. */
const lostRelay = () => {
  relayOk = false;
  refusal = () => Promise.reject(new TypeError("no response"));
};
/** What each call the relay was handed does, and to which token. */
const relayedOrderCalls = () => relayed.map((call) => decodeFunctionData({ abi: [...LEGACY_MARKETPLACE_ABI, ...COLLECTION_V2_ABI, ...ERC721_ABI, ...MARKETPLACE_ABI], data: decodeFunctionData({ abi: COLLECTION_V2_ABI, data: call }).args![1] as Hex }));
/** Whether the Marketplace may already move the collection's items. */
let approved = true;
/** How many more reads of a permission that was given still miss it: the node that answers is behind. */
let behind = 0;

// A permission kept in page memory by one test is not the next one's.
beforeEach(() => {
  resetPendingPermissionsForTests();
  resetApprovalQueueForTests();
});
beforeEach(() => {
  relayOk = true;
  approved = true;
  behind = 0;
  refusal = () => new Response(JSON.stringify({ ok: false, message: "relay down", error: "relay_disabled", not_sent: true }), { status: 503 });
  relayed = [];
  takenDown = [];
  inBook = null;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/transactions")) {
      relayed.push((JSON.parse(String(init?.body)) as { transactionData: { params: [string, Hex] } }).transactionData.params[1]);
      // The collection holds the permission once the relay sent it.
      if (relayOk && relayed.at(-1)!.includes(ERC721_APPROVAL.slice(2))) approved = true;
      return relayOk ? new Response(JSON.stringify({ ok: true, txHash: `0x${"e".repeat(64)}` })) : refusal();
    }
    throw new Error(`unexpected fetch ${String(url)}`);
  }) as typeof fetch;
  setChain();
});

/** The chain of this file, with `market` answering for the Marketplace and `over` for what the network does. */
function setChain(over: Partial<Parameters<typeof fakeChain>[0]> = {}, market: () => unknown = () => 0n) {
  restoreChain?.();
  restoreChain = fakeChain({
    contracts: {
      ...books,
      [MARKET]: { abi: signedMarket, answer: (fn) => fn === "cancelledSignatures" ? false : market() },
      [BOOK.collection]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "isApprovedForAll" ? approved && behind-- <= 0 : 0n) },
      [manaToken(CHAIN.POLYGON).address]: manaStub(),
    },
    logs: () => takenDown,
    ...over,
  });
}

/** An offer for `row`'s token, opened by its owner on the page `on` is. */
function openOffer(row: Parameters<typeof toMyAsset>[0], on: Pick<ReturnType<typeof mountShop>, "client" | "host">) {
  const { owner, tokenId } = row.nft;
  render(
    <QueryClientProvider client={on.client}>
      <MemoryRouter>
        <ShopWalletProvider host={on.host}>
          <AcceptOfferDialog token={{ ...toMyAsset(row), owner }} bid={{ ...RECEIVED_BIDS[0]!, tokenId, seller: owner }} onClose={vi.fn()} />
        </ShopWalletProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function pendingRemoval() {
  const hash = `0x${"e".repeat(64)}`;
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  onTestFinished(() => void clock.mockRestore());
  setChain({ pending: { has: () => { clock.mockReturnValue(now + 200_000); return true; } } as unknown as Set<string> });
  return hash;
}

afterEach(() => {
  restoreChain?.();
  globalThis.fetch = originalFetch;
  act(() => setShopCapabilities(null));
});

const nfts = (row: ReturnType<typeof nftRow>): FakeRoute => ({ method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [row], total: 1 } }) });

const book = (row?: ReturnType<typeof nftRow>): FakeRoute => ({
  method: "GET",
  path: /^\/v1\/orders$/,
  reply: () => ({ body: { data: row?.order ? [{ ...row.order, marketplaceAddress: MARKET }] : [], total: row?.order ? 1 : 0 } }),
});

/** From here on the wallet answers as another account, though the page still shows the one signed in. */
const answersAsAnother = (wallet: ReturnType<typeof fakeWallet>) => answersAs(wallet, [BOOK.reseller]);
/** From here on it names no account, as a locked one does. */
const locks = (wallet: ReturnType<typeof fakeWallet>) => answersAs(wallet, []);
const answersAs = (wallet: ReturnType<typeof fakeWallet>, accounts: string[]) => {
  const answer = wallet.request.bind(wallet);
  wallet.request = (request) => (request.method === "eth_accounts" || request.method === "eth_requestAccounts" ? Promise.resolve(accounts) : answer(request));
};
const UNLOCK = "Your wallet did not allow this request. Unlock it, reconnect this site and try again.";
const ANOTHER_ACCOUNT = "Your wallet is on another account than the one you're signed in with. Switch it back, or sign in with it.";

describe("List a token for sale: a resale, MANA only", () => {
  const page = (tokenId: string) => `/shop/token/${BOOK.collection}/${tokenId}/sell`;
  // The token's page is under the dialog, with alerts and retries of its own.
  const dialog = () => within(screen.getByTestId("shop-sell"));
  const price = async (typed: string) => fireEvent.change(await screen.findByRole("textbox", { name: "Price" }), { target: { value: typed } });
  /** Sets the price and confirms it on the next step. */
  const sell = async (typed: string) => {
    await price(typed);
    fireEvent.click(dialog().getByRole("button", { name: "Continue" }));
    fireEvent.click(within(await screen.findByTestId("shop-sell-confirm")).getByRole("button", { name: /^(Sell for .* MANA|Put up for sale)$/ }));
  };
  /** Presses Authorize: the first of the two steps a sale has while the Marketplace has no permission. */
  const authorize = async () => void fireEvent.click(await dialog().findByRole("button", { name: "Authorize" }));
  /** Presses Sign listing in the second step. */
  const signIt = async () => void fireEvent.click(await dialog().findByRole("button", { name: "Sign listing" }));
  const STAYS = "The Marketplace can still move your items in this collection. You can turn that off in the Shop settings.";
  /** The step on screen, as its stepper says it. */
  const step = () => dialog().getByText(/^Step \d of 2/).textContent;
  const boots = (wallet: ReturnType<typeof fakeWallet>) => nfts(nftRow({ tokenId: "105313", itemId: "8", name: "Cyber Boots", owner: wallet.address }));
  const publish = (posted: unknown[] = []): FakeRoute => ({ method: "POST", path: /^\/v1\/trades$/, reply: ({ body }) => (posted.push(body), { status: 201, body: { ok: true, data: { ...(body as object), id: "list-1", contract: MARKET } } }) });
  const signatures = (wallet: ReturnType<typeof fakeWallet>) => wallet.signed.map((data) => (data as { primaryType: string }).primaryType);
  /** What each call handed to the relay asks for: the collection's approval, or the Marketplace's cancellation. */
  const relayedCalls = () =>
    relayed.map((call) => {
      // The collection and the Marketplace each take the relay's call in a shape of their own.
      const abi = call.startsWith(COLLECTION_META_TX) ? COLLECTION_V2_ABI : MARKETPLACE_ABI;
      const inner = decodeFunctionData({ abi, data: call }).args![1] as Hex;
      return inner.startsWith(ERC721_APPROVAL) ? "setApprovalForAll" : decodeFunctionData({ abi: call.startsWith(COLLECTION_META_TX) ? LEGACY_MARKETPLACE_ABI : MARKETPLACE_ABI, data: inner }).functionName;
    });

  it("signs a MANA public_nft_order for the owner, over the token's page, and never sets or shows a credit price", async () => {
    const wallet = fakeWallet();
    const posted: unknown[] = [];
    const m = mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), boots(wallet), publish(posted)] });
    const paid = await screen.findByRole("note");
    expect(paid).toHaveTextContent("Buyers pay a resale in MANA, and it goes to your wallet.");
    expect(paid.querySelector("[data-network]")).toHaveAttribute("data-network", "polygon");
    expect(screen.getByRole("dialog", { name: /^Sell item/ })).toBeInTheDocument();
    expect(screen.getByTestId("shop-sell")).not.toHaveTextContent(/credits/i);
    // A price with a comma stays as it was typed and can't be listed: it never becomes 725, or 1.0005.
    for (const typed of ["7,25", "1.000,50"]) {
      await price(typed);
      expect(dialog().getByRole("textbox", { name: "Price" })).toHaveValue(typed);
      expect(dialog().getByText(/with a point for decimals, such as 2\.5/)).toBeInTheDocument();
      expect(dialog().getByRole("button", { name: "Continue" })).toBeDisabled();
    }
    await price("7.25");
    fireEvent.click(dialog().getByRole("button", { name: "Continue" }));
    const confirm = await screen.findByTestId("shop-sell-confirm");
    expect(within(confirm).getByTestId("shop-sell-price")).toHaveTextContent("7.25 MANA");
    expect(confirm).toHaveTextContent("Anyone can buy it at this price, so check it before you go on.");
    // Back keeps what was typed, and nothing was signed yet.
    fireEvent.click(within(confirm).getByRole("button", { name: "Back" }));
    expect(dialog().getByRole("textbox", { name: "Price" })).toHaveValue("7.25");
    expect(wallet.signed).toHaveLength(0);
    await sell("7.25");
    const done = await screen.findByTestId("shop-sell-done");
    expect(done).toHaveTextContent("Cyber Boots is now on sale for 7.25 MANA. You can manage it from My items.");
    expect(posted[0]).toMatchObject({ type: "public_nft_order", sent: [{ assetType: 3, tokenId: "105313" }], received: [{ assetType: 1, amount: MANA("7.25"), beneficiary: wallet.address }] });
    fireEvent.click(within(done).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(m.router.state.location.pathname).toBe(`/shop/token/${BOOK.collection}/105313`));
  });

  it("asks nothing for the permission when the wallet moved to another account after the seller confirmed", async () => {
    approved = false;
    const wallet = fakeWallet();
    const other = fakeWallet({ key: `0x${"7".repeat(64)}` });
    const request = wallet.request.bind(wallet);
    let switched = false;
    wallet.request = async (args) => (switched && args.method === "eth_accounts" ? [other.address] : request(args));
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), boots(wallet), publish()] });
    await price("7.25");
    fireEvent.click(dialog().getByRole("button", { name: "Continue" }));
    const confirm = await screen.findByTestId("shop-sell-confirm");
    switched = true;
    fireEvent.click(within(confirm).getByRole("button", { name: /^(Sell for .* MANA|Put up for sale)$/ }));
    expect(await dialog().findByText(/Nothing was listed\./)).toBeInTheDocument();
    expect([wallet.signed.length, relayed.length]).toEqual([0, 0]);
  });

  it.each<[string, "date" | "owner" | "order" | "granted" | "granted-date" | "granted-owner"]>([
    ["its date passes", "date"],
    ["the token changes owner", "owner"],
    ["the date passes and the permission is already granted", "granted-date"],
    ["ownership changes and the permission is already granted", "granted-owner"],
    ["an order appears outside the catalogue", "order"],
    ["an order appears and the permission is already granted", "granted"],
  ])("asks for no permission when %s while it waits behind another one", async (_, change) => {
    approved = false;
    const wallet = fakeWallet();
    let owner = wallet.address;
    let reads = 0;
    const token: FakeRoute = { method: "GET", path: /^\/v1\/nfts$/, reply: () => ((reads += 1), { body: { data: [nftRow({ tokenId: "105313", itemId: "8", name: "Cyber Boots", owner })], total: 1 } }) };
    let listed = false;
    const listedRow = nftRow({ tokenId: "105313", name: "Cyber Boots", owner, onSale: { price: MANA(1), tradeId: "other" } });
    const orders: FakeRoute = { ...book(), reply: (req) => book(listed ? listedRow : undefined).reply(req) };
    const posted: unknown[] = [];
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [token, orders, publish(posted)] });
    await price("7.25");
    // Another permission of this collection is being asked for: its prompt stays open until the owner declines it.
    const request = wallet.request.bind(wallet);
    let decline!: () => void;
    const prompt = new Promise<never>((_, reject) => (decline = () => reject(Object.assign(new Error("User rejected the request."), { code: 4001 }))));
    let held = false;
    wallet.request = async (args) => (args.method === "eth_signTypedData_v4" && !held ? ((held = true), prompt) : request(args));
    const first = ensureApproval({ review: freshReview(), provider: wallet, contractAddress: BOOK.collection, chainId: CHAIN.POLYGON }).catch((e: unknown) => e);
    await waitFor(() => expect(held).toBe(true));
    fireEvent.click(dialog().getByRole("button", { name: "Continue" }));
    const before = reads;
    fireEvent.click(within(await screen.findByTestId("shop-sell-confirm")).getByRole("button", { name: /^(Sell for .* MANA|Put up for sale)$/ }));
    // The listing read its token, and waits behind the open prompt.
    await waitFor(() => expect(reads).toBeGreaterThan(before));
    approved = change.startsWith("granted");
    if (change === "date" || change === "granted-date") {
      const real = Date.now.bind(Date);
      vi.spyOn(Date, "now").mockImplementation(() => real() + 400 * 86_400_000);
      onTestFinished(() => void vi.restoreAllMocks());
    } else if (change === "owner" || change === "granted-owner") {
      owner = fakeWallet({ key: `0x${"7".repeat(64)}` }).address;
    } else {
      listed = true;
    }
    decline();
    await first;
    if (change === "date" || change === "granted-date") expect(await dialog().findByRole("textbox", { name: "Price" })).toBeInTheDocument();
    else if (change === "order" || change === "granted") expect(await screen.findByRole("dialog", { name: /^This listing changed/ })).toBeInTheDocument();
    else expect((await dialog().findByRole("alert")).textContent).toBe("Nothing was listed. Cyber Boots isn't in this account anymore.");
    expect([wallet.signed.length, wallet.sent.length, relayed.length, posted.length]).toEqual([0, 0, 0, 0]);
  });

  it("shows a long price whole before it is signed, and signs exactly it", async () => {
    const wallet = fakeWallet();
    const posted: unknown[] = [];
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), boots(wallet), publish(posted)] });
    await price("1234567.890000000000000001");
    fireEvent.click(dialog().getByRole("button", { name: "Continue" }));
    const confirm = await screen.findByTestId("shop-sell-confirm");
    expect(within(confirm).getByTestId("shop-sell-price")).toHaveTextContent("1,234,567.890000000000000001 MANA");
    fireEvent.click(within(confirm).getByRole("button", { name: "Put up for sale" }));
    await screen.findByTestId("shop-sell-done");
    expect(posted[0]).toMatchObject({ received: [{ amount: "1234567890000000000000001" }] });
  });

  it("a date that isn't after today can't be listed", async () => {
    const wallet = fakeWallet();
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), boots(wallet)] });
    await price("5");
    fireEvent.change(dialog().getByLabelText("Expiration date"), { target: { value: "2020-01-01" } });
    expect(dialog().getByText("Choose a date after today.")).toBeInTheDocument();
    expect(dialog().getByRole("button", { name: "Continue" })).toBeDisabled();
  });

  it("a date more than two years away can't be listed", async () => {
    const wallet = fakeWallet();
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), boots(wallet)] });
    await price("5");
    const date = dialog().getByLabelText<HTMLInputElement>("Expiration date");
    const last = date.max;
    fireEvent.change(date, { target: { value: dateInputValue(new Date(`${last}T12:00:00`).getTime() + 86_400_000) } });
    expect(dialog().getByText(`Choose a date up to ${formatDate(dateInputMs(last))}.`)).toBeInTheDocument();
    expect(dialog().getByRole("button", { name: "Continue" })).toBeDisabled();
    fireEvent.change(date, { target: { value: last } });
    expect(dialog().queryByText(/^Choose a date/)).toBeNull();
    expect(dialog().getByRole("button", { name: "Continue" })).toBeEnabled();
  });

  it("stays on sale through the whole day chosen, the one its review names, and can't end today", async () => {
    const wallet = fakeWallet();
    const posted: unknown[] = [];
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), boots(wallet), publish(posted)] });
    await price("2");
    const pick = (days: number) => {
      const day = new Date();
      day.setDate(day.getDate() + days);
      day.setHours(23, 59, 59, 0);
      fireEvent.change(dialog().getByLabelText("Expiration date"), { target: { value: dateInputValue(day.getTime()) } });
      return day;
    };
    pick(0);
    expect(dialog().getByText("Choose a date after today.")).toBeInTheDocument();
    expect(dialog().getByRole("button", { name: "Continue" })).toBeDisabled();
    const last = pick(1);
    fireEvent.click(dialog().getByRole("button", { name: "Continue" }));
    const confirm = within(await screen.findByTestId("shop-sell-confirm"));
    expect(confirm.getByTestId("shop-sell-until")).toHaveTextContent(last.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" }));
    expect(confirm.queryByTestId("shop-sell-contract")).toBeNull();
    fireEvent.click(confirm.getByRole("button", { name: "Sell for 2 MANA" }));
    expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
    expect(posted[0]).toMatchObject({ checks: { expiration: last.getTime() } });
  });

  const jacket = (wallet: ReturnType<typeof fakeWallet>, tradeId: string | null = "old-1") => {
    const row = nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address, onSale: { price: MANA(1), tradeId: tradeId ?? "x" } });
    if (tradeId === null) row.order!.tradeId = null;
    return row;
  };
  const trades = async (wallet: ReturnType<typeof fakeWallet>, over: object = {}): Promise<FakeRoute> => {
    const old = await createManaListing({ review: reviewAttempt(), provider: wallet, nft: { contractAddress: BOOK.collection, tokenId: "105312", chainId: CHAIN.POLYGON }, priceWei: BigInt(MANA(1)), expiresAtMs: Date.now() + 1000 });
    wallet.signed.length = 0;
    return { method: "GET", path: /^\/v1\/trades\/old-\d$/, reply: ({ url }) => ({ body: { ok: true, data: { ...old, id: url.pathname.split("/").at(-1), contract: MARKET, ...over } } }) };
  };
  /** The signed listing as the page shows it, and then, once that was read, what `later` answers. */
  const thenAnswers = async (wallet: ReturnType<typeof fakeWallet>, later: FakeRoute): Promise<FakeRoute> => {
    const first = await trades(wallet);
    let reads = 0;
    return { method: "GET", path: /^\/v1\/trades\/old-\d$/, reply: (request) => (reads++ === 0 ? first : later).reply(request) };
  };
  const repriced = async (wallet: ReturnType<typeof fakeWallet>, more: FakeRoute[]) => [nfts(jacket(wallet)), book(jacket(wallet)), await trades(wallet), ...more];

  it("blocks repricing a signed listing when the other listings cannot be verified", async () => {
    const wallet = fakeWallet();
    mountShop({ path: page("105312"), who: "web3", wallet, routes: [
      nfts(jacket(wallet)), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ status: 503, body: { ok: false } }) },
    ] });
    expect(await screen.findByTestId("shop-sell-blocked")).toHaveTextContent("We couldn't verify your active listings.");
    expect([wallet.sent.length, wallet.signed.length, relayed.length]).toEqual([0, 0, 0]);
  });

  it("shows that the listing came down when the date passes during cancellation", async () => {
    const wallet = fakeWallet();
    const posted: unknown[] = [];
    const routes = await repriced(wallet, [publish(posted)]);
    const later = Date.now() + 365 * 24 * 60 * 60 * 1000;
    onTestFinished(() => void vi.restoreAllMocks());
    const before = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/transactions")) vi.spyOn(Date, "now").mockReturnValue(later);
      return before(url, init);
    }) as typeof fetch;
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await sell("3");
    expect(await dialog().findByText("Choose a date after today.")).toBeInTheDocument();
    expect(screen.getByTestId("shop-sell")).toHaveTextContent("The earlier listing was removed.");
    expect(relayedCalls()).toEqual(["cancelSignature"]);
    expect(posted).toHaveLength(0);
  });

  it.each(["other book", "same slot", "different order", "before permission", "unavailable", "malformed"])("checks for another order before a price change (%s)", async (which) => {
    const wallet = fakeWallet();
    const posted: unknown[] = [];
    const row = jacket(wallet, null);
    const id = `0x${"ab".repeat(32)}`;
    const market = LEGACY_MARKETPLACE[CHAIN.POLYGON]!.address;
    row.order!.id = id;
    row.nft.activeOrderId = id;
    const current = { ...row.order!, marketplaceAddress: market };
    takes({ ...current, owner: wallet.address, contractAddress: BOOK.collection, tokenId: "105312" });
    const slot = [id, wallet.address, BOOK.collection, BigInt(MANA(1)), BigInt(current.expiresAt)];
    setChain({ contracts: {
      [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
      [BOOK.collection]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => fn === "isApprovedForAll" ? which !== "before permission" : 0n },
      [market]: { abi: LEGACY_MARKETPLACE_ABI, answer: () => which === "different order" ? [`0x${"ef".repeat(32)}`, ...slot.slice(1)] : slot },
      [earlierPolygon]: { abi: LEGACY_MARKETPLACE_ABI, answer: () => {
        if (which === "unavailable") throw new Error("offline");
        if (which === "malformed") return [...emptyOrder.slice(0, 4), 1n];
        return which === "other book" || which === "before permission" ? slot : emptyOrder;
      } },
    } });
    mountShop({ path: page("105312"), who: "web3", wallet, routes: [
      nfts(row), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [current], total: 1 } }) }, publish(posted),
    ] });
    await sell("3");
    if (which === "same slot") {
      expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
      expect([wallet.sent.length, relayedOrderCalls().map((call) => call.functionName)]).toEqual([0, ["cancelOrder"]]);
    } else if (which === "unavailable" || which === "malformed") {
      expect(await dialog().findByRole("alert")).toHaveTextContent("couldn't check for other listings");
      expect([wallet.sent.length, wallet.signed.length, relayed.length, posted.length]).toEqual([0, 0, 0, 0]);
    } else {
      expect(await dialog().findByRole("button", { name: "Manage listings" })).toBeEnabled();
      expect([wallet.sent.length, wallet.signed.length, relayed.length, posted.length]).toEqual([0, 0, 0, 0]);
    }
  });

  it.each(["open", "unavailable", "malformed", "stalled alongside a conflict"])("keeps the signed listing when the older Polygon book is %s", async (state) => {
    const wallet = fakeWallet();
    const posted: unknown[] = [];
    const routes = await repriced(wallet, [publish(posted)]);
    wallet.signed.length = 0;
    setChain({ contracts: {
      ...emptyBooks,
      [BOOK.collection]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => fn === "isApprovedForAll" ? false : 0n },
      [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
      ...(state.startsWith("stalled") ? { [LEGACY_MARKETPLACE[CHAIN.POLYGON]!.address]: { abi: LEGACY_MARKETPLACE_ABI, answer: () => STALL } } : {}),
      [earlierPolygon]: { abi: LEGACY_MARKETPLACE_ABI, answer: () => {
        if (state === "unavailable") throw new Error("offline");
        if (state === "malformed") return [...emptyOrder.slice(0, 4), 1n];
        return [`0x${"ab".repeat(32)}`, wallet.address, BOOK.collection, 7n, 1_600_000_000_000n];
      } },
    } });
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await sell("3");
    const conflict = state === "open" || state.startsWith("stalled");
    expect(await (conflict ? screen.findByTestId("shop-sell-blocked") : dialog().findByRole("alert"))).toHaveTextContent(conflict ? "another active listing" : "couldn't check for other listings");
    if (conflict) expect(dialog().getByRole("button", { name: "Manage listings" })).toBeEnabled();
    expect([relayed.length, wallet.sent.length, wallet.signed.length, posted.length]).toEqual([0, 0, 0, 0]);
  });

  it.each(["expired", "different seller"])("ignores an older order during repricing (%s)", async (state) => {
    const wallet = fakeWallet();
    const routes = await repriced(wallet, [publish()]);
    setChain({ contracts: {
      ...emptyBooks,
      [BOOK.collection]: { abi: ERC721_ABI, answer: () => true },
      [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
      [earlierPolygon]: { abi: LEGACY_MARKETPLACE_ABI, answer: () =>
        [`0x${"ab".repeat(32)}`, state === "expired" ? wallet.address : BOOK.buyer, BOOK.collection, 7n, state === "expired" ? 1n : 4_000_000_000n] },
    } });
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await sell("3");
    expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
    expect(relayedCalls()).toEqual(["cancelSignature"]);
  });

  it("rechecks the seller after reading both on-chain books", async () => {
    const wallet = fakeWallet();
    const routes = await repriced(wallet, [publish()]);
    let moved = false;
    routes[0] = { method: "GET", path: /^\/v1\/nfts$/, reply: () => {
      const row = jacket(wallet);
      if (moved) row.nft.owner = BOOK.reseller;
      return { body: { data: [row], total: 1 } };
    } };
    setChain({ contracts: {
      ...emptyBooks,
      [BOOK.collection]: { abi: ERC721_ABI, answer: () => true },
      [earlierPolygon]: { abi: LEGACY_MARKETPLACE_ABI, answer: () => { moved = true; return emptyOrder; } },
    } });
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await sell("3");
    expect((await dialog().findByRole("alert")).textContent).toBe("Nothing was listed. Neon Jacket isn't in this account anymore.");
    expect(moved).toBe(true);
    expect([relayed.length, wallet.sent.length, wallet.signed.length]).toEqual([0, 0, 0]);
  });

  it("refuses a collection item in place of the token being repriced", async () => {
    const wallet = fakeWallet();
    const trade = await thenAnswers(wallet, await trades(wallet, { sent: [{ assetType: TRADE_ASSET.COLLECTION_ITEM, contractAddress: BOOK.collection, itemId: "7", tokenId: "105312" }] }));
    mountShop({ path: page("105312"), who: "web3", wallet, routes: [nfts(jacket(wallet)), book(jacket(wallet)), trade] });
    await sell("3");
    expect(await screen.findByTestId("shop-sell-changed")).toBeInTheDocument();
    expect([relayed.length, wallet.sent.length, wallet.signed.length]).toEqual([0, 0, 0]);
  });

  it("repricing starts from the current price and takes the old signed listing down first", async () => {
    const wallet = fakeWallet();
    mountShop({ path: page("105312"), who: "web3", wallet, routes: await repriced(wallet, [publish()]) });
    expect(await screen.findByRole("dialog", { name: /^Edit price/ })).toBeInTheDocument();
    await waitFor(() => expect(dialog().getByRole("textbox", { name: "Price" })).toHaveValue("1"));
    await price("3");
    fireEvent.click(dialog().getByRole("button", { name: "Continue" }));
    const confirm = await screen.findByTestId("shop-sell-confirm");
    expect(within(confirm).getByTestId("shop-sell-warning")).toHaveTextContent("Your wallet may first ask to let the Marketplace sell items of this whole collection. Then it takes the current listing down and signs the new one.");
    fireEvent.click(within(confirm).getByRole("button", { name: "Sell for 3 MANA" }));
    expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
    expect(decodeFunctionData({ abi: MARKETPLACE_ABI, data: decodeFunctionData({ abi: MARKETPLACE_ABI, data: relayed[0]! }).args![1] as Hex }).functionName).toBe("cancelSignature");
  });

  describe("and the seller's list still has the listing an earlier price change took down", () => {
    const chainId = CHAIN.ETHEREUM;
    const market = latestOffChainMarketplace(chainId).address;
    const hash = `0x${"e".repeat(64)}`;
    /** On Ethereum: on sale at 1 MANA, then at 3 once a price change is listed. The list goes on naming every listing it had. */
    const lagging = async ({ firstIs = () => true }: { firstIs?: (sent: number) => boolean } = {}) => {
      const wallet = fakeWallet({ chainId });
      const posted: object[] = [];
      const there = { chainId, network: "ETHEREUM" as const };
      const listed = (id: string, price: number) => {
        const row = jacket(wallet, id);
        return { ...row, nft: { ...row.nft, ...there }, order: { ...row.order!, ...there, id, price: MANA(price), marketplaceAddress: market } };
      };
      let keys: Hex[] = [];
      setChain({ contracts: {
        ...emptyBooks,
        // `firstIs`: whether the network has the first listing cancelled, by how many transactions the wallet sent.
        [market]: { abi: signedMarket, answer: (fn, args) => (fn === "cancelledSignatures" ? keys.includes(args[0] as Hex) && firstIs(wallet.sent.length) : 0n) },
        [BOOK.collection]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "isApprovedForAll" ? true : 0n) },
        [manaToken(chainId).address]: { abi: ERC20_ABI, answer: () => 0n },
      } });
      const first = await createManaListing({ review: reviewAttempt(), provider: wallet, nft: { contractAddress: BOOK.collection, tokenId: "105312", chainId }, priceWei: BigInt(MANA(1)), expiresAtMs: Date.now() + 86_400_000 });
      wallet.signed.length = 0;
      keys = tradeSignatureKeys(onChainTrade(first as unknown as Trade, wallet.address) as unknown as OnChainTrade, market, chainId);
      const rows = [listed("old-1", 1)];
      const routes: FakeRoute[] = [
        { method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [rows.at(-1)], total: 1 } }) },
        { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: rows.map((row) => row.order), total: rows.length } }) },
        { method: "GET", path: /^\/v1\/trades\/old-\d$/, reply: ({ url }) => {
          const id = url.pathname.split("/").at(-1)!;
          return { body: { ok: true, data: { ...(posted[Number(id.slice(4)) - 2] ?? first), id, contract: market } } };
        } },
        { method: "POST", path: /^\/v1\/trades$/, reply: ({ body }) => {
          posted.push(body as object);
          const id = `old-${posted.length + 1}`;
          rows.push(listed(id, posted.length === 1 ? 3 : 5));
          return { status: 201, body: { ok: true, data: { ...(body as object), id, contract: market } } };
        } },
      ];
      const { key, lock } = cancellationTarget({ owner: wallet.address, chainId, contractAddress: BOOK.collection, tokenId: "105312" }, { kind: "trade", id: "old-1" });
      return { wallet, posted, routes, rows, listed, key, lock };
    };
    /** The first price change, listed at 3 MANA, and then the page opened anew. */
    const changedOnce = async (firstIs?: (sent: number) => boolean) => {
      const on = await lagging({ firstIs });
      mountShop({ path: page("105312"), who: "web3", wallet: on.wallet, routes: on.routes });
      await sell("3");
      expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
      expect([on.wallet.sent.length, on.posted.length]).toEqual([1, 1]);
      on.wallet.signed.length = 0;
      cleanup();
      mountShop({ path: page("105312"), who: "web3", wallet: on.wallet, routes: on.routes });
      await waitFor(() => expect(dialog().getByRole("textbox", { name: "Price" })).toHaveValue("3"));
      return on;
    };

    it("should change the price again after a reload", async () => {
      const { wallet, posted } = await changedOnce();
      await sell("5");
      expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
      expect([wallet.sent.length, wallet.signed.length, posted.length]).toEqual([2, 1, 2]);
    });

    it.each([
      ["has it on sale again", () => false],
      ["can't be read", () => { throw new Error("offline"); }],
    ])("should ask for nothing when the network %s", async (_what, firstIs) => {
      const { wallet, posted } = await changedOnce(firstIs);
      await sell("5");
      expect(await dialog().findByRole("alert")).toHaveTextContent("We couldn't check for other listings, so the price wasn't changed. Your current listing wasn't removed.");
      expect([wallet.sent.length, wallet.signed.length, posted.length]).toEqual([1, 0, 1]);
    });

    it("should sign no new price when the network has it on sale again by the time the current one is down", async () => {
      const { wallet, posted } = await changedOnce((sent) => sent < 2);
      await sell("5");
      expect(await dialog().findByRole("alert")).toHaveTextContent("We couldn't check for other listings. The earlier listing was removed.");
      expect([wallet.sent.length, wallet.signed.length, posted.length]).toEqual([2, 0, 1]);
    });

    it.each([
      ["its cancellation was sent and the network hasn't confirmed it", false],
      ["another one is on sale", true],
    ])("should ask to remove the extra listings while %s", async (_what, confirmed) => {
      const { wallet, posted, routes, rows, listed, key, lock } = await lagging();
      if (confirmed) rows.push(listed("old-7", 2));
      rows.push(listed("old-9", 3));
      await withCancellation(key, async ({ submitted }) => {
        submitted(hash);
        if (!confirmed) throw new Error("no receipt yet");
        return hash;
      }, lock).catch(() => {});
      mountShop({ path: page("105312"), who: "web3", wallet, routes });
      const blocked = await screen.findByTestId("shop-sell-blocked");
      await waitFor(() => expect(blocked).toHaveTextContent("Remove the extra listings before changing the price."));
      expect(within(blocked).getAllByText("Signed listing")).toHaveLength(2);
      expect(dialog().queryByRole("textbox", { name: "Price" })).toBeNull();
      expect([wallet.sent.length, wallet.signed.length, posted.length]).toEqual([0, 0, 0]);
    });

    it("should say that the listing was removed while the item still names it", async () => {
      const { wallet, posted, routes, key, lock } = await lagging();
      await withCancellation(key, async () => hash, lock);
      mountShop({ path: page("105312"), who: "web3", wallet, routes });
      expect(await screen.findByTestId("shop-sell-blocked")).toHaveTextContent("The old listing was removed.");
      expect([wallet.sent.length, wallet.signed.length, posted.length]).toEqual([0, 0, 0]);
    });
  });

  describe("and the listing on sale is priced in dollars", () => {
    const DOLLARS = 125n * 10n ** 17n;
    const row = (wallet: ReturnType<typeof fakeWallet>) => {
      const nft = jacket(wallet);
      nft.order!.price = DOLLARS.toString();
      return nft;
    };
    const signedAs = async (wallet: ReturnType<typeof fakeWallet>, kind: "dollars" | "mana") => {
      const id = row(wallet).order!.tradeId!;
      const nft = { contractAddress: BOOK.collection, tokenId: "105312", chainId: CHAIN.POLYGON } as const;
      const terms = { review: reviewAttempt(), provider: wallet, nft, expiresAtMs: Date.now() + 30 * 86_400_000 };
      const made = kind === "dollars" ? await createDollarListing({ ...terms, usdCents: 1250 }) : await createManaListing({ ...terms, priceWei: DOLLARS });
      wallet.signed.length = 0;
      return { ...made, id, contract: MARKET } as Trade;
    };
    /** Each read of the signed listing answers the next of `answers`, the last one again: null, a read that fails. */
    const open = (wallet: ReturnType<typeof fakeWallet>, answers: (Trade | null)[], posted: unknown[] = []) => {
      let read = 0;
      const answer: FakeRoute = { method: "GET", path: /^\/v1\/trades\/[^/]+$/, reply: () => {
        const trade = answers[Math.min(read++, answers.length - 1)];
        return trade ? { body: { ok: true, data: trade } } : { status: 503, body: { ok: false } };
      } };
      mountShop({ path: page("105312"), who: "web3", wallet, routes: [nfts(row(wallet)), book(row(wallet)), answer, publish(posted)] });
    };
    const nothingSent = (wallet: ReturnType<typeof fakeWallet>) => expect([wallet.sent.length, wallet.signed.length, relayed.length]).toEqual([0, 0, 0]);

    it("should show its price in dollars and sign nothing while only the date changed", async () => {
      const wallet = fakeWallet();
      open(wallet, [await signedAs(wallet, "dollars")]);
      expect(await screen.findByRole("textbox", { name: "Price" })).toHaveValue("");
      expect(dialog().getByText("$12.50")).toBeInTheDocument();
      expect(dialog().getByText("This price is set in dollars. The buyer pays that value in MANA.")).toBeInTheDocument();
      fireEvent.change(dialog().getByLabelText("Expiration date"), { target: { value: new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10) } });
      expect(dialog().getByRole("button", { name: "Continue" })).toBeDisabled();
      fireEvent.submit(dialog().getByRole("textbox", { name: "Price" }).closest("form")!);
      expect(screen.queryByTestId("shop-sell-confirm")).toBeNull();
      nothingSent(wallet);
    });

    it("should review the price in dollars beside the new one in MANA, and list at the MANA typed", async () => {
      const wallet = fakeWallet();
      const posted: unknown[] = [];
      open(wallet, [await signedAs(wallet, "dollars")], posted);
      await price("30");
      fireEvent.click(dialog().getByRole("button", { name: "Continue" }));
      const confirm = within(await screen.findByTestId("shop-sell-confirm"));
      expect(confirm.getByTestId("shop-sell-current")).toHaveTextContent("$12.50");
      expect(confirm.getAllByText("$12.50")).toHaveLength(1);
      expect(confirm.getByTestId("shop-sell-price")).toHaveTextContent("30");
      fireEvent.click(confirm.getByRole("button", { name: "Sell for 30 MANA" }));
      expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
      expect((posted[0] as Trade).received).toMatchObject([{ assetType: 1, amount: MANA(30) }]);
    });

    it("should not change the price while the signed listing can't be read, until another try reads it", async () => {
      const wallet = fakeWallet();
      open(wallet, [null, await signedAs(wallet, "dollars")]);
      const blocked = within(await screen.findByTestId("shop-sell-blocked"));
      expect(blocked.getByText("Price unavailable")).toBeInTheDocument();
      expect(screen.queryByRole("textbox", { name: "Price" })).toBeNull();
      nothingSent(wallet);
      fireEvent.click(blocked.getByRole("button", { name: "Try again" }));
      expect(await screen.findByRole("textbox", { name: "Price" })).toHaveValue("");
    });

    it("should not change the price when it was signed for another amount than its row", async () => {
      const wallet = fakeWallet();
      const trade = await signedAs(wallet, "dollars");
      open(wallet, [{ ...trade, received: [{ ...trade.received[0]!, amount: MANA(13) }] } as Trade]);
      expect(await screen.findByTestId("shop-sell-changed")).toBeInTheDocument();
      nothingSent(wallet);
    });

    it("should say that the listing changed when it is gone, with nothing to try again", async () => {
      const wallet = fakeWallet();
      const gone: FakeRoute = { method: "GET", path: /^\/v1\/trades\/[^/]+$/, reply: () => ({ status: 404, body: { ok: false, message: "Trade not found" } }) };
      mountShop({ path: page("105312"), who: "web3", wallet, routes: [nfts(row(wallet)), book(row(wallet)), gone] });
      const changed = await screen.findByTestId("shop-sell-changed");
      expect(within(changed).queryByRole("button", { name: "Try again" })).toBeNull();
      nothingSent(wallet);
    });

    it("should say that its price can't be read when it is that listing, at more than one price", async () => {
      const wallet = fakeWallet();
      const trade = await signedAs(wallet, "dollars");
      open(wallet, [{ ...trade, received: [...trade.received, ...trade.received] } as Trade]);
      const blocked = within(await screen.findByTestId("shop-sell-blocked"));
      expect(blocked.getByText("We couldn't read the price of this listing, so it can't be changed right now.")).toBeInTheDocument();
      expect(screen.getByRole("dialog", { name: /^Price unavailable/ })).toBeInTheDocument();
      expect(blocked.queryByRole("button", { name: "Try again" })).toBeNull();
      nothingSent(wallet);
    });

    it("should say it of each of several listings whose price can't be read", async () => {
      const wallet = fakeWallet();
      const trade = await signedAs(wallet, "dollars");
      const twice: FakeRoute = { method: "GET", path: /^\/v1\/trades\/[^/]+$/, reply: ({ url }) => ({ body: { ok: true, data: { ...trade, id: url.pathname.split("/").at(-1), received: [...trade.received, ...trade.received] } } }) };
      const order = row(wallet).order!;
      const orders: FakeRoute = { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [order, { ...order, id: "second", tradeId: "second" }], total: 2 } }) };
      mountShop({ path: page("105312"), who: "web3", wallet, routes: [nfts(row(wallet)), orders, twice] });
      const blocked = within(await screen.findByTestId("shop-sell-blocked"));
      await waitFor(() => expect(blocked.getAllByText("Price unavailable")).toHaveLength(2));
      nothingSent(wallet);
    });

    it("should wait for the signed listing while the browser is offline, with no price to change", async () => {
      const wallet = fakeWallet();
      const trade = await signedAs(wallet, "dollars");
      onTestFinished(() => onlineManager.setOnline(true));
      let reads = 0;
      const answer: FakeRoute = { method: "GET", path: /^\/v1\/trades\/[^/]+$/, reply: () => (reads++, { body: { ok: true, data: trade } }) };
      const list = book(row(wallet));
      // The connection drops as the seller's list arrives, with the dialog open: the read of the signed listing comes after.
      let dropped = false;
      const last: FakeRoute = { ...list, reply: async (...asked) => {
        if (!dropped) {
          await screen.findByText("Checking active listings…", undefined, { timeout: 4_000 });
          dropped = true;
          onlineManager.setOnline(false);
        }
        return list.reply(...asked);
      } };
      const { client } = mountShop({ path: page("105312"), who: "web3", wallet, routes: [nfts(row(wallet)), last, answer] });
      const waiting = () => client.getQueryCache().getAll().some((query) => query.queryKey.includes("listing-amount") && query.state.fetchStatus === "paused");
      await waitFor(() => expect(waiting()).toBe(true), { timeout: 4_000 });
      expect(screen.getByText("Checking active listings…")).toBeInTheDocument();
      expect(screen.queryByRole("textbox", { name: "Price" })).toBeNull();
      expect(reads).toBe(0);
      act(() => onlineManager.setOnline(true));
      expect(await dialog().findByText("$12.50")).toBeInTheDocument();
    });

    it("should say that the listing changed when the seller's list names another one", async () => {
      const wallet = fakeWallet();
      const other = row(wallet);
      other.order!.tradeId = "another-1";
      mountShop({ path: page("105312"), who: "web3", wallet, routes: [nfts(row(wallet)), book(other)] });
      expect(await screen.findByTestId("shop-sell-changed")).toBeInTheDocument();
      nothingSent(wallet);
    });

    it("should not show an amount before its currency is known", async () => {
      const wallet = fakeWallet();
      let answer!: (response: { body: unknown }) => void;
      const answered = new Promise<{ body: unknown }>((resolve) => { answer = resolve; });
      const slow: FakeRoute = { method: "GET", path: /^\/v1\/trades\/[^/]+$/, reply: () => answered };
      const trade = await signedAs(wallet, "dollars");
      mountShop({ path: page("105312"), who: "web3", wallet, routes: [nfts(row(wallet)), book(row(wallet)), slow] });
      expect(await screen.findByText("Checking active listings…")).toBeInTheDocument();
      expect(dialog().queryByText(/12\.5/)).toBeNull();
      answer({ body: { ok: true, data: trade } });
      expect(await dialog().findByText("$12.50")).toBeInTheDocument();
    });

    it("should take nothing down when the listing is signed in the other currency after the review", async () => {
      const wallet = fakeWallet();
      open(wallet, [await signedAs(wallet, "dollars"), await signedAs(wallet, "mana")]);
      await sell("30");
      expect(await screen.findByTestId("shop-sell-changed")).toBeInTheDocument();
      expect(relayedCalls()).not.toContain("cancelSignature");
    });
  });

  it("reports only the removal when it fails after the old listing went down, and doesn't take it down again", async () => {
    const wallet = fakeWallet();
    const m = mountShop({ path: page("105312"), who: "web3", wallet, routes: await repriced(wallet, [publish()]) });
    const list = ["my-assets", wallet.address, "wearables"];
    const shown = { id: "a", contractAddress: BOOK.collection, tokenId: "105312", isOnSale: true, listing: { tradeId: "t", orderId: "", price: { kind: "mana", wei: 5n } } };
    m.client.setQueryData(list, { items: [shown], total: 1 });
    const others = [myLandKey(wallet.address, "owned"), ["owned-token", BOOK.collection, "105312"], ["secondary-sale-state", "x"]];
    for (const queryKey of others) m.client.setQueryData(queryKey, queryKey[0] === "private" ? { results: [], total: 0 } : {});
    let asked = 0;
    const ask = wallet.request.bind(wallet);
    wallet.request = async (request: { method: string; params?: unknown }) => {
      // The cancellation is signed; the listing is declined once.
      if (request.method === "eth_signTypedData_v4" && ++asked === 2) throw Object.assign(new Error("User rejected the request."), { code: 4001 });
      return ask(request as never);
    };
    await sell("3");
    // My items stops showing the old price, which is no longer on sale.
    await waitFor(() => expect(m.client.getQueryData<{ items: { isOnSale: boolean }[] }>(list)?.items[0]?.isOnSale).toBe(false));
    // Another listing of it may be up, or the new one after all: each is read again.
    expect([list, ...others].map((queryKey) => m.client.getQueryState(queryKey)?.isInvalidated)).toEqual([true, true, true, true]);
    expect(await dialog().findByRole("alert")).toHaveTextContent("The request was cancelled. The earlier listing was removed. Check My items for any other listings of Neon Jacket.");
    fireEvent.click(dialog().getByRole("button", { name: "Try again" }));
    await sell("3");
    expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
    expect(relayed).toHaveLength(1);
  });

  it("leaves what is on sale by then to the lists, when another try fails after the old listing went down", async () => {
    const wallet = fakeWallet();
    const m = mountShop({ path: page("105312"), who: "web3", wallet, routes: await repriced(wallet, [publish()]) });
    const list = ["my-assets", wallet.address, "wearables"];
    const shown = { id: "a", contractAddress: BOOK.collection, tokenId: "105312", isOnSale: true, listing: { tradeId: "t", orderId: "", price: { kind: "mana", wei: 5n } } };
    const onSale = () => m.client.getQueryData<{ items: { isOnSale: boolean }[] }>(list)?.items[0]?.isOnSale;
    m.client.setQueryData(list, { items: [shown], total: 1 });
    let asked = 0;
    const ask = wallet.request.bind(wallet);
    wallet.request = async (request: { method: string; params?: unknown }) => {
      // The cancellation is signed; the listing never is.
      if (request.method === "eth_signTypedData_v4" && ++asked >= 2) throw Object.assign(new Error("User rejected the request."), { code: 4001 });
      return ask(request as never);
    };
    await sell("3");
    await waitFor(() => expect(onSale()).toBe(false));
    fireEvent.click(await dialog().findByRole("button", { name: "Try again" }));
    // The list is read again meanwhile, with a listing on sale.
    m.client.setQueryData(list, { items: [{ ...shown, listing: { ...shown.listing, tradeId: "t2" } }], total: 1 });
    await sell("3");
    await waitFor(() => expect(asked).toBe(3));
    expect(await dialog().findByRole("alert")).toHaveTextContent("The earlier listing was removed.");
    expect([onSale(), m.client.getQueryState(list)?.isInvalidated]).toEqual([true, true]);
  });

  it("keeps the price it started with, never typed again, for another try after the old listing went down", async () => {
    const wallet = fakeWallet();
    const posted: unknown[] = [];
    mountShop({ path: page("105312"), who: "web3", wallet, routes: await repriced(wallet, [publish(posted)]) });
    let asked = 0;
    const ask = wallet.request.bind(wallet);
    wallet.request = async (request: { method: string; params?: unknown }) => {
      if (request.method === "eth_signTypedData_v4" && ++asked === 2) throw Object.assign(new Error("User rejected the request."), { code: 4001 });
      return ask(request as never);
    };
    const confirm = async () => {
      expect(await screen.findByRole("textbox", { name: "Price" })).toHaveValue("1");
      fireEvent.click(dialog().getByRole("button", { name: "Continue" }));
      fireEvent.click(within(await screen.findByTestId("shop-sell-confirm")).getByRole("button", { name: "Sell for 1 MANA" }));
    };
    await confirm();
    fireEvent.click(await dialog().findByRole("button", { name: "Try again" }));
    await confirm();
    expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
    expect((posted[0] as Trade).received).toMatchObject([{ assetType: 1, amount: MANA(1) }]);
  });

  it.each<[string, Error]>([
    ["has finished", new AttemptEndedError()],
    ["is still open", new AttemptBusyError()],
  ])("never says that the price change failed when another request for its listing %s", async (_what, error) => {
    const wallet = fakeWallet();
    const routes = await repriced(wallet, []);
    wallet.failNext("eth_signTypedData_v4", error);
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await sell("3");
    if (error instanceof AttemptEndedError) expect(await screen.findByTestId("shop-sell-unknown")).toHaveTextContent("We couldn't tell whether the current listing of Neon Jacket was taken down");
    else expect((await dialog().findByRole("alert")).textContent!.trim()).toBe(error.message);
    expect(screen.queryByText(/We couldn't (list it|change its price)/)).toBeNull();
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["no answer", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a refusal that may have landed", () => new Response(JSON.stringify({ ok: false, error: "relay_unknown", message: "User rejected the request." }), { status: 409 })],
  ])("after %s to the cancellation it stops: nothing more is signed, sent or published, and it offers no retry", async (_what, answer) => {
    const wallet = fakeWallet();
    const posted: unknown[] = [];
    const routes = await repriced(wallet, [publish(posted)]);
    relayOk = false;
    refusal = answer;
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await sell("3");
    expect(await screen.findByTestId("shop-sell-unknown")).toHaveTextContent("We couldn't tell whether the current listing of Neon Jacket was taken down, so it wasn't listed again. Check My items before you try again.");
    expect(screen.getByRole("dialog", { name: /^Check your listing/ })).toBeInTheDocument();
    expect(dialog().queryByRole("button", { name: /try again|sell|fee/i })).toBeNull();
    expect([wallet.sent.length, signatures(wallet), posted.length]).toEqual([0, ["MetaTransaction"], 0]);
  });

  it.each(["removed", "moved", "reverted"])("keeps watching the submitted order after a price change refresh (%s)", async (result) => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const wallet = fakeWallet();
    const posted: unknown[] = [];
    const row = jacket(wallet, null);
    row.order!.id = `0x${"c1".repeat(32)}`;
    const order = { ...row.order!, marketplaceAddress: LEGACY_MARKETPLACE[CHAIN.POLYGON]!.address };
    takes({ ...order, owner: wallet.address, contractAddress: BOOK.collection, tokenId: "105312" });
    let orders: NonNullable<typeof row.order>[] = [order];
    const read = vi.fn(() => ({ body: { data: orders, total: orders.length } }));
    const hash = pendingRemoval();
    const { client, host } = mountShop({ path: page("105312"), who: "web3", wallet, routes: [
      nfts(row), { method: "GET", path: /^\/v1\/orders$/, reply: read }, publish(posted),
    ] });
    await sell("3");
    await screen.findByTestId("shop-sell-pending");
    expect(liveTradeId(client, order.id)).toBe(order.id);
    orders = result === "moved" ? [{ ...order, marketplaceAddress: earlierPolygon }] : [];
    read.mockClear();
    await act(() => client.invalidateQueries({ queryKey: ["private", wallet.address.toLowerCase(), "shop", "seller-listings"] }));
    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(read).toHaveBeenCalled();
    expect(screen.getByTestId("shop-sell").textContent).toContain("Still confirming");
    setChain({ reverted: new Set(result === "reverted" ? [hash] : []), logs: () => [orderCancelledLog(order.marketplaceAddress, order.id, wallet.address, row.nft)] });
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(screen.getByTestId("shop-sell")).toHaveTextContent(result === "reverted" ? "The network rejected it." : "The old listing was removed.");
    expect([wallet.sent.length, wallet.signed.length, relayed.length, posted.length]).toEqual([0, 1, 1, 0]);
    // The index still has it on sale: an offer goes by what the network said.
    openOffer(row, { client, host });
    expect(await screen.findByTestId(result === "reverted" ? "shop-accept-blocked" : "shop-accept-confirm")).toBeInTheDocument();
  });

  it("explains a late cancellation revert during a price change without publishing", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const wallet = fakeWallet();
    const posted: unknown[] = [];
    const routes = await repriced(wallet, [publish(posted)]);
    const hash = pendingRemoval();
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await sell("3");
    await screen.findByTestId("shop-sell-pending");
    setChain({ reverted: new Set([hash]) });
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(screen.getByTestId("shop-sell").textContent).toContain("The network rejected it.");
    expect([relayed.length, posted.length]).toEqual([1, 0]);
  });

  it("updates an open price change after the cancellation settles without listing again", async () => {
    const wallet = fakeWallet();
    const posted: unknown[] = [];
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    relayOk = false;
    refusal = () => Promise.reject(new TypeError("no response"));
    const on = mountShop({ path: page("105312"), who: "web3", wallet, routes: await repriced(wallet, [publish(posted)]) });
    await sell("3");
    await screen.findByTestId("shop-sell-unknown");
    setChain({ contracts: { [MARKET]: { abi: parseAbi(["function cancelledSignatures(bytes32) view returns (bool)"]), answer: () => true } } });
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(await screen.findByTestId("shop-sell-blocked")).toHaveTextContent("The old listing was removed.");
    expect([relayed.length, signatures(wallet), posted.length]).toEqual([1, ["MetaTransaction"], 0]);
    openOffer(jacket(wallet), on);
    expect(await screen.findByTestId("shop-accept-confirm")).toBeInTheDocument();
  });

  it("asks before paying the fee of the cancellation when the relay sent nothing, then goes on to the new listing", async () => {
    const wallet = fakeWallet();
    const routes = await repriced(wallet, [publish()]);
    relayOk = false;
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await sell("3");
    const pays = await screen.findByTestId("shop-sell-pays");
    expect(pays).toHaveTextContent("The current listing couldn't be taken down with no network fee, so it's still on. You can wait, or send it now from your wallet and pay the network fee.");
    expect(within(pays).getByTestId("shop-sell-pays-fee")).toHaveTextContent("POL for the network fee");
    expect(wallet.sent).toHaveLength(0);
    await payTheFee(pays);
    expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
    expect(wallet.sent.map((tx) => decodeFunctionData({ abi: MARKETPLACE_ABI, data: tx.data }).functionName)).toEqual(["cancelSignature"]);
  });

  it("says that the listing changed, and takes nothing down, when the book holds another order by the time its owner pays", async () => {
    const wallet = fakeWallet();
    const posted: unknown[] = [];
    const row = jacket(wallet, null);
    row.order!.id = `0x${"c1".repeat(32)}`;
    const order = { ...row.order!, marketplaceAddress: LEGACY_MARKETPLACE[CHAIN.POLYGON]!.address };
    const held = { ...order, owner: wallet.address, contractAddress: BOOK.collection, tokenId: "105312" };
    takes(held);
    relayOk = false;
    mountShop({ path: page("105312"), who: "web3", wallet, routes: [nfts(row), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [order], total: 1 } }) }, publish(posted)] });
    await sell("3");
    const pays = await screen.findByTestId("shop-sell-pays");
    inBook = { ...held, id: `0x${"b0".repeat(32)}` };
    await payTheFee(pays);
    await waitFor(() => expect(screen.queryByTestId("shop-sell-pays")).toBeNull());
    expect(await dialog().findByText(/changed/)).toBeInTheDocument();
    expect([wallet.sent.length, posted.length]).toEqual([0, 0]);
  });

  it("offers no fee to pay when the relay says that taking the current listing down would fail", async () => {
    const wallet = fakeWallet();
    const posted: unknown[] = [];
    const routes = await repriced(wallet, [publish(posted)]);
    relayOk = false;
    refusal = () => new Response(JSON.stringify({ ok: false, code: "invalid_transaction", message: "reverted", not_sent: true }), { status: 400 });
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await sell("3");
    expect((await dialog().findByRole("alert")).textContent).toBe("We couldn't change its price. The network rejected it. Neon Jacket may have been sold or taken off sale already.");
    expect(screen.queryByTestId("shop-sell-pays")).toBeNull();
    expect([relayed.length, wallet.sent.length, posted.length]).toEqual([1, 0, 0]);
  });

  it("sends the seller to their wallet when the cancellation they paid for gave no answer", async () => {
    const wallet = fakeWallet();
    const routes = await repriced(wallet, [publish()]);
    relayOk = false;
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await sell("3");
    const pays = await screen.findByTestId("shop-sell-pays");
    wallet.failNext("eth_sendTransaction", new Error("The connection was lost."));
    await payTheFee(pays);
    expect(await screen.findByTestId("shop-sell-unknown")).toHaveTextContent("Check your wallet's activity and My items before you try again.");
    expect(screen.getByRole("dialog", { name: /^Check your wallet/ })).toBeInTheDocument();
  });

  describe("when the Marketplace has no permission yet", () => {
    beforeEach(() => void (approved = false));

    it("asks for it in a step of its own, and signs the listing only once its owner presses again", async () => {
      const wallet = fakeWallet();
      const posted: unknown[] = [];
      mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), boots(wallet), publish(posted)] });
      await sell("3");
      const first = await dialog().findByRole("group", { name: "Authorize the sale" });
      expect(first).toHaveTextContent("First, authorize the Decentraland Marketplace on Polygon to transfer your items of this collection when you sell them.");
      expect(first).not.toHaveTextContent(/network fee/);
      expect(screen.getByRole("dialog", { name: /^Sell item/ })).toBeInTheDocument();
      // Nothing was asked yet.
      expect([step(), relayed.length, wallet.signed.length, posted.length]).toEqual(["Step 1 of 2 · Authorize", 0, 0, 0]);
      await authorize();
      const second = await dialog().findByRole("group", { name: "Sign your listing" });
      expect(second).toHaveTextContent(/Authorized\. Sign to put Cyber Boots on sale for 3 MANA until \w+ \d+, \d{4}\./);
      expect(second.querySelector("[data-network]")).toHaveAttribute("data-network", "polygon");
      expect(second).toHaveTextContent("It stays authorized even if you don't sign this listing.");
      expect([step(), relayedCalls(), signatures(wallet), posted.length]).toEqual(["Step 2 of 2 · Sign", ["setApprovalForAll"], ["MetaTransaction"], 0]);
      await signIt();
      expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
      expect([relayedCalls(), signatures(wallet), posted.length]).toEqual([["setApprovalForAll"], ["MetaTransaction", "Trade"], 1]);
    });

    it("keeps each step on screen, its button off, while the wallet has its request", async () => {
      const wallet = fakeWallet();
      mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), boots(wallet), publish()] });
      const answer = wallet.request.bind(wallet);
      let go = () => {};
      wallet.request = async (request) => {
        if (request.method === "eth_signTypedData_v4") await new Promise<void>((resolve) => (go = resolve));
        return answer(request);
      };
      await sell("3");
      await authorize();
      expect(await dialog().findByText("Authorize it in your wallet, then wait for Polygon to confirm it.")).toBeInTheDocument();
      // The step reads it out: the dialog's own region, which speaks from its second frame on, would say it a second time.
      await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))));
      expect(screen.getByTestId("shop-sell-status")).toBeEmptyDOMElement();
      expect(step()).toBe("Step 1 of 2 · Authorize");
      expect(dialog().getByRole("button", { name: /Authorize/ })).toHaveAttribute("aria-disabled", "true");
      expect(dialog().queryByRole("button", { name: "Close" })).toBeNull();
      go();
      await signIt();
      expect(await dialog().findByText("Sign the listing in your wallet…")).toBeInTheDocument();
      expect(step()).toBe("Step 2 of 2 · Sign");
      go();
      expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
    });

    it("comes back to the step it was declined in, and says what stays", async () => {
      const wallet = fakeWallet();
      const posted: unknown[] = [];
      mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), boots(wallet), publish(posted)] });
      await sell("3");
      await authorize();
      await dialog().findByRole("group", { name: "Sign your listing" });
      wallet.failNext("eth_signTypedData_v4", Object.assign(new Error("User rejected the request."), { code: 4001 }));
      await signIt();
      expect((await dialog().findByRole("alert")).textContent).toBe("We couldn't list it. The request was cancelled. Nothing was listed.");
      expect(permissionNote()).toBe(STAYS);
      fireEvent.click(dialog().getByRole("button", { name: "Try again" }));
      expect(step()).toBe("Step 2 of 2 · Sign");
      await signIt();
      expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
      expect([relayedCalls(), posted.length]).toEqual([["setApprovalForAll"], 1]);
    });

    it("goes back to its price when the Shop refuses the signed listing", async () => {
      const wallet = fakeWallet();
      mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), boots(wallet), { method: "POST", path: /^\/v1\/trades$/, reply: () => ({ status: 400, body: { ok: false, message: "refused" } }) }] });
      await sell("3");
      await authorize();
      await signIt();
      expect(await dialog().findByRole("alert")).toHaveTextContent("The Shop didn't accept the listing. Nothing was listed.");
      expect(permissionNote()).toBe(STAYS);
      fireEvent.click(dialog().getByRole("button", { name: "Try again" }));
      expect(await screen.findByRole("textbox", { name: "Price" })).toHaveValue("3");
    });

    it("says what stays when the item leaves the account between its two steps", async () => {
      const wallet = fakeWallet();
      const { client } = mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), boots(wallet), publish()] });
      await sell("3");
      await dialog().findByRole("group", { name: "Authorize the sale" });
      const leaves = (owner: string) => act(async () => void client.setQueriesData<{ owner: string }>({ queryKey: ["token", BOOK.collection, "105313"] }, (token) => token && { ...token, owner }));
      await leaves(BOOK.reseller);
      expect((await screen.findByTestId("shop-sell-blocked")).textContent).toContain("You don't own Cyber Boots, so you can't sell it.");
      expect(permissionNote()).toBeNull();
      await leaves(wallet.address);
      await waitFor(() => expect(dialog().getByRole("button", { name: "Authorize" })).toBeEnabled());
      await authorize();
      await dialog().findByRole("group", { name: "Sign your listing" });
      await leaves(BOOK.reseller);
      expect(await screen.findByTestId("shop-sell-blocked")).toHaveTextContent("You don't own Cyber Boots, so you can't sell it.");
      expect(permissionNote()).toBe(STAYS);
      expect(within(screen.getByTestId("shop-sell-blocked")).getByRole("link", { name: /^Shop settings/ })).toHaveAttribute("href", "/shop/settings");
      expect(wallet.signed).toHaveLength(1);
    });

    it.each<["open" | "unavailable", string]>([
      ["open", "We found another active listing for this item, so the price wasn't changed. Your current listing wasn't removed."],
      ["unavailable", "We couldn't check for other listings, so the price wasn't changed. Your current listing wasn't removed. Try again in a minute."],
    ])("says what stays when the older book is found %s after its first step", async (state, says) => {
      const wallet = fakeWallet();
      const routes = await repriced(wallet, [publish()]);
      setChain({ contracts: {
        ...emptyBooks,
        [MARKET]: { abi: signedMarket, answer: (fn) => (fn === "cancelledSignatures" ? false : 0n) },
        [BOOK.collection]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "isApprovedForAll" ? approved : 0n) },
        [earlierPolygon]: { abi: LEGACY_MARKETPLACE_ABI, answer: () => {
          if (relayed.length === 0) return emptyOrder;
          if (state === "unavailable") throw new Error("offline");
          return [`0x${"ab".repeat(32)}`, wallet.address, BOOK.collection, 7n, 1_600_000_000_000n];
        } },
      } });
      mountShop({ path: page("105312"), who: "web3", wallet, routes });
      await sell("3");
      await authorize();
      await signIt();
      expect(await (state === "open" ? screen.findByTestId("shop-sell-blocked") : dialog().findByRole("alert"))).toHaveTextContent(says);
      expect(permissionNote()).toBe(STAYS);
      expect([relayedCalls(), signatures(wallet)]).toEqual([["setApprovalForAll"], ["MetaTransaction"]]);
    });

    it("says what stays when another tab is already removing the listing it replaces", async () => {
      const wallet = fakeWallet();
      const posted: unknown[] = [];
      mountShop({ path: page("105312"), who: "web3", wallet, routes: await repriced(wallet, [publish(posted)]) });
      await sell("3");
      await authorize();
      await dialog().findByRole("group", { name: "Sign your listing" });
      const taken = vi.spyOn(navigator.locks, "request").mockImplementation((async (_name: string, _options: object, run: (lock: null) => unknown) => run(null)) as never);
      onTestFinished(() => void taken.mockRestore());
      await signIt();
      expect((await dialog().findByRole("alert")).textContent).toBe("We couldn't change its price. A request to remove this listing may still be in progress. Check My items before trying again.");
      expect(permissionNote()).toBe(STAYS);
      expect([relayedCalls(), posted.length]).toEqual([["setApprovalForAll"], 0]);
    });

    it("doesn't say that it stays once it was turned off, and starts again at its first step", async () => {
      const wallet = fakeWallet();
      let down = false;
      const orders = book();
      const failing: FakeRoute = { ...orders, reply: (request) => (down ? { status: 503, body: { ok: false } } : orders.reply(request)) };
      mountShop({ path: page("105313"), who: "web3", wallet, routes: [failing, boots(wallet), publish()] });
      vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => void vi.useRealTimers());
      await sell("3");
      await authorize();
      await dialog().findByRole("group", { name: "Sign your listing" });
      [approved, down] = [false, true];
      await signIt();
      await act(() => vi.advanceTimersByTimeAsync(6_000));
      const alert = await dialog().findByRole("alert");
      expect(alert).toHaveTextContent("Nothing was listed.");
      expect(alert).not.toHaveTextContent(/authorized/);
      down = false;
      fireEvent.click(dialog().getByRole("button", { name: "Try again" }));
      expect(step()).toBe("Step 1 of 2 · Authorize");
    });

    it("goes back to its step, with nothing asked, when it was turned off before the listing was signed", async () => {
      const wallet = fakeWallet();
      const posted: unknown[] = [];
      mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), boots(wallet), publish(posted)] });
      vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => void vi.useRealTimers());
      await sell("3");
      await authorize();
      await dialog().findByRole("group", { name: "Sign your listing" });
      approved = false;
      await signIt();
      // A node that is behind may not show it yet: it is read again for a few seconds first.
      await act(() => vi.advanceTimersByTimeAsync(6_000));
      expect(await dialog().findByRole("group", { name: "Authorize the sale" })).toBeInTheDocument();
      expect([relayedCalls(), signatures(wallet), posted.length]).toEqual([["setApprovalForAll"], ["MetaTransaction"], 0]);
      // Declined this time: nothing stays authorized.
      wallet.failNext("eth_signTypedData_v4", Object.assign(new Error("User rejected the request."), { code: 4001 }));
      await authorize();
      expect((await dialog().findByRole("alert")).textContent).toBe("We couldn't list it. The request was cancelled. Nothing was listed.");
    });

    it("isn't asked for it twice while the node that answers is behind the one that confirmed it", async () => {
      // Its receipt names no block, so nothing tells how far behind a node is.
      setChain({ minedIn: null });
      const wallet = fakeWallet();
      const posted: unknown[] = [];
      mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), boots(wallet), publish(posted)] });
      vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => void vi.useRealTimers());
      await sell("3");
      await authorize();
      await dialog().findByRole("group", { name: "Sign your listing" });
      behind = 2;
      await signIt();
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
      expect([relayedCalls(), posted.length]).toEqual([["setApprovalForAll"], 1]);
    });

    it("says that it reads the item again, and not that the wallet has a request, until it asks", async () => {
      const wallet = fakeWallet();
      const nft = boots(wallet);
      let answer = () => {};
      let held: Promise<void> | undefined;
      const slow: FakeRoute = { ...nft, reply: async (request) => (await held, nft.reply(request)) };
      mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), slow, publish()] });
      await sell("3");
      await dialog().findByRole("group", { name: "Authorize the sale" });
      held = new Promise((resolve) => (answer = resolve));
      await authorize();
      expect(await dialog().findByText("Checking your item…")).toBeInTheDocument();
      expect([step(), wallet.signed.length]).toEqual(["Step 1 of 2 · Authorize", 0]);
      expect(dialog().queryByText(/in your wallet/)).toBeNull();
      answer();
      expect(await dialog().findByRole("group", { name: "Sign your listing" })).toBeInTheDocument();
    });

    it.each<["Authorize" | "Sign listing", number, string | null]>([
      ["Authorize", 0, null],
      ["Sign listing", 1, STAYS],
    ])("asks the wallet nothing more once the item has another owner while its listings are read: %s", async (press, sent, stays) => {
      const wallet = fakeWallet();
      const posted: unknown[] = [];
      let answer: (() => void) | null = null;
      let holds = false;
      const orders = book();
      const slow: FakeRoute = { ...orders, reply: async (request) => (holds && (await new Promise<void>((resolve) => (answer = resolve))), orders.reply(request)) };
      const { client } = mountShop({ path: page("105313"), who: "web3", wallet, routes: [slow, boots(wallet), publish(posted)] });
      await sell("3");
      await dialog().findByRole("group", { name: "Authorize the sale" });
      if (press === "Sign listing") {
        await authorize();
        await dialog().findByRole("group", { name: "Sign your listing" });
      }
      holds = true;
      fireEvent.click(dialog().getByRole("button", { name: press }));
      await waitFor(() => expect(answer).not.toBeNull());
      // The page draws it before the listings answer.
      await act(async () => {
        client.setQueriesData<{ owner: string }>({ queryKey: ["token", BOOK.collection, "105313"] }, (token) => token && { ...token, owner: BOOK.reseller });
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      holds = false;
      answer!();
      expect((await dialog().findByRole("alert")).textContent).toBe("Nothing was listed. Cyber Boots isn't in this account anymore.");
      expect(permissionNote()).toBe(stays);
      expect(dialog().getAllByRole("button").map((button) => button.getAttribute("aria-label") ?? button.textContent)).toEqual(["Close", "Close"]);
      expect([relayed.length, wallet.signed.length, wallet.sent.length, posted.length]).toEqual([sent, sent, 0, 0]);
    });

    it("leaves its step when another listing shows up meanwhile", async () => {
      const wallet = fakeWallet();
      let listed = "old-1";
      const routes = await repriced(wallet, [publish()]);
      routes[1] = { method: "GET", path: /^\/v1\/orders$/, reply: (request) => book(jacket(wallet, listed)).reply(request) };
      const { client } = mountShop({ path: page("105312"), who: "web3", wallet, routes });
      await sell("3");
      await dialog().findByRole("group", { name: "Authorize the sale" });
      listed = "old-2";
      await act(() => client.invalidateQueries({ queryKey: ["private", wallet.address.toLowerCase(), "shop", "seller-listings"] }));
      expect(await screen.findByTestId("shop-sell-changed")).toBeInTheDocument();
      expect(dialog().queryByRole("group", { name: "Authorize the sale" })).toBeNull();
      expect(dialog().queryByRole("button", { name: "Authorize" })).toBeNull();
      expect([relayed.length, wallet.signed.length]).toEqual([0, 0]);
    });

    it.each([
      ["the day chosen comes", 30],
      ["the day chosen passes", 365],
    ])("asks for another date when %s while a step is open, and asks for nothing", async (_, days) => {
      const wallet = fakeWallet();
      mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), boots(wallet), publish()] });
      await sell("3");
      await dialog().findByRole("group", { name: "Authorize the sale" });
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + days * 24 * 60 * 60 * 1000);
      onTestFinished(() => void vi.restoreAllMocks());
      await authorize();
      expect(await dialog().findByText("Choose a date after today.")).toBeInTheDocument();
      expect([relayed.length, wallet.signed.length]).toEqual([0, 0]);
    });

    it.each<[string, () => Response | Promise<Response>]>([
      ["no answer", () => Promise.reject(new TypeError("Failed to fetch"))],
      ["a refusal that may have landed", () => new Response(JSON.stringify({ ok: false, error: "relay_unknown" }), { status: 504 })],
    ])("after %s to the approval it stops before the current listing is touched", async (_what, answer) => {
      const wallet = fakeWallet();
      const posted: unknown[] = [];
      const routes = await repriced(wallet, [publish(posted)]);
      // The approval is the first call to the relay; its answer doesn't come.
      const before = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => (String(url).endsWith("/transactions") ? answer() : before(url, init))) as typeof fetch;
      mountShop({ path: page("105312"), who: "web3", wallet, routes });
      await sell("3");
      await authorize();
      const unknown = await screen.findByTestId("shop-sell-unknown");
      expect(unknown).toHaveTextContent("We couldn't tell whether the authorization went through, so the price of Neon Jacket wasn't changed. Its current listing wasn't taken down. Wait a few minutes before you try again.");
      expect(screen.getByRole("dialog", { name: /^Price not changed yet/ })).toBeInTheDocument();
      expect(unknown).not.toHaveTextContent(/still for sale|wallet/);
      expect(dialog().queryByRole("button", { name: /try again|sell/i })).toBeNull();
      expect([wallet.sent.length, signatures(wallet), posted.length]).toEqual([0, ["MetaTransaction"], 0]);
    });

    it("after no answer to the approval of a new sale it says that nothing is listed yet, naming no wallet", async () => {
      const wallet = fakeWallet();
      mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), boots(wallet), publish()] });
      const before = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => (String(url).endsWith("/transactions") ? Promise.reject(new TypeError("Failed to fetch")) : before(url, init))) as typeof fetch;
      await sell("3");
      await authorize();
      const unknown = await screen.findByTestId("shop-sell-unknown");
      expect(unknown).toHaveTextContent("We couldn't tell whether the authorization went through, so Cyber Boots wasn't listed. Wait a few minutes before you try again.");
      expect(screen.getByRole("dialog", { name: /^Not listed yet/ })).toBeInTheDocument();
      expect(unknown).not.toHaveTextContent(/still for sale|wallet/);
    });

    it("says that a new sale waits for the authorization the network hasn't confirmed", async () => {
      const wallet = fakeWallet();
      mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), boots(wallet), publish()] });
      await sell("3");
      await dialog().findByRole("group", { name: "Authorize the sale" });
      pendingRemoval();
      await authorize();
      expect(await screen.findByTestId("shop-sell-pending")).toHaveTextContent("Polygon hasn't confirmed the authorization yet, so Cyber Boots wasn't listed. Put it up for sale once it does.");
      expect(screen.getByTestId("shop-sell")).toHaveTextContent("hasn't confirmed it yet, and nothing was listed.");
    });

    it("says that a price waits for the authorization the network hasn't confirmed, with the item still on sale", async () => {
      const wallet = fakeWallet();
      mountShop({ path: page("105312"), who: "web3", wallet, routes: await repriced(wallet, [publish()]) });
      await sell("3");
      await dialog().findByRole("group", { name: "Authorize the sale" });
      pendingRemoval();
      await authorize();
      expect(await screen.findByTestId("shop-sell-pending")).toHaveTextContent(
        "Polygon hasn't confirmed the authorization yet, so the price of Neon Jacket wasn't changed. Its current listing wasn't taken down. Set its new price once it does.",
      );
      expect(screen.getByTestId("shop-sell")).toHaveTextContent("hasn't confirmed it yet, and the price wasn't changed.");
      expect(screen.getByTestId("shop-sell")).not.toHaveTextContent("listed");
    });

    it.each<[string, "unknown" | "pending", string]>([
      ["the relay's answer was lost", "unknown", "We couldn't tell whether the authorization went through, so the price of Neon Jacket wasn't changed. Its current listing wasn't taken down. Wait a few minutes before you try again."],
      ["the network hasn't confirmed it", "pending", "Polygon hasn't confirmed the authorization yet, so the price of Neon Jacket wasn't changed. Its current listing wasn't taken down. Set its new price once it does."],
    ])("says of a listing whose date passes with the result open only that it wasn't taken down, when %s", async (_, end, text) => {
      const day = 24 * 60 * 60 * 1000;
      const wallet = fakeWallet();
      const row = jacket(wallet);
      row.order!.expiresAt = Date.now() + 10 * day;
      const signed = await trades(wallet);
      const { setHost } = mountShop({ path: page("105312"), who: "web3", wallet, routes: [nfts(row), book(row), signed, publish()] });
      await sell("3");
      await dialog().findByRole("group", { name: "Authorize the sale" });
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      onTestFinished(() => void clock.mockRestore());
      // The wait for the confirmation ends on this clock.
      if (end === "pending") setChain({ pending: { has: () => (clock.mockReturnValue(now + day), true) } as unknown as Set<string> });
      const before = globalThis.fetch;
      if (end === "unknown") globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (!String(url).endsWith("/transactions")) return before(url, init);
        throw new TypeError("Failed to fetch");
      }) as typeof fetch;
      await authorize();
      const result = await screen.findByTestId(`shop-sell-${end}`);
      expect(result).toHaveTextContent(text);
      clock.mockReturnValue(now + 11 * day);
      act(() => setHost({ walletKind: "web3" }));
      expect(result).toHaveTextContent(text);
      expect(result).not.toHaveTextContent("still for sale");
    });

    it.each([true, false])("sends its owner to the wallet's activity when the wallet gave no answer, on Ethereum (with a price to change: %s)", async (listed) => {
      const chainId = CHAIN.ETHEREUM;
      const market = latestOffChainMarketplace(chainId).address;
      setChain({ contracts: {
        [market]: { abi: signedMarket, answer: (fn) => (fn === "cancelledSignatures" ? false : 0n) },
        [LEGACY_MARKETPLACE[chainId]!.address]: { abi: LEGACY_MARKETPLACE_ABI, answer: () => emptyOrder },
        [BOOK.collection]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "isApprovedForAll" ? false : 0n) },
        [manaToken(chainId).address]: { abi: ERC20_ABI, answer: () => 0n },
      } });
      const wallet = fakeWallet({ chainId });
      const there = { chainId, network: "ETHEREUM" as const };
      const row = jacket(wallet, listed ? "old-1" : null);
      Object.assign(row.nft, there);
      if (listed) Object.assign(row.order!, there, { marketplaceAddress: market });
      else Object.assign(row, { order: null, nft: { ...row.nft, activeOrderId: null } });
      const old = await createManaListing({ review: reviewAttempt(), provider: wallet, nft: { contractAddress: BOOK.collection, tokenId: "105312", chainId }, priceWei: BigInt(MANA(1)), expiresAtMs: Date.now() + 86_400_000 });
      wallet.signed.length = 0;
      mountShop({ path: page("105312"), who: "web3", wallet, routes: [
        nfts(row),
        { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: row.order ? [row.order] : [], total: row.order ? 1 : 0 } }) },
        { method: "GET", path: /^\/v1\/trades\/old-1$/, reply: () => ({ body: { ok: true, data: { ...old, id: "old-1", contract: market } } }) },
        publish(),
      ] });
      await sell("3");
      await dialog().findByRole("group", { name: "Authorize the sale" });
      wallet.failNext("eth_sendTransaction", new Error("The wallet closed the connection."));
      await authorize();
      expect((await screen.findByTestId("shop-sell-unknown")).textContent).toContain(
        listed
          ? "We couldn't tell whether the authorization went out, so the price of Neon Jacket wasn't changed. Its current listing wasn't taken down. Check your wallet's activity before you try again."
          : "We couldn't tell whether the authorization went out, so Neon Jacket wasn't listed. Check your wallet's activity before you try again.",
      );
      expect(screen.getByRole("dialog", { name: /^Check your wallet/ })).toBeInTheDocument();
      expect([wallet.sent.length, relayed.length]).toEqual([0, 0]);
    });

    it("lets its owner pay for the approval alone when the relay doesn't cover it, and then lists with no fee", async () => {
      const wallet = fakeWallet();
      const posted: unknown[] = [];
      relayOk = false;
      refusal = () => new Response(JSON.stringify({ ok: false, message: "busy", code: "high_congestion", not_sent: true }), { status: 503 });
      mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), boots(wallet), publish(posted)] });
      await sell("3");
      await authorize();
      const pays = await screen.findByTestId("shop-sell-pays");
      expect(pays).toHaveTextContent("Network fees on Polygon are very high right now, so we can't cover this one. Nothing was sent.");
      expect(pays).toHaveTextContent("This only authorizes the Marketplace. You sign the listing in the next step.");
      expect([wallet.sent.length, posted.length]).toEqual([0, 0]);
      const ask = wallet.request.bind(wallet);
      wallet.request = (request) => {
        if (request.method === "eth_sendTransaction") approved = true;
        return ask(request);
      };
      await payTheFee(pays);
      await signIt();
      expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
      expect([wallet.sent.map((tx) => tx.data.slice(0, 10)), relayed.length, posted.length]).toEqual([[ERC721_APPROVAL], 1, 1]);
    });

    it("authorizes again over a try that may still go through only once the seller is warned and chooses to", async () => {
      const wallet = fakeWallet();
      relayOk = false;
      const routes = [book(), boots(wallet), publish([])];
      const start = async () => {
        mountShop({ path: page("105313"), who: "web3", wallet, routes });
        await sell("3");
        await authorize();
      };
      await start();
      wallet.failNext("eth_sendTransaction", new Error("The connection was lost."));
      await payTheFee(await screen.findByTestId("shop-sell-pays"));
      await screen.findByTestId("shop-sell-unknown");
      cleanup();
      await start();
      const warned = await screen.findByTestId("shop-sell-warned");
      expect([wallet.sent.length, relayed.length]).toEqual([0, 1]);
      fireEvent.click(within(warned).getByRole("button", { name: "Try again" }));
      expect(await screen.findByTestId("shop-sell-pays")).toHaveTextContent("you may pay the network fee twice.");
      expect([wallet.sent.length, relayed.length]).toEqual([0, 2]);
    });

    it("a relay that says the approval would fail leaves the current listing on sale, and a retry asks for the approval again", async () => {
      const wallet = fakeWallet();
      const posted: unknown[] = [];
      const routes = await repriced(wallet, [publish(posted)]);
      relayOk = false;
      refusal = () => new Response(JSON.stringify({ ok: false, message: "reverted", code: "invalid_transaction", not_sent: true }), { status: 400 });
      mountShop({ path: page("105312"), who: "web3", wallet, routes });
      await sell("3");
      await authorize();
      const alert = await dialog().findByRole("alert");
      expect(alert.textContent).toBe("We couldn't change its price. It can't be completed right now. Its current listing wasn't taken down.");
      // Only the approval went to the relay: the listing wasn't cancelled.
      const inner = relayed.map((call) => decodeFunctionData({ abi: COLLECTION_V2_ABI, data: call }).args![1] as Hex);
      expect(inner.map((data) => decodeFunctionData({ abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], data }).functionName)).toEqual(["setApprovalForAll"]);
      expect([wallet.sent.length, posted.length]).toEqual([0, 0]);
      relayOk = true;
      fireEvent.click(dialog().getByRole("button", { name: "Try again" }));
      expect(step()).toBe("Step 1 of 2 · Authorize");
      await authorize();
      await signIt();
      expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
      expect(posted).toHaveLength(1);
    });

    it("says why, and that the current listing wasn't taken down, when the relay limits a new price's authorization", async () => {
      const wallet = fakeWallet();
      mountShop({ path: page("105312"), who: "web3", wallet, routes: await repriced(wallet, [publish()]) });
      relayOk = false;
      refusal = () => new Response(JSON.stringify({ ok: false, code: "rate_limited", not_sent: true }), { status: 429 });
      await sell("3");
      await authorize();
      expect((await dialog().findByRole("alert")).textContent).toBe("We couldn't change its price. Too many fee-free requests. Try again later. Its current listing wasn't taken down.");
      expect(wallet.sent).toHaveLength(0);
    });

    it("says so too when the wallet can't pay the fee to take the current listing down", async () => {
      const wallet = fakeWallet();
      mountShop({ path: page("105312"), who: "web3", wallet, routes: await repriced(wallet, [publish()]) });
      await sell("3");
      await authorize();
      await dialog().findByRole("group", { name: "Sign your listing" });
      relayOk = false;
      await signIt();
      const fee = await screen.findByTestId("shop-sell-pays");
      wallet.failNext("eth_sendTransaction", new Error("insufficient funds for gas * price + value"));
      await payTheFee(fee);
      await waitFor(() => expect(dialog().getByRole("alert").textContent).toBe("We couldn't change its price. You don't have enough POL for the network fee. Its current listing wasn't taken down."));
      expect(permissionNote()).toBe(STAYS);
      expect(wallet.sent).toHaveLength(0);
    });

    it("says that the current listing stays when the network rejects the authorization of a new price", async () => {
      const wallet = fakeWallet();
      mountShop({ path: page("105312"), who: "web3", wallet, routes: await repriced(wallet, [publish()]) });
      await sell("3");
      await dialog().findByRole("group", { name: "Authorize the sale" });
      // Rejected, the network never gives it.
      setChain({ reverted: { has: () => ((approved = false), true) } as unknown as Set<string> });
      await authorize();
      expect((await dialog().findByRole("alert")).textContent).toBe("We couldn't change its price. The network rejected the authorization. Its current listing wasn't taken down.");
    });

    it("says that the current listing and the authorization stay when taking that listing down is declined", async () => {
      const wallet = fakeWallet();
      mountShop({ path: page("105312"), who: "web3", wallet, routes: await repriced(wallet, [publish()]) });
      await sell("3");
      await authorize();
      await dialog().findByRole("group", { name: "Sign your listing" });
      wallet.failNext("eth_signTypedData_v4", Object.assign(new Error("User rejected the request."), { code: 4001 }));
      await signIt();
      expect((await dialog().findByRole("alert")).textContent).toBe("We couldn't change its price. The request was cancelled. Its current listing wasn't taken down.");
      expect(permissionNote()).toBe(STAYS);
      expect(relayedCalls()).toEqual(["setApprovalForAll"]);
    });

    it("reads a decline of the approval as one, before the classic order is touched", async () => {
      const wallet = fakeWallet();
      const legacy = { status: "open", id: "order-105312", contractAddress: BOOK.collection, tokenId: "105312", chainId: CHAIN.POLYGON, owner: wallet.address, marketplaceAddress: LEGACY_MARKETPLACE[CHAIN.POLYGON]!.address, price: MANA(1), expiresAt: FIXTURE_NOW + 30 * 86_400_000 };
      const row = jacket(wallet, null);
      legacy.id = row.order!.id = `0x${"c4".repeat(32)}`;
      takes(legacy);
      mountShop({ path: page("105312"), who: "web3", wallet, routes: [nfts(row), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [legacy], total: 1 } }) }, publish()] });
      await price("3");
      fireEvent.click(dialog().getByRole("button", { name: "Continue" }));
      expect(await screen.findByTestId("shop-sell-warning")).not.toHaveTextContent("network fee");
      wallet.failNext("eth_signTypedData_v4", Object.assign(new Error("User rejected the request."), { code: 4001 }));
      fireEvent.click(dialog().getByRole("button", { name: "Sell for 3 MANA" }));
      await authorize();
      expect((await dialog().findByRole("alert")).textContent).toBe("We couldn't change its price. The request was cancelled. Its current listing wasn't taken down.");
      expect(wallet.sent).toHaveLength(0);
      fireEvent.click(dialog().getByRole("button", { name: "Try again" }));
      await authorize();
      await signIt();
      expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
      expect([wallet.sent.length, relayedCalls()]).toEqual([0, ["setApprovalForAll", "cancelOrder"]]);
    });

    it("signs the permission and the listing each through what the seller confirmed", async () => {
      // A wallet with a bound entry, as the in-app one has: only a confirmed operation reaches it.
      const wallet = fakeWallet();
      const bound: unknown[] = [];
      registerBoundSigner(wallet, async (from, typed, intent) => {
        bound.push(intent.kind === "operatorGrant" ? { ...intent } : intent.kind);
        return (await wallet.request({ method: "eth_signTypedData_v4", params: [from, JSON.stringify(typed)] })) as string;
      });
      mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), boots(wallet), publish()] });
      await sell("3");
      await authorize();
      await signIt();
      expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
      expect(bound).toEqual([{ kind: "operatorGrant", account: wallet.address, chainId: CHAIN.POLYGON, registry: BOOK.collection.toLowerCase(), operator: MARKET }, "listing"]);
      expect(relayedCalls()).toEqual(["setApprovalForAll"]);
    });

    it("asks for the permission first, then takes the current listing down, then lists", async () => {
      const wallet = fakeWallet();
      const posted: unknown[] = [];
      mountShop({ path: page("105312"), who: "web3", wallet, routes: await repriced(wallet, [publish(posted)]) });
      await sell("3");
      await authorize();
      // The permission alone went out: the listing on sale is still up.
      expect(await dialog().findByRole("group", { name: "Sign your listing" })).toHaveTextContent("Authorized. First confirm taking down the current listing, then sign to put Neon Jacket on sale for 3 MANA until ");
      expect(relayedCalls()).toEqual(["setApprovalForAll"]);
      await signIt();
      expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
      expect(relayedCalls()).toEqual(["setApprovalForAll", "cancelSignature"]);
      expect([wallet.sent.length, signatures(wallet), posted.length]).toEqual([0, ["MetaTransaction", "MetaTransaction", "Trade"], 1]);
    });

    it.each([
      [409, "legacy_order_open", "This item still has an on-chain listing."],
      [503, "order_lookup_unavailable", "The Shop couldn't check for on-chain listings."],
    ] as const)("keeps the cancellation of a signed listing clear after a %i refusal", async (status, code, reason) => {
      const wallet = fakeWallet();
      const legacyOrder = {
        marketplaceAddress: LEGACY_MARKETPLACE[CHAIN.POLYGON]!.address,
        orderId: `0x${"ab".repeat(32)}`,
        price: MANA(6),
        expiresAt: "1600000000000",
      };
      const reply = vi.fn(() => ({ status, body: { ok: false, code, message: "refused", ...(status === 409 ? { legacyOrder } : {}) } }));
      const routes = await repriced(wallet, [{ method: "POST", path: /^\/v1\/trades$/, reply }]);
      mountShop({ path: page("105312"), who: "web3", wallet, routes });
      await sell("3");
      await authorize();
      await signIt();
      const action = status === 409 ? "Manage listings" : "Try again";
      expect(await dialog().findByRole("button", { name: action })).toBeInTheDocument();
      expect(dialog().getByText(reason, { exact: false })).toHaveTextContent("The earlier listing was removed.");
      expect(dialog().queryByRole("button", { name: status === 409 ? "Try again" : "Manage listings" })).toBeNull();
      expect(relayedCalls()).toEqual(["setApprovalForAll", "cancelSignature"]);
      expect(reply).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["at once: nothing is asked", 0, []],
      ["once the permission went out: its listing isn't taken down", 1, ["setApprovalForAll"]],
    ] as const)("stops on a token reported as stolen %s", async (_, asked, calls) => {
      const wallet = fakeWallet();
      const posted: unknown[] = [];
      const report: FakeRoute = { method: "GET", path: /^\/v1\/reported-tokens\//, reply: () => ({ body: { ok: true, data: { reported: selling && relayed.length >= asked } } }) };
      let selling = false;
      mountShop({ path: page("105312"), who: "web3", wallet, routes: await repriced(wallet, [report, publish(posted)]) });
      await price("3");
      fireEvent.click(dialog().getByRole("button", { name: "Continue" }));
      await screen.findByTestId("shop-sell-warning");
      selling = true;
      fireEvent.click(dialog().getByRole("button", { name: "Sell for 3 MANA" }));
      // A report that is there already is found before the step is shown.
      if (asked > 0) {
        await authorize();
        await signIt();
      }
      expect(await dialog().findByRole("alert")).toHaveTextContent("This item was reported as stolen, so this can't be completed.");
      expect([relayedCalls(), wallet.sent.length, posted.length]).toEqual([calls, 0, 0]);
    });

    it("says that the earlier listing was removed when the item left the account after that", async () => {
      const wallet = fakeWallet();
      const posted: unknown[] = [];
      const ask = wallet.request.bind(wallet);
      let answer: (() => void) | null = null;
      // The wallet takes its time over the new listing, once the earlier one is down.
      wallet.request = async (request) => {
        if (request.method === "eth_signTypedData_v4" && relayedCalls().includes("cancelSignature")) await new Promise<void>((resolve) => (answer = resolve));
        return ask(request);
      };
      const { client } = mountShop({ path: page("105312"), who: "web3", wallet, routes: await repriced(wallet, [publish(posted)]) });
      await sell("3");
      await authorize();
      await signIt();
      await waitFor(() => expect(answer).not.toBeNull());
      await act(async () => {
        client.setQueriesData<{ owner: string }>({ queryKey: ["token", BOOK.collection, "105312"] }, (token) => token && { ...token, owner: BOOK.reseller });
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      answer!();
      expect((await dialog().findByRole("alert")).textContent).toBe("Nothing was listed. Neon Jacket isn't in this account anymore. The earlier listing was removed.");
      expect(permissionNote()).toBe(STAYS);
      expect([relayedCalls(), posted.length]).toEqual([["setApprovalForAll", "cancelSignature"], 0]);
    });

    it("a listing that changes while the permission is confirmed isn't taken down, and nothing is listed", async () => {
      const wallet = fakeWallet();
      const posted: unknown[] = [];
      const old = await trades(wallet);
      // Once the approval went to the relay, the listing is gone from the node.
      const later: FakeRoute = { ...old, reply: (request) => (relayed.length > 0 ? { status: 404, body: { ok: false, message: "Trade not found" } } : old.reply(request)) };
      mountShop({ path: page("105312"), who: "web3", wallet, routes: [nfts(jacket(wallet)), book(jacket(wallet)), later, publish(posted)] });
      await sell("3");
      await authorize();
      await signIt();
      expect(await screen.findByTestId("shop-sell-changed")).toHaveTextContent("The listing of Neon Jacket isn't the one you were editing.");
      expect(relayedCalls()).toEqual(["setApprovalForAll"]);
      expect([wallet.sent.length, signatures(wallet), posted.length]).toEqual([0, ["MetaTransaction"], 0]);
    });

    it("a date that passes while the permission is confirmed takes nothing down and lists nothing", async () => {
      const wallet = fakeWallet();
      const posted: unknown[] = [];
      const routes = await repriced(wallet, [publish(posted)]);
      const later = Date.now() + 365 * 24 * 60 * 60 * 1000;
      onTestFinished(() => void vi.restoreAllMocks());
      // A year goes by while the relay sends the approval.
      const before = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (String(url).endsWith("/transactions")) vi.spyOn(Date, "now").mockReturnValue(later);
        return before(url, init);
      }) as typeof fetch;
      mountShop({ path: page("105312"), who: "web3", wallet, routes });
      await sell("3");
      await authorize();
      await signIt();
      expect(await dialog().findByText("Choose a date after today.")).toBeInTheDocument();
      expect(relayedCalls()).toEqual(["setApprovalForAll"]);
      expect([wallet.sent.length, signatures(wallet), posted.length]).toEqual([0, ["MetaTransaction"], 0]);
    });
  });

  // Whether or not the Marketplace has the permission yet, a listing that is gone or isn't this one is caught before any wallet work.
  describe.each<[string, boolean]>([
    ["with the Marketplace's permission", true],
    ["before the Marketplace has the permission", false],
  ])("%s", (_state, allowed) => {
    beforeEach(() => void (approved = allowed));
    /** Presses both steps where the sale has them. */
    const steps = async () => {
      if (allowed) return;
      await authorize();
      await signIt();
    };

    it("a listing that is gone from the node by the time it is taken down asks for a fresh look", async () => {
      const wallet = fakeWallet();
      const posted: unknown[] = [];
      const gone: FakeRoute = { method: "GET", path: /^\/v1\/trades\/old-1$/, reply: () => ({ status: 404, body: { ok: false, message: "Trade not found" } }) };
      mountShop({ path: page("105312"), who: "web3", wallet, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await thenAnswers(wallet, gone), publish(posted)] });
      await sell("3");
      expect(await screen.findByTestId("shop-sell-changed")).toHaveTextContent("The listing of Neon Jacket isn't the one you were editing.");
      expect([relayed.length, wallet.sent.length, wallet.signed.length, posted.length]).toEqual([0, 0, 0, 0]);
    });

    it("a date that passed while the dialog stayed open lists nothing and takes nothing down", async () => {
      const wallet = fakeWallet();
      const posted: unknown[] = [];
      mountShop({ path: page("105312"), who: "web3", wallet, routes: await repriced(wallet, [publish(posted)]) });
      await price("3");
      fireEvent.click(dialog().getByRole("button", { name: "Continue" }));
      const confirm = await screen.findByTestId("shop-sell-confirm");
      // A year later, on the same screen.
      const later = Date.now() + 365 * 24 * 60 * 60 * 1000;
      vi.spyOn(Date, "now").mockReturnValue(later);
      onTestFinished(() => void vi.restoreAllMocks());
      fireEvent.click(within(confirm).getByRole("button", { name: "Sell for 3 MANA" }));
      expect(await dialog().findByText("Choose a date after today.")).toBeInTheDocument();
      expect([relayed.length, wallet.sent.length, wallet.signed.length, posted.length]).toEqual([0, 0, 0, 0]);
    });

    it("never takes down another listing than the one it opened on, even at the same price", async () => {
      const wallet = fakeWallet();
      const posted: unknown[] = [];
      let tradeId = "old-1";
      mountShop({ path: page("105312"), who: "web3", wallet, routes: [{ method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [jacket(wallet, tradeId)], total: 1 } }) }, book(jacket(wallet)), await trades(wallet), publish(posted)] });
      await price("3");
      tradeId = "old-2";
      fireEvent.click(dialog().getByRole("button", { name: "Continue" }));
      fireEvent.click(await dialog().findByRole("button", { name: "Sell for 3 MANA" }));
      expect(await screen.findByTestId("shop-sell-changed")).toHaveTextContent("The listing of Neon Jacket isn't the one you were editing.");
      expect(dialog().getAllByRole("button").map((button) => button.textContent || button.getAttribute("aria-label"))).toEqual(["Close", "Close"]);
      expect([relayed.length, wallet.sent.length, wallet.signed.length, posted.length]).toEqual([0, 0, 0, 0]);
    });

    it.each<[string, object]>([
      ["another token's", { sent: [{ assetType: 3, contractAddress: BOOK.collection, tokenId: "999", extra: "" }] }],
      ["another collection's", { sent: [{ assetType: 3, contractAddress: BOOK.reseller, tokenId: "105312", extra: "" }] }],
      ["an item's, not a token's", { sent: [{ assetType: 4, contractAddress: BOOK.collection, tokenId: "105312", itemId: "105312", extra: "" }] }],
      ["somebody else's", { signer: BOOK.reseller }],
      ["on another chain", { chainId: CHAIN.ETHEREUM, contract: latestOffChainMarketplace(CHAIN.ETHEREUM).address }],
      ["at no marketplace", { contract: `0x${"5e".repeat(20)}` }],
    ])("never takes down a listing that turns out to be %s", async (_whose, over) => {
      // A wallet on Ethereum would send there what the answer asks for.
      const wallet = fakeWallet({ chainId: "chainId" in over ? CHAIN.ETHEREUM : CHAIN.POLYGON });
      mountShop({ path: page("105312"), who: "web3", wallet, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await thenAnswers(wallet, await trades(wallet, over)), publish()] });
      await sell("3");
      expect(await screen.findByTestId("shop-sell-changed")).toBeInTheDocument();
      expect([relayed.length, wallet.signed.length, wallet.sent.length]).toEqual([0, 0, 0]);
    });

    it.each(["same", "same twice", "other order", "other market", "lookup unavailable", "plain refusal"])("after a cancellation retries only the same order on the same book (%s)", async (which) => {
      const wallet = fakeWallet();
      const row = jacket(wallet, null);
      row.order!.id = `0x${"ab".repeat(32)}`;
      row.nft.activeOrderId = row.order!.id;
      const order = { ...row.order!, tradeId: null, marketplaceAddress: LEGACY_MARKETPLACE[CHAIN.POLYGON]!.address };
      takes({ ...order, owner: wallet.address, contractAddress: BOOK.collection, tokenId: "105312" });
      const legacyOrder = {
        orderId: which === "other order" ? `0x${"de".repeat(32)}` : order.id,
        marketplaceAddress: which === "other market" ? BOOK.collection : order.marketplaceAddress.toUpperCase().replace("0X", "0x"),
      };
      const posted: unknown[] = [];
      const post: FakeRoute = {
        method: "POST", path: /^\/v1\/trades$/,
        reply: ({ body }) => {
          posted.push(body);
          if (which === "plain refusal") return { status: 400, body: { ok: false, message: "refused" } };
          if (which === "lookup unavailable") return { status: 503, body: { ok: false, code: "order_lookup_unavailable", message: "refused" } };
          if (posted.length === 1 || (which === "same twice" && posted.length < 4)) return { status: 409, body: { ok: false, code: "legacy_order_open", legacyOrder, message: "refused" } };
          return { status: 201, body: { ok: true, data: { ...(body as object), id: "list-1", contract: MARKET } } };
        },
      };
      mountShop({ path: page("105312"), who: "web3", wallet, routes: [nfts(row), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [order], total: 1 } }) }, post] });
      vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => void vi.useRealTimers());
      await sell("3");
      await steps();
      await waitFor(() => expect(posted.length).toBeGreaterThan(0));
      await act(() => vi.advanceTimersByTimeAsync(4000));
      if (which === "same") {
        expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
        expect(posted).toEqual([posted[0], posted[0]]);
      } else {
        const alert = await dialog().findByRole("alert");
        const retry = dialog().queryByRole("button", { name: "Try again" });
        expect(alert).toHaveTextContent("The earlier listing was removed.");
        expect(alert).not.toHaveTextContent("isn't for sale now");
        if (which !== "same twice") expect(alert).toHaveTextContent("Check My items for any other listings of Neon Jacket.");
        if (which === "same twice") {
          expect(alert).toHaveTextContent("The Shop is still updating. Try again in a minute.");
          expect(permissionNote()).toBe(allowed ? null : STAYS);
          expect(posted).toEqual([posted[0], posted[0]]);
          expect(retry).toBeEnabled();
          fireEvent.click(retry!);
          await sell("4");
          await waitFor(() => expect(posted.length).toBeGreaterThan(2));
          await act(() => vi.advanceTimersByTimeAsync(4000));
          expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
          expect(posted).toEqual([posted[0], posted[0], posted[2], posted[2]]);
        } else {
          expect(posted).toHaveLength(1);
          if (which === "other order" || which === "other market") {
            expect(alert).toHaveTextContent("This item still has an on-chain listing.");
            expect(retry).toBeNull();
          } else {
            if (which === "lookup unavailable") expect(alert).toHaveTextContent("couldn't check for on-chain listings");
            expect(retry).toBeEnabled();
          }
        }
      }
      expect([wallet.sent.length, relayedCalls().filter((call) => call === "cancelOrder").length]).toEqual([0, 1]);
      expect(signatures(wallet).filter((type) => type === "Trade")).toHaveLength(which === "same twice" ? 2 : 1);
    });

    it.each<[string, object, boolean]>([
      ["is this token's at the chain's marketplace", {}, true],
      ["names no marketplace", { marketplaceAddress: undefined }, false],
      ["is another token's", { tokenId: "999" }, false],
      ["is another collection's", { contractAddress: BOOK.reseller }, false],
      ["is on another chain", { chainId: CHAIN.ETHEREUM }, false],
      ["is somebody else's", { owner: BOOK.reseller }, false],
      ["names another marketplace", { marketplaceAddress: `0x${"5e".repeat(20)}` }, false],
    ])("a classic order that %s is taken down only if it's the one on screen", async (_what, over, taken) => {
      const wallet = fakeWallet();
      const posted: unknown[] = [];
      const row = jacket(wallet, null);
      row.order!.id = `0x${"c5".repeat(32)}`;
      const order = { status: "open", id: row.order!.id, contractAddress: BOOK.collection, tokenId: "105312", chainId: CHAIN.POLYGON, owner: wallet.address, marketplaceAddress: LEGACY_MARKETPLACE[CHAIN.POLYGON]!.address, price: MANA(1), expiresAt: FIXTURE_NOW + 30 * 86_400_000, ...over };
      const { client } = mountShop({ path: page("105312"), who: "web3", wallet, routes: [nfts(row), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [order], total: 1 } }) }, publish(posted)] });
      if (taken) {
        takes(order);
        await sell("3");
        await steps();
        expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
        const call = relayedOrderCalls().at(-1)!;
        expect([wallet.sent.length, call.functionName, call.args![1]]).toEqual([0, "cancelOrder", 105312n]);
        // An offer for it isn't held back by the order it took down, whatever becomes of the new listing.
        expect(liveTradeId(client, order.id)).toBeUndefined();
      } else {
        expect(await screen.findByTestId("shop-sell-blocked")).toHaveTextContent("verify your active listings");
        expect([wallet.sent.length, wallet.signed.length, relayed.length, posted.length]).toEqual([0, 0, 0, 0]);
        expect(liveTradeId(client, order.id)).toBe(order.id);
      }
    });
  });

  it("an item put up for sale elsewhere meanwhile isn't listed twice", async () => {
    const wallet = fakeWallet();
    const posted: unknown[] = [];
    let onSale = false;
    const row = () => (onSale ? jacket(wallet, "old-1") : nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address }));
    mountShop({ path: page("105312"), who: "web3", wallet, routes: [{ method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [row()], total: 1 } }) }, book(), publish(posted)] });
    await price("3");
    onSale = true;
    await sell("3");
    expect(await screen.findByTestId("shop-sell-changed")).toBeInTheDocument();
    expect([wallet.signed.length, posted.length]).toEqual([0, 0]);
  });

  it.each<[string, typeof locks, string, string, string]>([
    ["say that the wallet is on another account, and list nothing, for a new listing", answersAsAnother, ANOTHER_ACCOUNT, "105313", "Nothing was listed."],
    ["say that the wallet is on another account, and list nothing, for a change of price", answersAsAnother, ANOTHER_ACCOUNT, "105312", "Its current listing wasn't taken down."],
    ["say to unlock the wallet, and list nothing, for a new listing", locks, UNLOCK, "105313", "Nothing was listed."],
    ["say to unlock the wallet, and list nothing, for a change of price", locks, UNLOCK, "105312", "Its current listing wasn't taken down."],
  ])("should %s", async (_what, answers, why, tokenId, left) => {
    const wallet = fakeWallet();
    const posted: unknown[] = [];
    mountShop({ path: page(tokenId), who: "web3", wallet, routes: tokenId === "105312" ? await repriced(wallet, [publish(posted)]) : [book(), boots(wallet), publish(posted)] });
    await price("5");
    wallet.signed.length = 0;
    answers(wallet);
    await sell("5");
    expect(await dialog().findByRole("alert")).toHaveTextContent(`${why} ${left}`);
    expect(dialog().getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect([wallet.sent.length, wallet.signed.length, relayed.length, posted.length]).toEqual([0, 0, 0, 0]);
  });

  it("should sign no new price for another account once the earlier listing was removed", async () => {
    const wallet = fakeWallet();
    const posted: unknown[] = [];
    mountShop({ path: page("105312"), who: "web3", wallet, routes: await repriced(wallet, [publish(posted)]) });
    await price("5");
    wallet.signed.length = 0;
    const answer = wallet.request.bind(wallet);
    // The wallet moves once the relay has the cancellation.
    wallet.request = (request) => (relayed.length > 0 && (request.method === "eth_accounts" || request.method === "eth_requestAccounts") ? Promise.resolve([BOOK.reseller]) : answer(request));
    await sell("5");
    expect(await dialog().findByRole("alert")).toHaveTextContent(`${ANOTHER_ACCOUNT} The earlier listing was removed.`);
    expect([relayedCalls(), signatures(wallet), wallet.sent.length, posted.length]).toEqual([["cancelSignature"], ["MetaTransaction"], 0, 0]);
  });

  it("a wallet that declines lists nothing, and can be asked again", async () => {
    const wallet = fakeWallet();
    const posted: unknown[] = [];
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), boots(wallet), publish(posted)] });
    wallet.failNext("eth_signTypedData_v4", Object.assign(new Error("User rejected the request."), { code: 4001 }));
    await sell("5");
    expect(await dialog().findByRole("alert")).toHaveTextContent("The request was cancelled. Nothing was listed.");
    expect(posted).toHaveLength(0);
    fireEvent.click(dialog().getByRole("button", { name: "Try again" }));
    expect(dialog().getByRole("textbox", { name: "Price" })).toHaveValue("5");
  });

  it.each(["active", "replaced", "wrong seller", "wrong price", "wrong NFT", "wrong expiry", "expired", "foreign market"])("checks an unindexed Polygon order before removal (%s)", async (which) => {
    const wallet = fakeWallet();
    const market = "0x02080031b45a3c67d338dd4a2cc309d28756a160";
    const id = `0x${"ab".repeat(32)}`;
    const amount = MANA(6);
    const expiresAt = which === "expired" ? "1" : "1600000000000";
    const legacyOrder = { marketplaceAddress: which === "foreign market" ? BOOK.collection : market, orderId: id, price: amount, expiresAt };
    let reads = 0;
    takes({ id, owner: wallet.address, marketplaceAddress: market, contractAddress: BOOK.collection, tokenId: "105313", price: amount, expiresAt: Number(expiresAt) });
    setChain({ contracts: {
      [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
      [BOOK.collection]: { abi: ERC721_ABI, answer: () => true },
      [market]: { abi: LEGACY_MARKETPLACE_ABI, answer: (fn, args) => {
        expect(fn).toBe("orderByAssetId");
        expect(args[1]).toBe(105313n);
        reads++;
        return [
          (which === "replaced" && reads > 1) || relayed.length ? `0x${"cd".repeat(32)}` : id,
          which === "wrong seller" ? BOOK.reseller : wallet.address,
          which === "wrong NFT" ? BOOK.reseller : BOOK.collection,
          which === "wrong price" ? 1n : BigInt(amount),
          which === "wrong expiry" ? BigInt(expiresAt) + 1n : BigInt(expiresAt),
        ];
      } },
    } });
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), boots(wallet), {
      method: "POST", path: /^\/v1\/trades$/, reply: () => ({ status: 409, body: { ok: false, code: "legacy_order_open", legacyOrder, message: "refused" } }),
    }] });
    await sell("5");
    if (which === "foreign market") {
      expect(await dialog().findByRole("alert")).toHaveTextContent("still has an on-chain listing");
      expect(dialog().queryByRole("button", { name: "Manage listings" })).toBeNull();
      expect([reads, wallet.sent.length]).toEqual([0, 0]);
      return;
    }
    fireEvent.click(await dialog().findByRole("button", { name: "Manage listings" }));
    if (which !== "active" && which !== "replaced") {
      expect(await screen.findByTestId("shop-remove-blocked")).toBeInTheDocument();
      expect(wallet.sent).toHaveLength(0);
      return;
    }
    const confirmation = await screen.findByTestId("shop-remove-confirm");
    expect(confirmation).toHaveTextContent("Earlier on-chain listing");
    expect(confirmation).not.toHaveTextContent(/Expires|0x0208/);
    fireEvent.click(within(confirmation).getByRole("button", { name: "Remove listing" }));
    if (which === "replaced") {
      expect(await within(screen.getByTestId("shop-remove")).findByRole("alert")).toHaveTextContent("This listing is already gone.");
      expect(reads).toBeGreaterThan(1);
      expect(wallet.sent).toHaveLength(0);
      return;
    }
    expect(await screen.findByTestId("shop-remove-done")).toBeInTheDocument();
    const call = relayedOrderCalls()[0]!;
    const domain = (wallet.signed.at(-1) as { domain: { verifyingContract: string } }).domain;
    expect([wallet.sent.length, relayed.length, call.functionName, call.args![1]]).toEqual([0, 1, "cancelOrder", 105313n]);
    expect(domain.verifyingContract.toLowerCase()).toBe(market);
  });

  it.each<[number, string | undefined, string | RegExp, string?]>([
    [409, "legacy_order_open", "This item still has an on-chain listing."],
    [503, "order_lookup_unavailable", "Try again in a minute"],
    [400, undefined, "That date is too far ahead. Choose an earlier one, or check the date and time on this device.", "the trade must expire within 730 days"],
  ])("a %i %s refuses publication without retrying the signed listing", async (status, code, advice, message = "refused") => {
    const wallet = fakeWallet();
    const reply = vi.fn(() => ({ status, body: { ok: false, code, message } }));
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), boots(wallet), { method: "POST", path: /^\/v1\/trades$/, reply }] });
    await sell("5");
    const alert = await dialog().findByRole("alert");
    expect(alert).toHaveTextContent(advice);
    expect(alert).not.toHaveTextContent("The earlier listing was removed.");
    const retry = dialog().queryByRole("button", { name: "Try again" });
    if (status === 409) expect(retry).toBeNull();
    else expect(retry).toBeEnabled();
    expect(dialog().getByRole("button", { name: "Cancel" })).toBeEnabled();
    expect(alert).toHaveTextContent("Nothing was listed.");
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it.each<[string, number, unknown, boolean]>([
    ["the Shop refuses it", 400, { ok: false, message: "User rejected the request." }, true],
    ["a gateway times out", 408, "timeout", false],
    ["a gateway refuses it", 403, "<html>forbidden</html>", false],
    ["the Shop already holds it", 409, { ok: false, message: "a trade with this signature already exists" }, false],
    ["the Shop doesn't answer", 503, { ok: false, message: "retry later" }, false],
  ])("a signed listing, when %s, is offered again only if it surely wasn't published", async (_when, status, body, retry) => {
    const wallet = fakeWallet();
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [book(), boots(wallet), { method: "POST", path: /^\/v1\/trades$/, reply: () => ({ status, body }) }] });
    // On a 409 the same signed listing is posted again for a while, as the index clears the earlier one.
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    await sell("5");
    if (status === 409) await act(() => vi.advanceTimersByTimeAsync(60_000));
    if (retry) {
      expect(await dialog().findByRole("alert")).toHaveTextContent("The Shop didn't accept the listing. Nothing was listed.");
      expect(dialog().getByRole("button", { name: "Try again" })).toBeEnabled();
    } else {
      expect(await screen.findByTestId("shop-sell-unknown")).toHaveTextContent("You signed the listing of Cyber Boots, and we couldn't tell whether it was published.");
      expect(dialog().queryByRole("button", { name: /try again|sell/i })).toBeNull();
    }
  });

  it("strangers get no form; web2 sessions and a node without resales never reach the page (market/access.tsx)", async () => {
    const wallet = fakeWallet();
    const view = mountShop({ path: `/shop/token/${BOOK.collection}/105313/sell`, who: "web3", wallet, routes: [nfts(nftRow({ tokenId: "105313", name: "x", owner: BOOK.reseller }))] });
    expect(await screen.findByTestId("shop-sell-blocked")).toHaveTextContent("You don't own x, so you can't sell it.");
    view.unmount();
    const web2 = mountShop({ path: `/shop/token/${BOOK.collection}/105313/sell`, who: "web2", wallet, routes: [nfts(nftRow({ tokenId: "105313", name: "x", owner: wallet.address }))] });
    await waitFor(() => expect(web2.router.state.location.pathname).toBe("/shop/overview"));
    web2.unmount();
    setShopCapabilities({ secondarySales: false });
    const off = mountShop({ path: `/shop/token/${BOOK.collection}/105313/sell`, who: "web3", wallet, routes: [nfts(nftRow({ tokenId: "105313", name: "x", owner: wallet.address }))] });
    await waitFor(() => expect(off.router.state.location.pathname).toBe("/shop/overview"));
  });
});

describe("Remove from sale", () => {
  const page = (tokenId: string) => `/shop/token/${BOOK.collection}/${tokenId}/cancel`;
  const listing = async (wallet: ReturnType<typeof fakeWallet>) => {
    const old = await createManaListing({ review: reviewAttempt(), provider: wallet, nft: { contractAddress: BOOK.collection, tokenId: "105312", chainId: CHAIN.POLYGON }, priceWei: BigInt(MANA(1)), expiresAtMs: Date.now() + 1000 });
    return [
      nfts(nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address, onSale: { price: MANA(1), tradeId: "old-1" } })),
      book(nftRow({ tokenId: "105312", owner: wallet.address, name: "Neon Jacket", onSale: { price: MANA(1), tradeId: "old-1" } })),
      { method: "GET", path: /^\/v1\/trades\/old-1$/, reply: () => ({ body: { ok: true, data: { ...old, id: "old-1", contract: MARKET } } }) },
    ];
  };
  // The token's page is under the dialog, with alerts and retries of its own.
  const dialog = () => within(screen.getByTestId("shop-remove"));
  const remove = async () => fireEvent.click(within(await screen.findByTestId("shop-remove-confirm")).getByRole("button", { name: "Remove listing" }));

  it.each([
    ["say that the wallet is on another account, and not that its owner said no", answersAsAnother, ANOTHER_ACCOUNT],
    ["say to unlock a wallet that names no account", locks, UNLOCK],
  ])("should %s", async (_what, answers, why) => {
    const wallet = fakeWallet();
    mountShop({ path: page("105312"), who: "web3", wallet, routes: await listing(wallet) });
    await screen.findByTestId("shop-remove-confirm");
    wallet.signed.length = 0;
    answers(wallet);
    await remove();
    expect(await dialog().findByRole("alert")).toHaveTextContent(why);
    expect(dialog().getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect([wallet.sent.length, wallet.signed.length, relayed.length]).toEqual([0, 0, 0]);
  });

  it.each(["503", "incomplete", "unknown market", "second read"])("can still remove the original signed listing when the book fails (%s)", async (which) => {
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    let reads = 0;
    const original = routes[1]!;
    routes[1] = {
      ...original,
      reply: (req) => {
        reads++;
        if (which === "second read" && reads === 1) return original.reply(req);
        if (which === "incomplete") return { body: { total: 1, data: [] } };
        if (which === "unknown market") {
          const row = nftRow({ tokenId: "105312", name: "Neon Jacket", owner: wallet.address, onSale: { price: MANA(1), tradeId: "old-1" } });
          return { body: { data: [{ ...row.order, marketplaceAddress: BOOK.reseller }], total: 1 } };
        }
        return { status: 503, body: { ok: false } };
      },
    };
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    const confirm = await screen.findByTestId("shop-remove-confirm");
    if (which !== "second read") expect(confirm).toHaveTextContent("We couldn't check your other listings. You can still remove this one.");
    expect(confirm).not.toHaveTextContent(/network fee/);
    await remove();
    expect(await screen.findByTestId("shop-remove-done")).toHaveTextContent("Check My items for any other listings of Neon Jacket once the marketplace updates.");
    expect([wallet.sent.length, relayed.length]).toEqual([0, 1]);
    expect(reads).toBe(which === "second read" ? 2 : 1);
  });

  async function recoverSignedRemoval(outcome: "pending" | "unknown") {
    const wallet = fakeWallet();
    const routes: FakeRoute[] = await listing(wallet);
    const token = nftRow({ tokenId: "105312", name: "Neon Jacket", owner: wallet.address, onSale: { price: MANA(1), tradeId: "old-1" } });
    const signed = { ...token.order!, marketplaceAddress: MARKET };
    const other = { ...signed, tradeId: null, id: "other", marketplaceAddress: LEGACY_MARKETPLACE[CHAIN.POLYGON]!.address };
    let orders: (typeof signed | typeof other)[] | undefined;
    routes[1] = { ...routes[1]!, reply: () => orders
      ? { body: { data: orders, total: orders.length } }
      : { status: 503, body: { ok: false } } };
    if (outcome === "pending") pendingRemoval();
    else {
      relayOk = false;
      refusal = () => Promise.reject(new TypeError("no response"));
    }
    const { client } = mountShop({ path: page("105312"), who: "web3", wallet, routes });
    expect(await screen.findByTestId("shop-remove-confirm")).toHaveTextContent("You can still remove this one.");
    await remove();
    await screen.findByTestId(`shop-remove-${outcome}`);
    const signatures = wallet.signed.length;
    return {
      signed, other,
      refresh: async (rows: NonNullable<typeof orders>) => {
        orders = rows;
        await act(() => client.invalidateQueries({ queryKey: ["private", wallet.address.toLowerCase(), "shop", "seller-listings"] }));
      },
      checkSends: () => expect([wallet.signed.length, relayed.length, wallet.sent.length]).toEqual([signatures, 1, 0]),
    };
  }

  const removalInProgress = "A request to remove this listing may still be in progress. Check My items before trying again.";

  it.each([
    ["an empty list", false],
    ["a different order", true],
  ] as const)("keeps watching the pending signed removal when the list returns with %s", async (_result, hasOther) => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const { refresh, other, checkSends } = await recoverSignedRemoval("pending");
    await refresh(hasOther ? [other] : []);
    const blocked = await screen.findByTestId("shop-remove-blocked");
    expect(blocked).toHaveTextContent(removalInProgress);
    expect(blocked).not.toHaveTextContent(/no longer active|network rejected/);
    expect(within(blocked).getAllByRole("button").map((button) => button.textContent)).toEqual(["Close"]);
    expect(dialog().getByRole("link", { name: "View transaction" })).toHaveAttribute("href", expect.stringContaining("e".repeat(64)));
    expect(dialog().queryByText(/This listing was removed/)).toBeNull();
    setChain();
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(screen.getByTestId("shop-remove-blocked")).toHaveTextContent("This listing was removed.");
    checkSends();
  });

  it("never substitutes a different order when the list returns after an unanswered signed removal", async () => {
    const { refresh, other, checkSends } = await recoverSignedRemoval("unknown");
    await refresh([other]);
    const blocked = await screen.findByTestId("shop-remove-blocked");
    expect(blocked).toHaveTextContent(removalInProgress);
    expect(blocked).not.toHaveTextContent("no longer active");
    expect(within(blocked).queryByRole("link", { name: "View transaction" })).toBeNull();
    expect(within(blocked).getAllByRole("button").map((button) => button.textContent)).toEqual(["Close"]);
    expect(Object.values(localStorage).some((raw) => raw.includes('"status":"unknown"'))).toBe(true);
    checkSends();
  });

  it("offers a fresh choice when the list returns with the unanswered signed removal and another order", async () => {
    const { refresh, signed, other, checkSends } = await recoverSignedRemoval("unknown");
    await refresh([other, signed]);
    const blocked = within(await screen.findByTestId("shop-remove-blocked"));
    expect(blocked.getByRole("radio", { name: /Signed listing/ })).toBeChecked();
    expect(blocked.queryByRole("button", { name: "Try again" })).toBeNull();
    fireEvent.click(blocked.getByRole("radio", { name: /On-chain listing/ }));
    const confirm = within(await screen.findByTestId("shop-remove-confirm"));
    expect(confirm.getByRole("radio", { name: /On-chain listing/ })).toBeChecked();
    expect(confirm.getByRole("button", { name: "Remove listing" })).toBeEnabled();
    checkSends();
  });

  it("reports a late revert when the list returns with several listings during a pending signed removal", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const { refresh, signed, other, checkSends } = await recoverSignedRemoval("pending");
    await refresh([signed, other]);
    const blocked = within(await screen.findByTestId("shop-remove-blocked"));
    expect(blocked.getByRole("radio", { name: /Signed listing/ })).toBeChecked();
    expect(blocked.getByRole("link", { name: "View transaction" })).toBeVisible();
    setChain({ reverted: new Set(["0x" + "e".repeat(64)]) });
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(screen.getByTestId("shop-remove")).toHaveTextContent("The network rejected it.");
    checkSends();
  });

  it("sends nothing if the signed listing disappears while the book is down", async () => {
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    routes[1] = { ...routes[1]!, reply: () => ({ status: 503, body: { ok: false } }) };
    routes[2] = { ...routes[2]!, reply: () => ({ status: 404, body: { ok: false } }) };
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await remove();
    expect(await dialog().findByRole("alert")).toHaveTextContent("already gone");
    expect([wallet.sent.length, relayed.length]).toEqual([0, 0]);
  });

  it("refuses a signed listing whose order row names another supported marketplace", async () => {
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    const row = nftRow({ tokenId: "105312", name: "Neon Jacket", owner: wallet.address, onSale: { price: MANA(1), tradeId: "old-1" } });
    routes[1] = { ...routes[1]!, reply: () => ({ body: { total: 1, data: [{ ...row.order, marketplaceAddress: deployedOffChainMarketplaces(CHAIN.POLYGON).find((market) => market.address !== MARKET)!.address }] } }) };
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await remove();
    expect(await dialog().findByRole("alert")).toHaveTextContent("already gone");
    expect([wallet.sent.length, relayed.length]).toEqual([0, 0]);
  });

  it("takes a Polygon listing off sale with no network fee, over the token's page", async () => {
    const wallet = fakeWallet();
    const m = mountShop({ path: page("105312"), who: "web3", wallet, routes: await listing(wallet) });
    expect(await screen.findByRole("dialog", { name: /^Remove listing/ })).toBeInTheDocument();
    const confirm = await screen.findByTestId("shop-remove-confirm");
    expect(confirm).toHaveTextContent("Remove this listing for Neon Jacket?");
    expect(confirm).not.toHaveTextContent(/network fee/);
    await remove();
    const done = await screen.findByTestId("shop-remove-done");
    expect(done).toHaveTextContent("Check My items for any other listings of Neon Jacket once the marketplace updates.");
    expect(wallet.sent).toHaveLength(0);
    expect(decodeFunctionData({ abi: MARKETPLACE_ABI, data: decodeFunctionData({ abi: MARKETPLACE_ABI, data: relayed[0]! }).args![1] as Hex }).functionName).toBe("cancelSignature");
    fireEvent.click(within(done).getByRole("button", { name: "Go to my items" }));
    await waitFor(() => expect(m.router.state.location.pathname).toBe("/shop/my-items"));
  });

  it("says that it waits for the wallet, and then that the listing is being removed", async () => {
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    let sign: (() => void) | null = null;
    const ask = wallet.request.bind(wallet);
    wallet.request = async (request: { method: string; params?: unknown }) => {
      if (request.method === "eth_signTypedData_v4") await new Promise<void>((done) => (sign = done));
      return ask(request as never);
    };
    let relay: (() => void) | null = null;
    const answer = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (init?.method === "POST" && String(url).includes("transactions")) await new Promise<void>((done) => (relay = done));
      return answer(url, init);
    }) as typeof fetch;
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await remove();
    expect(dialog().getByRole("progressbar", { name: "Confirm the cancellation in your wallet…" })).toBeInTheDocument();
    await waitFor(() => expect(sign).not.toBeNull());
    sign!();
    expect(await dialog().findByRole("progressbar", { name: "Removing the listing…" })).toBeInTheDocument();
    await waitFor(() => expect(relay).not.toBeNull());
    relay!();
    expect(await screen.findByTestId("shop-remove-done")).toBeInTheDocument();
  });

  it("asks before paying the network fee when the free cancellation fails, then cancels from that click", async () => {
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    relayOk = false;
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await remove();
    const failed = await screen.findByTestId("shop-gasless-failed");
    expect(within(failed).getByRole("alert")).toHaveTextContent("The cancellation with no network fee isn't available right now, and nothing was sent.");
    expect(wallet.sent).toHaveLength(0);
    await payTheFee(failed);
    expect(await screen.findByTestId("shop-remove-done")).toBeInTheDocument();
    expect(decodeFunctionData({ abi: MARKETPLACE_ABI, data: wallet.sent[0]!.data }).functionName).toBe("cancelSignature");
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["no answer", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a refusal that reads as the owner's", () => new Response(JSON.stringify({ ok: false, message: "User rejected the request.", error: "relay_unknown" }), { status: 503 })],
    ["a refusal that doesn't say that nothing was sent", () => new Response(JSON.stringify({ ok: false, message: "relay down", error: "relay_unknown" }), { status: 503 })],
  ])("after %s from the relay it can't tell whether the listing was taken down, and offers My items, never a retry", async (_what, answer) => {
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    relayOk = false;
    refusal = answer;
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await remove();
    const unknown = await screen.findByTestId("shop-remove-unknown");
    expect(unknown).toHaveTextContent("We couldn't tell whether the listing of Neon Jacket was taken down. Check My items before you try again.");
    expect(screen.getByRole("dialog", { name: /^Check your listing/ })).toBeInTheDocument();
    expect(within(unknown).getAllByRole("button").map((button) => button.textContent)).toEqual(["Close", "Go to my items"]);
    expect(wallet.sent).toHaveLength(0);
  });

  it.each(["cancel", "sell"])("remembers a lost cancellation answer on reopening %s", async (action) => {
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    relayOk = false;
    refusal = () => Promise.reject(new TypeError("no response"));
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await remove();
    expect(await screen.findByTestId("shop-remove-unknown")).toBeInTheDocument();
    cleanup();
    mountShop({ path: page("105312").replace("/cancel", "/" + action), who: "web3", wallet, routes });
    const hold = await screen.findByTestId(action === "sell" ? "shop-sell-blocked" : "shop-remove-blocked");
    expect(await within(hold).findByRole("button", { name: action === "sell" ? "Manage listings" : "Try again" })).toBeEnabled();
    if (action === "sell") {
      // Its currency isn't known until the signed listing is read.
      expect(screen.getByTestId("shop-sell-blocked")).toHaveTextContent("Checking price…");
      await waitFor(() => expect(screen.getByTestId("shop-sell-blocked")).toHaveTextContent("1 MANA"));
    }
    expect(screen.queryByRole("button", { name: /Remove listing|Continue/ })).toBeNull();
    expect([relayed.length, wallet.sent.length]).toEqual([1, 0]);
  });

  it("asks a wallet for no fee when the relay says that removing the listing would fail", async () => {
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    relayOk = false;
    refusal = () => new Response(JSON.stringify({ ok: false, code: "invalid_transaction", message: "reverted", not_sent: true }), { status: 400 });
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await remove();
    expect(await dialog().findByRole("alert")).toHaveTextContent("The network rejected it. Neon Jacket may have been sold or taken off sale already.");
    expect(screen.queryByTestId("shop-gasless-failed")).toBeNull();
    expect([relayed.length, wallet.sent.length]).toEqual([1, 0]);
  });

  it.each(["pay", "decline", "rejected", "offline before paying", "still possible"])("shows the outcome of an explicit removal retry (%s)", async (result) => {
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    relayOk = false;
    const unavailable = refusal;
    refusal = () => Promise.reject(new TypeError("no response"));
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await remove();
    await screen.findByTestId("shop-remove-unknown");
    cleanup();
    // The first request can't run any more, unless its nonce is still the next one.
    if (result !== "still possible") setChain({}, () => 1n);
    refusal = result === "rejected"
      ? () => new Response(JSON.stringify({ ok: false, code: "invalid_transaction", message: "reverted", not_sent: true }), { status: 400 })
      : unavailable;
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    fireEvent.click(await within(await screen.findByTestId("shop-remove-blocked")).findByRole("button", { name: "Try again" }));
    await remove();
    if (result !== "still possible") {
      // This press only finds that out: it sends nothing, and the next one starts from what is on sale now.
      expect(await dialog().findByRole("alert")).toHaveTextContent("We couldn't confirm the removal. An earlier request for this has finished, so nothing new was sent. Check My items to see if it's still for sale.");
      expect(relayed).toHaveLength(1);
      fireEvent.click(dialog().getByRole("button", { name: "Try again" }));
      await remove();
    }
    if (result === "rejected") {
      expect(await dialog().findByRole("alert")).toHaveTextContent("The network rejected it.");
      expect(wallet.sent).toHaveLength(0);
      return;
    }
    if (result === "still possible") {
      expect(await screen.findByTestId("shop-remove-unknown")).toHaveTextContent("We couldn't tell whether the listing of Neon Jacket was taken down.");
      expect(screen.queryByRole("button", { name: "Pay the fee yourself" })).toBeNull();
      expect(wallet.sent).toHaveLength(0);
      return;
    }
    const fee = await screen.findByTestId("shop-gasless-failed");
    expect(fee).toHaveTextContent("This request couldn't be sent without a network fee.");
    if (result === "offline before paying") setChain({ contracts: {} });
    if (result === "decline") wallet.failNext("eth_sendTransaction", Object.assign(new Error("user rejected"), { code: 4001 }));
    await payTheFee(fee);
    if (result === "decline" || result === "offline before paying") {
      await waitFor(() => expect(screen.queryByTestId("shop-gasless-failed")).toBeNull());
      const error = await dialog().findByRole("alert");
      if (result === "offline before paying") expect(error).not.toHaveTextContent("You cancelled");
      expect(error).toHaveTextContent("Check My items to see if it's still for sale.");
      expect(error).not.toHaveTextContent("Neon Jacket is still for sale.");
      expect(wallet.sent).toHaveLength(0);
    } else {
      await screen.findByTestId("shop-remove-done");
      expect(wallet.sent).toHaveLength(1);
      expect(Object.values(localStorage).some((raw) => raw.includes('"status":"confirmed"'))).toBe(true);
    }
  });

  it("retries a lost relay only after a fresh review and at the same nonce", async () => {
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    relayOk = false;
    refusal = () => Promise.reject(new TypeError("no response"));
    setChain({}, () => 9n);
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await remove();
    await screen.findByTestId("shop-remove-unknown");
    expect(Object.values(localStorage).some((raw) => raw.includes('"nonce":"9"'))).toBe(true);
    cleanup();
    relayOk = true;
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    fireEvent.click(await within(await screen.findByTestId("shop-remove-blocked")).findByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("shop-remove-confirm")).toBeInTheDocument();
    expect(relayed).toHaveLength(1);
    await remove();
    await waitFor(() => expect(relayed).toHaveLength(2));
    expect(relayed[1]).toEqual(relayed[0]);
    expect(wallet.sent).toHaveLength(0);
  });

  it("keeps an unanswered removal until the marketplace reports the cancelled signature", async () => {
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    relayOk = false;
    refusal = () => Promise.reject(new TypeError("no response"));
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await remove();
    await screen.findByTestId("shop-remove-unknown");
    cleanup();
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    setChain({ contracts: {} });
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    const blocked = await screen.findByTestId("shop-remove-blocked");
    expect(await within(blocked).findByRole("button", { name: "Try again" })).toBeEnabled();
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(blocked).toHaveTextContent("earlier request");
    setChain({ contracts: { [MARKET]: { abi: signedMarket, answer: () => true } } });
    await act(() => vi.advanceTimersByTimeAsync(5000));
    await waitFor(() => expect(blocked).toHaveTextContent("This listing was removed."));
    expect([relayed.length, wallet.sent.length]).toEqual([1, 0]);
  });

  it.each(["stale book", "unavailable book", "different trade"])("checks the signed listing before retrying (%s)", async (which) => {
    const wallet = fakeWallet();
    const routes: FakeRoute[] = await listing(wallet);
    relayOk = false;
    refusal = () => Promise.reject(new TypeError("no response"));
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await remove();
    await screen.findByTestId("shop-remove-unknown");
    cleanup();
    const signed = wallet.signed.length;
    if (which === "unavailable book") routes[1] = { ...routes[1]!, reply: () => ({ status: 503, body: { ok: false } }) };
    routes[2] = {
      ...routes[2]!,
      reply: () => which === "different trade" ? { body: { ok: true, data: { id: "another" } } } : { status: 404, body: { ok: false } },
    };
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    const blocked = await screen.findByTestId("shop-remove-blocked");
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(blocked).toHaveTextContent("earlier request");
    fireEvent.click(await within(blocked).findByRole("button", { name: "Try again" }));
    await remove();
    if (which === "different trade") {
      expect(await dialog().findByRole("alert")).toHaveTextContent("Check My items to see if it's still for sale.");
      expect(dialog().getByRole("button", { name: "Try again" })).toBeVisible();
    } else {
      expect(await screen.findByTestId("shop-remove-blocked")).toHaveTextContent("This listing is no longer active. Check My items to see if you still have the item.");
      expect(dialog().queryByText(/Oops|couldn't confirm/)).toBeNull();
      expect(dialog().queryByRole("button", { name: "Try again" })).toBeNull();
    }
    expect([wallet.signed.length, relayed.length, wallet.sent.length]).toEqual([signed, 1, 0]);
  });

  it.each(["all failed", "one failed", "one confirmed"])("checks every signature before retrying (%s)", async (result) => {
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    relayOk = false;
    refusal = () => Promise.reject(new TypeError("no response"));
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await remove();
    await screen.findByTestId("shop-remove-unknown");
    cleanup();
    const signed = wallet.signed.length;
    let reads = 0;
    setChain({ contracts: { [MARKET]: { abi: signedMarket, answer: (fn) => {
      if (fn !== "cancelledSignatures") return 0n;
      if (++reads === 1 || result === "all failed") throw new Error("offline");
      return result === "one confirmed";
    } } } });
    relayOk = true;
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    fireEvent.click(await within(await screen.findByTestId("shop-remove-blocked")).findByRole("button", { name: "Try again" }));
    await remove();

    if (result === "one confirmed") expect(await screen.findByTestId("shop-remove-blocked")).toHaveTextContent("This listing was removed.");
    else {
      const alert = await dialog().findByRole("alert");
      expect(alert).toHaveTextContent("We couldn't confirm the removal. Check My items to see if it's still for sale.");
      expect(alert).not.toHaveTextContent("You cancelled");
    }
    expect(reads).toBeGreaterThan(1);
    expect([wallet.signed.length, relayed.length, wallet.sent.length]).toEqual([signed, 1, 0]);
  });

  it.each(["first", "replacement", "before retry", "poll wins", "poll wins on replacement", "another tab"])("handles a late removal outcome (%s)", async (which) => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const wallet = fakeWallet();
    const routes: FakeRoute[] = await listing(wallet);
    const open = () => mountShop({ path: page("105312"), who: "web3", wallet, routes });
    const replacement = which === "replacement" || which === "poll wins on replacement" || which === "another tab";
    if (replacement) {
      relayOk = false;
      refusal = () => Promise.reject(new TypeError("no response"));
      open();
      await remove();
      await screen.findByTestId("shop-remove-unknown");
      cleanup();
      relayOk = true;
    }
    const hash = pendingRemoval();
    open();
    if (replacement) fireEvent.click(await within(await screen.findByTestId("shop-remove-blocked")).findByRole("button", { name: "Try again" }));
    await remove();
    await screen.findByTestId("shop-remove-pending");
    if (which === "another tab") {
      const key = Object.keys(localStorage).find((key) => key.startsWith("dcl-shop-cancellation:"))!;
      const other = JSON.stringify({ status: "unknown", attempt: "other", repeated: true });
      act(() => {
        localStorage.setItem(key, other);
        window.dispatchEvent(new StorageEvent("storage", { key, newValue: other }));
      });
      const block = await screen.findByTestId("shop-remove-blocked");
      expect(await within(block).findByRole("button", { name: "Try again" })).toBeEnabled();
      expect(block).toHaveTextContent("earlier request");
      expect(block).not.toHaveTextContent("network rejected");
      expect(relayed).toHaveLength(2);
      return;
    }
    setChain({ reverted: new Set([hash]) });
    if (which === "before retry" || which.startsWith("poll wins")) {
      cleanup();
      const book = routes[1]!;
      let finish!: () => void;
      const ready = new Promise<void>((resolve) => { finish = resolve; });
      let delay = false;
      routes[1] = { ...book, reply: async (req) => {
        if (delay) await ready;
        return book.reply(req);
      } };
      open();
      fireEvent.click(await within(await screen.findByTestId("shop-remove-blocked")).findByRole("button", { name: "Try again" }));
      delay = which.startsWith("poll wins");
      await remove();
      if (delay) await act(() => vi.advanceTimersByTimeAsync(5000));
      await act(async () => { finish(); });
    } else await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(screen.getByTestId("shop-remove").textContent).toContain("The network rejected it.");
    expect(dialog().queryByRole("link", { name: "View transaction" })).toBeNull();
    expect(dialog().getByRole("button", { name: "Try again" })).toBeEnabled();
    if (replacement) {
      expect(screen.getByTestId("shop-remove")).toHaveTextContent("Your last try didn't remove the listing.");
      expect(screen.getByTestId("shop-remove")).toHaveTextContent("earlier request");
    }
    expect([relayed.length, wallet.sent.length]).toEqual([replacement ? 2 : 1, 0]);
  });

  it.each(["confirmed", "reverted", "before retry", "while open"])("recovers a pending removal without another send (%s)", async (result) => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    const hash = pendingRemoval();
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await remove();
    await screen.findByTestId("shop-remove-pending");
    setChain({ reverted: new Set(result === "reverted" ? [hash] : []) });
    if (result === "while open") {
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(await screen.findByTestId("shop-remove-blocked")).toHaveTextContent("This listing was removed.");
      expect(relayed).toHaveLength(1);
      return;
    }
    cleanup();
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    const held = await screen.findByTestId("shop-remove-blocked");
    expect(await within(held).findByRole("button", { name: "Try again" })).toBeEnabled();
    expect(held).toHaveTextContent("The network hasn't confirmed the earlier request to remove this listing.");
    expect(within(held).getByRole("button", { name: "Close" })).toBeEnabled();
    expect(within(held).getByRole("link", { name: "View transaction" })).toHaveAttribute("href", expect.stringContaining(hash));
    if (result === "before retry") {
      fireEvent.click(within(held).getByRole("button", { name: "Try again" }));
      await remove();
    } else await act(() => vi.advanceTimersByTimeAsync(5000));
    if (result === "reverted") expect(await screen.findByTestId("shop-remove-confirm")).toBeInTheDocument();
    else expect(await screen.findByTestId("shop-remove-blocked")).toHaveTextContent("This listing was removed.");
    expect([relayed.length, wallet.sent.length]).toEqual([1, 0]);
  });

  it("shows a throttled cancellation as unknown without offering to pay", async () => {
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    relayOk = false;
    refusal = () => new Response(JSON.stringify({ ok: false, code: "rate_limited" }), { status: 429 });
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await remove();
    const unknown = await screen.findByTestId("shop-remove-unknown");
    expect(unknown).toHaveTextContent("Too many fee-free requests");
    expect(within(unknown).getAllByRole("button").map((button) => button.textContent)).toEqual(["Close", "Go to my items"]);
    expect(wallet.sent).toHaveLength(0);
  });

  it("never offers to pay for a cancellation that the network rejected: the listing may be gone already", async () => {
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    setChain({ reverted: { has: () => true } as unknown as Set<string> });
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await remove();
    expect(await dialog().findByRole("alert")).toHaveTextContent("The network rejected it. Neon Jacket may have been sold or taken off sale already.");
    expect(dialog().queryByRole("button", { name: /fee/i })).toBeNull();
    expect([relayed.length, wallet.sent.length]).toEqual([1, 0]);
  });

  it("a failure before the relay was asked is a failure to try again, not a fee to pay", async () => {
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    setChain({}, () => {
      throw new Error("the node is down");
    });
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await remove();
    expect((await dialog().findByRole("alert")).textContent).toBe("The listing wasn't removed. Try again in a moment.");
    expect(screen.queryByTestId("shop-gasless-failed")).toBeNull();
    expect(dialog().getByRole("button", { name: "Try again" })).toBeEnabled();
    expect([relayed.length, wallet.signed.length]).toEqual([0, 1]);
  });

  it("a wallet that declines leaves the item for sale, and can be asked again", async () => {
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    mountShop({ path: page("105312"), who: "web3", wallet, routes });
    wallet.failNext("eth_signTypedData_v4", Object.assign(new Error("User rejected the request."), { code: 4001 }));
    await remove();
    expect(await dialog().findByRole("alert")).toHaveTextContent("The listing wasn't removed. The request was cancelled.");
    fireEvent.click(dialog().getByRole("button", { name: "Try again" }));
    await remove();
    expect(await screen.findByTestId("shop-remove-done")).toBeInTheDocument();
  });

  const legacy = (wallet: ReturnType<typeof fakeWallet>) => {
    const token = nftRow({ tokenId: "105313", name: "Cyber Boots", owner: wallet.address, onSale: { price: MANA(1) } });
    token.order!.tradeId = null;
    token.order!.id = `0x${"c2".repeat(32)}`;
    return token;
  };
  const order = (wallet: ReturnType<typeof fakeWallet>) => ({ status: "open", id: legacy(wallet).order!.id, contractAddress: BOOK.collection, tokenId: "105313", chainId: CHAIN.POLYGON, owner: wallet.address, marketplaceAddress: LEGACY_MARKETPLACE[CHAIN.POLYGON]!.address, price: MANA(1), expiresAt: FIXTURE_NOW + 30 * 86_400_000 });

  it.each<[string, object, string?]>([
    ["is another token's", { tokenId: "999" }],
    ["took the place of the one on screen", { id: "replacement", price: MANA(100) }],
    ["can't be told from another", { id: "" }, ""],
  ])("never cancels an order that %s", async (_what, over, shown) => {
    const wallet = fakeWallet();
    const token = legacy(wallet);
    if (shown !== undefined) token.order!.id = shown;
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [nfts(token), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [{ ...order(wallet), ...over }], total: 1 } }) }] });
    expect(await screen.findByTestId("shop-remove-blocked")).toBeInTheDocument();
    expect(screen.queryByTestId("shop-remove-done")).toBeNull();
    expect([wallet.sent.length, wallet.signed.length, relayed.length]).toEqual([0, 0, 0]);
  });

  function overlapping(wallet: ReturnType<typeof fakeWallet>, price: number) {
    const row = legacy(wallet);
    const previous = { ...row.order!, ...order(wallet) };
    takes(previous);
    const signed = { ...previous, id: "sale-b", tradeId: "sale-b", marketplaceAddress: MARKET, price: MANA(price) };
    return { row, previous, signed };
  }

  it.each<[string, string, (wallet: ReturnType<typeof fakeWallet>) => void]>([
    ["the network hasn't confirmed", "hasn't confirmed it yet", () => void pendingRemoval()],
    ["may have gone out", "We couldn't tell", lostRelay],
    ["the network rejected", "The network rejected it.", () => setChain({ reverted: new Set(["0x" + "e".repeat(64)]) })],
    ["the wallet declined", "The request was cancelled.", (wallet) => wallet.failNext("eth_signTypedData_v4", Object.assign(new Error("User rejected the request."), { code: 4001 }))],
  ])("keeps an offer waiting for an on-chain listing whose removal %s", async (_what, said, set) => {
    const wallet = fakeWallet();
    const { row, previous } = overlapping(wallet, 2);
    set(wallet);
    const { client, host } = mountShop({ path: page("105313"), who: "web3", wallet, routes: [nfts(row), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [previous], total: 1 } }) }] });
    await remove();
    await waitFor(() => expect(screen.getByTestId("shop-remove")).toHaveTextContent(said));
    const asked = [wallet.sent.length, wallet.signed.length, relayed.length];
    openOffer(row, { client, host });
    const offer = within(await screen.findByTestId("shop-accept-blocked"));
    expect(offer.getByText(/is on sale/)).toHaveTextContent("Cyber Boots is on sale. Remove the listing to accept this offer.");
    expect(offer.getByRole("button", { name: "Remove listing" })).toBeInTheDocument();
    expect([wallet.sent.length, wallet.signed.length, relayed.length]).toEqual(asked);
  });

  it.each(["removed", "replaced", "reverted", "unknown"])("follows the submitted removal when the only row refreshes (%s)", async (result) => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const wallet = fakeWallet();
    const { row, previous } = overlapping(wallet, 2);
    let orders = [previous];
    const read = vi.fn(() => ({ body: { data: orders, total: orders.length } }));
    const unknown = result === "unknown";
    if (unknown) lostRelay();
    else pendingRemoval();
    const { client, host } = mountShop({ path: page("105313"), who: "web3", wallet, routes: [
      nfts(row), { method: "GET", path: /^\/v1\/orders$/, reply: read },
    ] });
    await remove();
    const waiting = unknown ? "shop-remove-unknown" : "shop-remove-pending";
    await screen.findByTestId(waiting);
    if (unknown) inBook = null;
    orders = result === "replaced" ? [{ ...previous, id: "replacement" }] : [];
    read.mockClear();
    await act(() => client.invalidateQueries({ queryKey: ["private", wallet.address.toLowerCase(), "shop", "seller-listings"] }));
    await act(() => vi.advanceTimersByTimeAsync(50));
    expect(read).toHaveBeenCalled();
    expect(screen.getByTestId(waiting)).toBeInTheDocument();

    const hash = "0x" + "e".repeat(64);
    setChain({ reverted: new Set(result === "reverted" ? [hash] : []), logs: () => [orderCancelledLog(previous.marketplaceAddress, previous.id, wallet.address, row.nft)] });
    await act(() => vi.advanceTimersByTimeAsync(5000));
    const expected = unknown ? "This listing is no longer active." : result === "reverted" ? "The network rejected it." : "This listing was removed.";
    expect(screen.getByTestId("shop-remove")).toHaveTextContent(expected);
    expect([wallet.sent.length, wallet.signed.length, relayed.length]).toEqual([0, 1, 1]);
    openOffer(row, { client, host });
    expect(await screen.findByTestId(result === "reverted" ? "shop-accept-blocked" : "shop-accept-confirm")).toBeInTheDocument();
  });

  async function missingSignedRetry() {
    const wallet = fakeWallet();
    const { row, previous, signed } = overlapping(wallet, 2);
    const trade = await createManaListing({ review: reviewAttempt(), provider: wallet, nft: { contractAddress: BOOK.collection, tokenId: "105313", chainId: 137 }, priceWei: BigInt(signed.price), expiresAtMs: Date.now() + 60_000 });
    let missing = false;
    let orders = [previous, signed];
    const routes: FakeRoute[] = [
      nfts(row),
      { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: orders, total: orders.length } }) },
      { method: "GET", path: /^\/v1\/trades\/sale-b$/, reply: () => missing ? { status: 404, body: { ok: false } } : { body: { ok: true, data: { ...trade, id: signed.tradeId, contract: MARKET } } } },
    ];
    relayOk = false;
    refusal = () => Promise.reject(new TypeError("no response"));
    const open = () => mountShop({ path: page("105313"), who: "web3", wallet, routes });
    open();
    fireEvent.click(await screen.findByRole("radio", { name: /Signed listing/ }));
    await remove();
    await screen.findByTestId("shop-remove-unknown");
    cleanup();
    const signatures = wallet.signed.length;
    const { client } = open();
    fireEvent.click(await screen.findByRole("radio", { name: /Signed listing/ }));
    fireEvent.click(await dialog().findByRole("button", { name: "Try again" }));
    missing = true;
    await remove();
    const inactive = await screen.findByTestId("shop-remove-blocked");
    expect(inactive).toHaveTextContent("This listing is no longer active.");
    expect(dialog().queryByRole("button", { name: "Try again" })).toBeNull();
    return { client, inactive, wallet, previous, signatures, replace: () => { orders = [{ ...previous, id: "replacement" }, signed]; } };
  }

  it("requires a fresh confirmation for another listing after a signed retry returns 404", async () => {
    const { inactive, wallet, previous, signatures } = await missingSignedRetry();
    fireEvent.click(within(inactive).getByRole("radio", { name: /On-chain listing/ }));
    const confirm = within(await screen.findByTestId("shop-remove-confirm"));
    expect(confirm.getByRole("radio", { name: /On-chain listing/ })).toBeChecked();
    expect(confirm.getByRole("button", { name: "Remove listing" })).toBeEnabled();
    expect([wallet.signed.length, relayed.length, wallet.sent.length]).toEqual([signatures, 1, 0]);
    relayOk = true;
    takes({ ...previous, owner: wallet.address });
    await remove();
    await screen.findByTestId("shop-remove-done");
    expect((wallet.signed.at(-1) as { domain: { verifyingContract: string } }).domain.verifyingContract.toLowerCase()).toEqual(previous.marketplaceAddress);
    expect([wallet.signed.length, relayed.length, wallet.sent.length]).toEqual([signatures + 1, 2, 0]);
  });

  it("hides the chooser when the original listing is replaced after a signed retry returns 404", async () => {
    const { client, inactive, wallet, signatures, replace } = await missingSignedRetry();
    expect(within(inactive).getAllByRole("radio")).toHaveLength(2);
    replace();
    await act(() => client.invalidateQueries({ queryKey: ["private", wallet.address.toLowerCase(), "shop", "seller-listings"] }));
    await waitFor(() => expect(dialog().queryAllByRole("radio").length).toBe(0));
    expect(within(screen.getByTestId("shop-remove-blocked")).getAllByRole("button").map((button) => button.textContent)).toEqual(["Close"]);
    expect([wallet.signed.length, relayed.length, wallet.sent.length]).toEqual([signatures, 1, 0]);
  });

  it("removes either listing from a wallet on another network without asking it to move", async () => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    const { row, previous, signed } = overlapping(wallet, 2);
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [
      nfts(row), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [previous, signed], total: 2 } }) },
    ] });
    fireEvent.click(await screen.findByRole("radio", { name: /On-chain listing/ }));
    expect(dialog().getByRole("button", { name: "Remove listing" })).toBeEnabled();
    fireEvent.click(dialog().getByRole("radio", { name: /Signed listing/ }));
    expect(dialog().getByRole("button", { name: "Remove listing" })).toBeEnabled();
    expect(dialog().getByRole("note")).toHaveTextContent("Only the selected listing will be removed. Other listings will stay active.");
    expect(screen.queryByTestId("token-dialog-switch")).toBeNull();
    expect([wallet.sent.length, relayed.length]).toEqual([0, 0]);
  });

  it("does not fall back to a signed selection when the original listing was on chain", async () => {
    const wallet = fakeWallet();
    const { row, previous, signed } = overlapping(wallet, 2);
    let fail = false;
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [
      nfts(row), { method: "GET", path: /^\/v1\/orders$/, reply: () => fail ? { status: 503, body: { ok: false } } : { body: { data: [previous, signed], total: 2 } } },
    ] });
    fireEvent.click(await screen.findByRole("radio", { name: /Signed listing/ }));
    fail = true;
    await remove();
    expect(await dialog().findByRole("alert")).toBeInTheDocument();
    expect([wallet.signed.length, wallet.sent.length, relayed.length]).toEqual([0, 0, 0]);
  });

  it.each(["original", "other"])("only allows the original signed listing when the book fails after selecting the %s signed listing", async (choice) => {
    const wallet = fakeWallet();
    const row = nftRow({ tokenId: "105313", name: "Cyber Boots", owner: wallet.address, onSale: { price: MANA(1), tradeId: "sale-a" } });
    const original = { ...row.order!, marketplaceAddress: MARKET };
    const other = { ...original, id: "sale-b", tradeId: "sale-b", price: MANA(2) };
    const nft = { contractAddress: BOOK.collection, tokenId: "105313", chainId: CHAIN.POLYGON };
    let reads = 0;
    const routes: FakeRoute[] = [
      nfts(row),
      { method: "GET", path: /^\/v1\/orders$/, reply: () => ++reads === 1 ? { body: { data: [original, other], total: 2 } } : { status: 503, body: { ok: false } } },
    ];
    for (const sale of [original, other]) {
      const trade = await createManaListing({ review: reviewAttempt(), provider: wallet, nft, priceWei: BigInt(sale.price), expiresAtMs: Date.now() + 60_000 });
      routes.push({ method: "GET", path: new RegExp(`^/v1/trades/${sale.tradeId}$`), reply: () => ({ body: { ok: true, data: { ...trade, id: sale.tradeId, contract: MARKET } } }) });
    }
    wallet.signed.length = 0;
    mountShop({ path: page("105313"), who: "web3", wallet, routes });
    const options = await screen.findAllByRole("radio", { name: /Signed listing/ });
    expect(options).toHaveLength(2);
    const selected = choice === "original" ? original : other;
    const radio = options.find((option) => option.getAttribute("value")?.endsWith(`:${selected.tradeId}`))!;
    fireEvent.click(radio);
    expect(radio).toBeChecked();
    expect(reads).toBe(1);
    await remove();
    if (choice === "original") {
      expect(await screen.findByTestId("shop-remove-done")).toHaveTextContent("Check My items");
      expect(relayed).toHaveLength(1);
    } else {
      expect(await dialog().findByRole("alert")).toBeInTheDocument();
      expect([wallet.signed.length, wallet.sent.length, relayed.length]).toEqual([0, 0, 0]);
    }
    expect(reads).toBeGreaterThan(1);
  });

  it("shows a confirmed receipt even if the next book read stalls", async () => {
    const wallet = fakeWallet();
    const { row, previous } = overlapping(wallet, 2);
    const { client } = mountShop({ path: page("105313"), who: "web3", wallet, routes: [
      nfts(row), { method: "GET", path: /^\/v1\/orders$/, reply: () => relayed.length ? new Promise<never>(() => {}) : { body: { data: [previous], total: 1 } } },
    ] });
    const key = ["owned-token", BOOK.collection, "105313"];
    client.setQueryData(key, { contractAddress: BOOK.collection, tokenId: "105313", isOnSale: true });
    await remove();
    expect(await screen.findByTestId("shop-remove-done")).toHaveTextContent("Check My items");
    expect(dialog().getByRole("link", { name: "View transaction" })).toBeInTheDocument();
    expect(client.getQueryData(key)).toMatchObject({ isOnSale: false });
  });

  it("does not offer or report a signed listing already removed on this page", async () => {
    const wallet = fakeWallet();
    const { row, previous, signed } = overlapping(wallet, 2);
    const { client } = mountShop({ path: page("105313"), who: "web3", wallet, routes: [
      nfts(row), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [previous, signed], total: 2 } }) },
    ] });
    markListingCancelled(client, signed.tradeId);
    expect(await screen.findByTestId("shop-remove-confirm")).not.toHaveTextContent("Signed listing");
    await remove();
    const done = await screen.findByTestId("shop-remove-done");
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(done).not.toHaveTextContent("Signed listing");
    expect(done).toHaveTextContent("Check My items");
    expect([wallet.sent.length, relayed.length]).toEqual([0, 1]);
  });

  it("does not ask another wallet account to cancel the verified order", async () => {
    const wallet = fakeWallet();
    const { row, previous } = overlapping(wallet, 2);
    const request = wallet.request.bind(wallet);
    let switched = false;
    wallet.request = (input) => switched && input.method === "eth_accounts" ? Promise.resolve([BOOK.reseller]) : request(input);
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [
      nfts(row), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [previous], total: 1 } }) },
    ] });
    await screen.findByTestId("shop-remove-confirm");
    switched = true;
    await remove();
    expect(await dialog().findByRole("alert")).toBeInTheDocument();
    expect([wallet.sent.length, wallet.signed.length, relayed.length]).toEqual([0, 0, 0]);
  });

  it("keeps a legacy order blocked while the book is unavailable", async () => {
    const wallet = fakeWallet();
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [
      nfts(legacy(wallet)), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ status: 503, body: { ok: false } }) },
    ] });
    expect(await screen.findByTestId("shop-remove-blocked")).toHaveTextContent("We couldn't verify your active listings.");
    expect([wallet.sent.length, relayed.length]).toEqual([0, 0]);
  });

  it.each([2, 1, 0.5])("removing the previous listing keeps the signed one at %s MANA visible", async (price) => {
    const wallet = fakeWallet();
    const { row, previous, signed } = overlapping(wallet, price);
    const orders: FakeRoute = {
      method: "GET",
      path: /^\/v1\/orders$/,
      reply: ({ url }) => {
        expect(url.searchParams.get("network")).toBe("MATIC");
        expect(url.searchParams.get("owner")).toBe(wallet.address.toLowerCase());
        const data = relayed.length ? [signed] : [previous, signed];
        return { body: { data, total: data.length } };
      },
    };
    const trade = await createManaListing({ review: reviewAttempt(), provider: wallet, nft: { contractAddress: BOOK.collection, tokenId: "105313", chainId: 137 }, priceWei: BigInt(signed.price), expiresAtMs: Date.now() + 60_000 });
    const details: FakeRoute = { method: "GET", path: /^\/v1\/trades\/sale-b$/, reply: () => ({ body: { ok: true, data: { ...trade, id: signed.tradeId, contract: MARKET } } }) };
    const { client } = mountShop({ path: page("105313"), who: "web3", wallet, routes: [nfts(row), orders, details] });
    const confirm = within(await screen.findByTestId("shop-remove-confirm"));
    expect(confirm.getByRole("button", { name: "Remove listing" })).toBeDisabled();
    fireEvent.click(confirm.getByRole("radio", { name: /On-chain listing/ }));
    await remove();
    const done = await screen.findByTestId("shop-remove-done");
    // The one removed no longer holds an offer back, whatever the index still says, and the other one does.
    expect([previous.id, signed.tradeId].map((id) => liveTradeId(client, id))).toEqual([undefined, signed.tradeId]);
    await waitFor(() => expect(done).toHaveTextContent("Cyber Boots is still for sale."));
    expect(done).toHaveTextContent("Signed listing");
    await waitFor(() => expect(done).toHaveTextContent(`${price} MANA`));
    expect(done).not.toHaveTextContent("On-chain listing");
    expect([wallet.sent.length, relayedOrderCalls().map((call) => call.functionName)]).toEqual([0, ["cancelOrder"]]);
  });

  it("can remove just the signed listing while the catalogue shows the earlier one", async () => {
    const wallet = fakeWallet();
    const { row, previous, signed } = overlapping(wallet, 2);
    const trade = await createManaListing({ review: reviewAttempt(), provider: wallet, nft: { contractAddress: BOOK.collection, tokenId: "105313", chainId: 137 }, priceWei: 2n * 10n ** 18n, expiresAtMs: Date.now() + 60_000 });
    const routes: FakeRoute[] = [
      nfts(row),
      { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: relayed.length ? { data: [previous], total: 1 } : { data: [previous, signed], total: 2 } }) },
      { method: "GET", path: /^\/v1\/trades\/sale-b$/, reply: () => ({ body: { ok: true, data: { ...trade, id: signed.tradeId, contract: MARKET } } }) },
    ];
    mountShop({ path: page("105313"), who: "web3", wallet, routes });
    fireEvent.click(await screen.findByRole("radio", { name: /Signed listing/ }));
    await remove();
    const done = await screen.findByTestId("shop-remove-done");
    await waitFor(() => expect(done).toHaveTextContent("On-chain listing"));
    expect(done).not.toHaveTextContent("Signed listing");
    expect([wallet.sent.length, relayed.length]).toEqual([0, 1]);
  });

  it("shows both listings instead of editing the catalogue price", async () => {
    const wallet = fakeWallet();
    const { row, previous, signed } = overlapping(wallet, 2);
    mountShop({ path: page("105313").replace("/cancel", "/sell"), who: "web3", wallet, routes: [
      nfts(row), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [previous, signed], total: 2 } }) },
    ] });
    const screenBody = await screen.findByTestId("shop-sell-blocked");
    expect(screenBody).toHaveTextContent("Signed listing");
    expect(screenBody).toHaveTextContent("On-chain listing");
    expect(screen.queryByRole("textbox", { name: "Price" })).toBeNull();
    fireEvent.click(within(screenBody).getByRole("button", { name: "Manage listings" }));
    expect(await screen.findAllByRole("radio")).toHaveLength(2);
    expect([wallet.sent.length, wallet.signed.length]).toEqual([0, 0]);
  });

  it("does not act on a listing that changed after selection", async () => {
    const wallet = fakeWallet();
    const { row, previous, signed } = overlapping(wallet, 2);
    let price = previous.price;
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [
      nfts(row), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [{ ...previous, price }, signed], total: 2 } }) },
    ] });
    fireEvent.click(await screen.findByRole("radio", { name: /On-chain listing/ }));
    price = MANA(3);
    await remove();
    expect(await dialog().findByRole("alert")).toHaveTextContent("already gone");
    expect([wallet.sent.length, wallet.signed.length, relayed.length]).toEqual([0, 0, 0]);
  });

  it("keeps the receipt and makes no claim about remaining listings when the index fails", async () => {
    const wallet = fakeWallet();
    const { row, previous } = overlapping(wallet, 2);
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [
      nfts(row), { method: "GET", path: /^\/v1\/orders$/, reply: () => relayed.length ? { status: 503, body: { ok: false } } : { body: { data: [previous], total: 1 } } },
    ] });
    await remove();
    const done = await screen.findByTestId("shop-remove-done");
    expect(done).toHaveTextContent("Check My items");
    expect(done).not.toHaveTextContent("no longer for sale");
    expect([wallet.sent.length, relayed.length]).toEqual([0, 1]);
  });

  it.each([["with no fee through the relay", CHAIN.POLYGON, false], ["from a wallet on another network", CHAIN.ETHEREUM, false], ["from the wallet once its owner chooses to pay", CHAIN.ETHEREUM, true]] as const)("cancels the order on screen, at the chain's marketplace, %s", async (_how, on, paid) => {
    const wallet = fakeWallet({ chainId: on });
    takes(order(wallet));
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [nfts(legacy(wallet)), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [order(wallet)], total: 1 } }) }] });
    relayOk = !paid;
    await remove();
    if (paid) await payTheFee(await screen.findByTestId("shop-gasless-failed"));
    expect(await screen.findByTestId("shop-remove-done")).toBeInTheDocument();
    const market = LEGACY_MARKETPLACE[CHAIN.POLYGON]!.address.toLowerCase();
    expect([wallet.sent.map((tx) => tx.to.toLowerCase()), relayedOrderCalls().map((call) => call.functionName)]).toEqual([paid ? [market] : [], ["cancelOrder"]]);
    expect((wallet.signed[0] as { domain: { verifyingContract: string } }).domain.verifyingContract.toLowerCase()).toBe(market);
    // Only what the wallet pays for asks it to move.
    expect(await wallet.request({ method: "eth_chainId" })).toBe(paid || on === CHAIN.POLYGON ? "0x89" : "0x1");
  });

  it("asks for a fresh look when the listing is another one by the time the fee is asked for", async () => {
    const wallet = fakeWallet();
    const routes = await listing(wallet);
    relayOk = false;
    const m = mountShop({ path: page("105312"), who: "web3", wallet, routes });
    await remove();
    await screen.findByTestId("shop-gasless-failed");
    const key = ["token", BOOK.collection, "105312"];
    act(() => void m.client.setQueryData(key, (token: { listing: object }) => ({ ...token, listing: { ...token.listing, tradeId: "new-1" } })));
    expect(await screen.findByTestId("shop-remove-blocked")).toHaveTextContent("The listing of Neon Jacket isn't the one you were looking at.");
    expect(dialog().queryByRole("button", { name: /fee|remove/i })).toBeNull();
    expect([relayed.length, wallet.sent.length]).toEqual([1, 0]);
  });

  it("offers a refused retry as soon as the token lock is released", async () => {
    const row = order(fakeWallet());
    const target = cancellationTarget(row, { kind: "order", id: row.id }, row.marketplaceAddress);
    await expect(withCancellation(target.key, async () => { throw new Error("lost"); }, target.lock)).rejects.toThrow("lost");
    const { result } = renderHook(() => useRemovalBlock(row, target));
    await waitFor(() => expect(result.current?.retry).toBeDefined());
    const prior = result.current!.retry!;
    let finish!: () => void;
    const refusal = new Promise<void>((resolve) => { finish = resolve; });
    const sending = withCancellation(target.key, async ({ release }) => {
      release();
      await refusal;
      throw new Error("refused");
    }, target.lock, prior);
    await waitFor(() => expect(result.current?.retry).toBeUndefined());
    await act(async () => {
      finish();
      await expect(sending).rejects.toThrow("refused");
    });
    await waitFor(() => expect(result.current?.retry).toEqual(prior), { timeout: 500 });
  });

  it("reports a removal confirmed in another tab during the last listing read", async () => {
    const wallet = fakeWallet();
    const token = legacy(wallet);
    const id = `0x${"bc".repeat(32)}`;
    token.order!.id = id;
    token.nft.activeOrderId = id;
    const row = { ...order(wallet), id };
    setChain({ contracts: {
      [row.marketplaceAddress]: { abi: LEGACY_MARKETPLACE_ABI, answer: () => [id, wallet.address, BOOK.collection, BigInt(row.price), BigInt(row.expiresAt)] },
    } });
    let settle = false;
    const routes: FakeRoute[] = [nfts(token), { method: "GET", path: /^\/v1\/orders$/, reply: () => {
      const key = Object.keys(localStorage).find((name) => name.startsWith("dcl-shop-cancellation:"));
      if (key && settle) localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)!), status: "confirmed" }));
      return { body: { data: [row], total: 1 } };
    } }];
    mountShop({ path: page("105313"), who: "web3", wallet, routes });
    lostRelay();
    await remove();
    await screen.findByTestId("shop-remove-unknown");
    cleanup();
    mountShop({ path: page("105313"), who: "web3", wallet, routes });
    fireEvent.click(await within(await screen.findByTestId("shop-remove-blocked")).findByRole("button", { name: "Try again" }));
    settle = true;
    await remove();
    expect(await screen.findByTestId("shop-remove-blocked")).toHaveTextContent("This listing was removed.");
    expect(wallet.sent).toHaveLength(0);
  });

  it.each(["before it is signed", "while the wallet signs", "before its owner pays"])("takes nothing down when the book holds another order of the item since: %s", async (when) => {
    const wallet = fakeWallet();
    const row = order(wallet);
    takes(row);
    const replaced = () => void (inBook = { ...row, id: `0x${"b0".repeat(32)}`, price: MANA(50) });
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [nfts(legacy(wallet)), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [row], total: 1 } }) }] });
    await screen.findByTestId("shop-remove-confirm");
    if (when === "before it is signed") replaced();
    const answer = wallet.request.bind(wallet);
    if (when === "while the wallet signs") wallet.request = (request) => (request.method === "eth_signTypedData_v4" && replaced(), answer(request));
    relayOk = false;
    await remove();
    if (when === "before its owner pays") {
      const pays = await screen.findByTestId("shop-gasless-failed");
      replaced();
      await payTheFee(pays);
    }
    await waitFor(() => expect(dialog().getByRole("alert")).toHaveTextContent("This listing isn't the one shown here. Open it again to see how it is now."));
    expect([wallet.signed.length, relayed.length, wallet.sent.length]).toEqual([when === "before it is signed" ? 0 : 1, when === "before its owner pays" ? 1 : 0, 0]);
  });

  it("puts the wallet's choice away, with nothing sent, once the same address signs in by email", async () => {
    const wallet = fakeWallet();
    takes(order(wallet));
    relayOk = false;
    const { setHost } = mountShop({ path: page("105313"), who: "web3", wallet, routes: [nfts(legacy(wallet)), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [order(wallet)], total: 1 } }) }] });
    await remove();
    const pays = await screen.findByTestId("shop-gasless-failed");
    await waitFor(() => expect(within(pays).getByRole("button", { name: "Pay the fee yourself" })).toBeEnabled());
    setHost({ walletKind: "managed" });
    await waitFor(() => expect(screen.queryByTestId("shop-gasless-failed")).toBeNull());
    expect(document.body).not.toHaveTextContent(/your wallet|POL|network fee/);
    expect(wallet.sent).toHaveLength(0);
  });

  it.each(["cancel", "sell", "retry", "offline"])("distinguishes an empty slot from a confirmed removal (%s)", async (action) => {
    const wallet = fakeWallet();
    const routes: FakeRoute[] = [nfts(legacy(wallet)), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [order(wallet)], total: 1 } }) }];
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    takes(order(wallet));
    mountShop({ path: page("105313"), who: "web3", wallet, routes });
    lostRelay();
    await remove();
    await screen.findByTestId("shop-remove-unknown");
    inBook = null;
    if (action === "offline") {
      setChain({ contracts: {} });
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(screen.getByTestId("shop-remove-unknown")).toBeInTheDocument();
      expect(wallet.sent).toHaveLength(0);
      return;
    }
    if (action !== "cancel") {
      cleanup();
      mountShop({ path: page("105313").replace("/cancel", action === "sell" ? "/sell" : "/cancel"), who: "web3", wallet, routes });
      await screen.findByTestId(action === "sell" ? "shop-sell-blocked" : "shop-remove-blocked");
    }
    if (action === "retry") {
      fireEvent.click(await dialog().findByRole("button", { name: "Try again" }));
      await remove();
    } else {
      await act(() => vi.advanceTimersByTimeAsync(5000));
    }
    if (action === "retry") await screen.findByTestId("shop-remove-blocked");
    expect(wallet.sent).toHaveLength(0);
    expect(screen.getByTestId(action === "sell" ? "shop-sell" : "shop-remove")).toHaveTextContent(
      (action === "sell" ? "The old listing" : "This listing") + " is no longer active. Check My items to see if you still have the item.",
    );
  });

  it("a legacy sale says what it costs, and one that is already gone sends nothing and offers no retry", async () => {
    const wallet = fakeWallet();
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [nfts(legacy(wallet)), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [], total: 0 } }) }] });
    expect(await screen.findByTestId("shop-remove-blocked")).toBeInTheDocument();
    expect(dialog().queryByRole("button", { name: "Try again" })).toBeNull();
    expect(wallet.sent).toHaveLength(0);
  });

  it.each([
    ["is lost", new Error("The message port closed before a response was received.")],
    ["is that it disconnected", Object.assign(new Error("Disconnected"), { code: 4900 })],
  ])("a wallet whose answer %s may have sent it: it goes again only once its owner is warned", async (_what, answer) => {
    const wallet = fakeWallet();
    const routes: FakeRoute[] = [nfts(legacy(wallet)), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [order(wallet)], total: 1 } }) }];
    mountShop({ path: page("105313"), who: "web3", wallet, routes });
    relayOk = false;
    // Its book still holds it.
    const { id, marketplaceAddress, price, expiresAt } = order(wallet);
    setChain({ contracts: { ...emptyBooks, [marketplaceAddress]: { abi: LEGACY_MARKETPLACE_ABI, answer: () => [id, wallet.address, BOOK.collection, BigInt(price), BigInt(expiresAt)] } } });
    await remove();
    const pays = await screen.findByTestId("shop-gasless-failed");
    wallet.failNext("eth_sendTransaction", answer);
    await payTheFee(pays);
    expect(await screen.findByTestId("shop-remove-unknown")).toHaveTextContent("We couldn't tell whether the cancellation of Cyber Boots went out.");
    expect(screen.getByRole("dialog", { name: /^Check your wallet/ })).toBeInTheDocument();
    expect(within(screen.getByTestId("shop-remove-unknown")).getAllByRole("button").map((button) => button.textContent)).toEqual(["Close"]);
    expect(dialog().queryByRole("button", { name: /try again|remove/i })).toBeNull();
    cleanup();
    mountShop({ path: page("105313"), who: "web3", wallet, routes });
    const held = await screen.findByTestId("shop-remove-blocked");
    const retry = await within(held).findByRole("button", { name: "Try again" });
    // The relay tries it again with no fee: only paying again could cost it twice.
    expect(held).not.toHaveTextContent("network fee");
    fireEvent.click(retry);
    const asked = relayed.length;
    await remove();
    const warned = await screen.findByTestId("shop-remove-warned");
    expect(within(warned).getByRole("alert").textContent).toBe("We couldn't confirm your last try to remove this listing. Check My items first. If the item is still for sale, you can try again. If the last try also goes through, it could remove a newer listing of this item too.");
    expect([relayed.length, wallet.sent.length]).toEqual([asked, 0]);
    fireEvent.click(within(warned).getByRole("button", { name: "Try again" }));
    await payTheFee(await screen.findByTestId("shop-gasless-failed"));
    await waitFor(() => expect(wallet.sent).toHaveLength(1));
    expect(relayed.length).toBe(asked + 1);
  });

  it("a token that isn't for sale says so, with nothing to press but Close", async () => {
    const wallet = fakeWallet();
    mountShop({ path: page("105313"), who: "web3", wallet, routes: [nfts(nftRow({ tokenId: "105313", name: "x", owner: wallet.address }))] });
    const blocked = await screen.findByTestId("shop-remove-blocked");
    expect(blocked).toHaveTextContent("x isn't for sale.");
    expect(within(blocked).getAllByRole("button").map((button) => button.textContent)).toEqual(["Close"]);
  });

  it("signed out, sell and cancel are not drawn: a visitor without a web3 session goes to the overview", async () => {
    const view = mountShop({ path: `/shop/token/${BOOK.collection}/105313/cancel`, who: "signedOut" });
    await waitFor(() => expect(view.router.state.location.pathname).toBe("/shop/overview"));
    view.unmount();
    const sell = mountShop({ path: `/shop/token/${BOOK.collection}/105313/sell`, who: "signedOut" });
    await waitFor(() => expect(sell.router.state.location.pathname).toBe("/shop/overview"));
  });
});
