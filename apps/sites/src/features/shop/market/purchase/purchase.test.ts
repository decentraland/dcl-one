// @vitest-environment jsdom
import { inTurn, seenNow } from "@dcl/one-ui/apps/shop/checkout/chain/attempts";
import { AttemptBusyError, AttemptStaleError } from "@shop/checkout/chain/attempts";
import { attemptReads } from "../lib/attempts";
import { EarlierMayRunError } from "../lib/tx";
import { freshReview } from "@dcl/one-ui/apps/shop/checkout/fresh-review";
import "../../test-setup";
import { decodeFunctionData, encodeFunctionData, getAddress, parseAbi, type Hex } from "viem";
import { resetAttemptsForTests } from "@dcl/one-ui/apps/shop/checkout/chain/attempts";
import { reviewAttempt, ReviewEndedError } from "@shop/model/review";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { CHAIN, type ChainId } from "@shop/model/chain";
import { manaFromWhole, type ManaWei } from "@shop/model/money";
import { BOOK } from "@shop/payment/fixtures";
import { createFakeLocks } from "@dcl/one-ui/apps/shop/checkout/fakes";
import { WrongNetworkError } from "@shop/checkout/chain/wallet-network";
import type { Bid } from "@shop/market/lib/api";
import { bid, LEGACY_BID_ROW, RECEIVED_BIDS, MANA } from "../fixtures";
import { COLLECTION_V2_ABI, deployedOffChainMarketplaces, ERC20_ABI, ERC721_ABI, LEGACY_ACCEPT_BID_ABI, LEGACY_MARKETPLACE, LEGACY_MARKETPLACE_ABI, latestOffChainMarketplace, MARKETPLACE_ABI, manaToken } from "@shop/market/lib/contracts";
import { ReportedTokenError } from "../lib/reported";
import { acceptTrade, relayAcceptTrade, createBidTrade, createManaListing, ListingMismatchError, resetPendingPermissionsForTests, type Trade } from "../lib/trades";
import { resetApprovalQueueForTests } from "@web-core/approvalQueue";
import { noteMined } from "@web-core/shop-rpc";
import { createDollarListing, fakeChain, fakeWallet, heldBy, legacyBidStub, noWait, orderedBy, STALL, type ContractStub, type FakeWallet } from "../testing";
import { archiveBid, archivedBidIds, resetArchivedBidsForTests, unarchiveBid } from "../store/archivedBids";
import { markOfferCancelled, resetCancelledOffersForTests } from "../store/cancelledOffers";
import { acceptablePrice, acceptBid, approveBid, authorizeAcceptance, BidderShortError, bidPrice, bidUsd, cancelBid, EFFECTIVE_SKEW_MS, isBidTrade, OfferClosedError, OfferConditionsError, OfferMismatchError, OfferNotYetEffectiveError, placeBid, TokenListedError, type AcceptStep } from "./bids";
import { approvingOnly, offerTotal, OfferLockUnavailableError, OfferTermsChangedError, OfferUnderWayError, readOfferTerms, readOpenOffers } from "./offerAllowance";
import { accountWallet } from "../lib/accountWallet";
import { buyTradeWithMana, executeLegacyOrder, manaAllowanceFor } from "./executeOrder";
import { resetSentForTests } from "@shop/market/lib/sent";
import { ensureManaAllowance, resetUnconfirmedApprovalsForTests } from "../lib/mana";
import { MetaTransactionError, metaTransactionTypedData, MIN_RELAYED_SALE_WEI } from "../lib/metaTx";
import { RpcError } from "../lib/rpc";
import { APPROVAL_REVERTED, purchaseFailure, TxPendingError, TxRevertedError, WalletAccountChangedError, type WaitOptions, WALLET_ON_ANOTHER_ACCOUNT } from "../lib/tx";
import type { Eip1193Provider } from "@web-core/auth/eip1193";
import { confirmIntent, intentProvider, registerBoundSigner, type ConfirmedIntent } from "@shop/market/lib/intentProvider";
import { setIntentMismatchReporter, type IntentMismatchReport } from "@shop/market/lib/intentReports";
import { managedShopProvider } from "@/data/lib/auth/shop-wallet";
import { setThirdwebSession } from "@/data/lib/auth/thirdweb";
import { OutcomeUnknownError } from "./outcome";
import { readRecipient } from "./recipient";
import { RecipientRefusesError, transferItem, transferProblem } from "./transfer";

const MARKET = latestOffChainMarketplace(CHAIN.POLYGON).address;
/** The token isn't on sale. */
const offSale = async () => {};
const lower = (args: readonly unknown[] | undefined) => (args ?? []).map((a) => (typeof a === "string" ? a.toLowerCase() : a));
/** Who lists what these tests buy. */
const SELLER = fakeWallet({ key: `0x${"7".repeat(64)}` }).address;
const OTHER_SELLER = fakeWallet({ key: `0x${"6".repeat(64)}` }).address;
const MANA_POLYGON = manaToken(CHAIN.POLYGON).address;
let restore: (() => void) | null = null;
const originalFetch = globalThis.fetch;
let relayed: { params: [string, Hex] }[] = [];

const RELAYED_ABI = [...COLLECTION_V2_ABI, ...parseAbi(["function executeMetaTransaction(address _userAddress, bytes _functionData, bytes _signature) payable returns (bytes)"])];
/** The call a relayed transaction makes for its signer. */
const relayedCall = (tx: { params: [string, Hex] }) => decodeFunctionData({ abi: RELAYED_ABI, data: tx.params[1] }).args![1] as Hex;

const withLocks = (get: () => unknown) => vi.stubGlobal("navigator", Object.defineProperty(Object.create(navigator), "locks", { get, configurable: true }));

beforeEach(() => {
  const locks = createFakeLocks();
  withLocks(() => locks);
  resetUnconfirmedApprovalsForTests();
  resetPendingPermissionsForTests();
  resetApprovalQueueForTests();
  relayed = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith("/transactions")) {
      relayed.push((JSON.parse(String(init?.body)) as { transactionData: { params: [string, Hex] } }).transactionData);
      return new Response(JSON.stringify({ ok: true, txHash: `0x${"e".repeat(64)}` }));
    }
    throw new Error(`unexpected fetch ${u}`);
  }) as typeof fetch;
});

afterEach(() => {
  restore?.();
  resetAttemptsForTests();
  restore = null;
  globalThis.fetch = originalFetch;
  vi.unstubAllGlobals();
});

/** The Bid contract holding a legacy bid, and the collection that hands it the token. */
const oldBidChain = (row: Parameters<typeof legacyBidStub>[0], owner = SELLER) => ({ ...legacyBidStub(row), [row.contractAddress]: heldBy(owner) });

describe("bids are MANA only", () => {
  type Page = { results: unknown[]; total: unknown };
  /** A page of the bidder's open bids; null fails to load, "late" never comes, `raw` is the whole body. */
  type Made = (wallet: string, offset: number) => Page | null | "late" | { raw: unknown };
  const none: Made = () => ({ results: [], total: 0 });
  const pages = (rows: (wallet: string) => unknown[]): Made => (wallet, offset) => ({ results: rows(wallet).slice(offset, offset + 100), total: rows(wallet).length });
  const mine = (id: string, whole: number, opts: Partial<Bid> = {}) => (wallet: string) => bid({ id, tradeId: `t-${id}`, bidder: wallet, price: MANA(whole), tradeContractAddress: MARKET, expiresAt: Date.now() + 86_400_000, ...opts });

  /**
   * Reads the terms a 3 MANA bid would show, with `made` as the bidder's open bids and `allowance` already given, then
   * places it: `later` is what the bids and the allowance are by then.
   */
  async function place(made: Made, allowance: bigint | (() => bigint) = 0n, opts: { reported?: boolean; later?: { made?: Made; allowance?: bigint }; provider?: (wallet: FakeWallet) => Eip1193Provider; terms?: null } = {}) {
    const wallet = fakeWallet();
    const now = { made, allowance };
    restore = fakeChain({
      contracts: {
        [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
        [MANA_POLYGON]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "allowance" ? (typeof now.allowance === "function" ? now.allowance() : now.allowance) : 0n) },
      },
    });
    const phases: string[] = [];
    const posted: { type: string; sent: { amount: string }[] }[] = [];
    const { setShopClient } = await import("@play/shop/api");
    const { fakeShop } = await import("../testing");
    const shop = fakeShop([
      {
        method: "GET",
        path: /^\/v1\/bids$/,
        reply: ({ url }) => {
          const page = now.made(wallet.address.toLowerCase(), Number(url.searchParams.get("offset")));
          if (page === "late") return new Promise<never>(() => {});
          if (page && "raw" in page) return { body: page.raw };
          return page ? { body: { ok: true, data: page } } : { status: 503, body: { ok: false } };
        },
      },
      { method: "GET", path: /^\/v1\/reported-tokens\//, reply: () => ({ body: { ok: true, data: { reported: opts.reported ?? false } } }) },
      { method: "POST", path: /^\/v1\/trades$/, reply: ({ body }) => (posted.push(body as never), { status: 201, body: { ok: true, data: { ...(body as object), id: "t-9", contract: MARKET } } }) },
    ]);
    setShopClient(shop.client);
    try {
      const terms = opts.terms === null ? null : await readOfferTerms(wallet.address, CHAIN.POLYGON);
      Object.assign(now, opts.later);
      const read = shop.requests.length;
      const outcome = await placeBid({ review: freshReview(),
        provider: opts.provider?.(wallet) ?? wallet,
        target: { contractAddress: BOOK.collection, chainId: CHAIN.POLYGON, tokenId: "42" },
        priceWei: manaFromWhole(3),
        expiresAtMs: Date.now() + 86_400_000,
        terms,
        onPhase: (phase) => phases.push(phase),
        wait: { ...noWait, readTimeoutMs: 50 },
      }).then((trade) => ({ trade, error: null }), (error: Error) => ({ trade: null, error }));
      return { ...outcome, terms, phases, posted, wallet, shop, offsets: shop.requests.slice(read).filter((r) => r.url.pathname.endsWith("/v1/bids")).map((r) => r.url.searchParams.get("offset")) };
    } finally {
      setShopClient(null);
    }
  }
  const approved = () => lower(decodeFunctionData({ abi: ERC20_ABI, data: decodeFunctionData({ abi: COLLECTION_V2_ABI, data: relayed[0]!.params[1] }).args![1] as Hex }).args);
  const nothingSent = ({ posted, wallet }: { posted: unknown[]; wallet: FakeWallet }) => {
    expect(wallet.signed).toHaveLength(0);
    expect(relayed).toHaveLength(0);
    expect(posted).toHaveLength(0);
  };

  it("placing a bid approves exactly the bid's MANA (relayed on Polygon), signs, and posts", async () => {
    const { trade, phases, posted, shop } = await place(none);
    expect(trade?.id).toBe("t-9");
    expect(phases).toEqual(["approving", "signing", "publishing"]);
    expect(approved()).toEqual([MARKET, manaFromWhole(3)]);
    expect(posted[0]!.type).toBe("bid");
    expect(shop.requests.find((r) => r.method === "POST")!.signed).toBe(true);
  });

  it("approves what every open bid on that marketplace needs, and bids the typed price alone", async () => {
    const rows = [
      mine("a", 5),
      mine("b", 2),
      // None of these draws on this allowance.
      mine("legacy", 100, { tradeId: undefined, tradeContractAddress: undefined, bidAddress: LEGACY_BID_ROW.bidAddress }),
      mine("ethereum", 100, { chainId: CHAIN.ETHEREUM, network: "ETHEREUM" }),
      mine("older marketplace", 100, { tradeContractAddress: BOOK.collection }),
    ];
    const { terms, posted } = await place(pages((wallet) => rows.map((row) => row(wallet))), manaFromWhole(7));
    expect(terms).toMatchObject({ open: manaFromWhole(7), allowance: manaFromWhole(7), spender: MARKET });
    expect(approved()).toEqual([MARKET, manaFromWhole(10)]);
    expect(posted.map((trade) => trade.sent[0]!.amount)).toEqual([manaFromWhole(3).toString()]);
  });

  describe.each<[string, (wallet: FakeWallet, signed: unknown[]) => Eip1193Provider]>([
    ["a browser wallet", (wallet, signed) => ({ request: (args) => (args.method === "eth_signTypedData_v4" && signed.push(JSON.parse((args.params as [string, string])[1])), wallet.request(args)) }) as Eip1193Provider],
    [
      "an email account's in-app wallet",
      (wallet, signed) => {
        const inApp = managedShopProvider(wallet.address, async (typed) => (signed.push(typed), (await wallet.request({ method: "eth_signTypedData_v4", params: [wallet.address, JSON.stringify(typed)] })) as string));
        const bidding = confirmIntent({ kind: "bid", account: wallet.address, chainId: CHAIN.POLYGON, asset: { kind: "token", contract: BOOK.collection, tokenId: 42n }, priceWei: manaFromWhole(3), expiresAtMs: Date.now() + 2 * 86_400_000 });
        return intentProvider(inApp, bidding, () => true);
      },
    ],
  ])("with %s", (_, provider) => {
    it("signs one approval for every open offer, then the bid at its own price", async () => {
      const signed: { primaryType: string; message: { sent?: { value: string }[] } }[] = [];
      const { trade } = await place(pages((wallet) => [mine("a", 100)(wallet)]), manaFromWhole(100), { provider: (wallet) => provider(wallet, signed) });
      expect(trade?.id).toBe("t-9");
      expect(signed.map((typed) => typed.primaryType)).toEqual(["MetaTransaction", "Trade"]);
      expect(approved()).toEqual([MARKET, manaFromWhole(103)]);
      expect(signed[1]!.message.sent!.map((asset) => BigInt(asset.value))).toEqual([manaFromWhole(3)]);
    });
  });

  it("asks for no approval, and posts nothing, on a token reported as stolen", async () => {
    const placed = await place(none, 0n, { reported: true });
    expect(placed.error).toBeInstanceOf(ReportedTokenError);
    nothingSent(placed);
  });

  it.each<[string, ChainId, bigint]>([
    ["the approval on Polygon", CHAIN.POLYGON, 0n],
    ["the approval on Ethereum", CHAIN.ETHEREUM, 0n],
    ["the clearing before it", CHAIN.ETHEREUM, 1n],
  ])("asks for nothing on a token reported as stolen when the approval is a step of its own: %s", async (_, chainId, allowance) => {
    const wallet = fakeWallet({ chainId });
    restore = fakeChain({ contracts: { [manaToken(chainId).address]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "allowance" ? allowance : 0n) } } });
    const { setShopClient } = await import("@play/shop/api");
    const { fakeShop } = await import("../testing");
    const asked: string[] = [];
    setShopClient(fakeShop([
      { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: [], total: 0 } } }) },
      { method: "GET", path: /^\/v1\/reported-tokens\//, reply: ({ url }) => (asked.push(url.pathname), { body: { ok: true, data: { reported: true } } }) },
    ]).client);
    try {
      const terms = chainId === CHAIN.POLYGON ? await readOfferTerms(wallet.address, chainId) : null;
      const target = { contractAddress: BOOK.collection, chainId, tokenId: "42" };
      await expect(approveBid({ review: freshReview(), provider: wallet, target, priceWei: manaFromWhole(3), terms, wait: noWait })).rejects.toBeInstanceOf(ReportedTokenError);
      expect(asked).toHaveLength(1);
      expect([wallet.sent.length, wallet.signed.length, relayed.length]).toEqual([0, 0, 0]);
    } finally {
      setShopClient(null);
    }
  });

  it("posts no bid when the approval is declined", async () => {
    const { error, posted } = await place(pages((wallet) => [mine("a", 100)(wallet)]), 0n, {
      provider: (wallet) => (wallet.failNext("eth_signTypedData_v4", Object.assign(new Error("declined"), { code: 4001 })), wallet),
    });
    expect(error).toMatchObject({ code: 4001 });
    expect(relayed).toHaveLength(0);
    expect(posted).toHaveLength(0);
  });

  it("approves the bid's MANA alone on Ethereum, whatever else is open", async () => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    const { setShopClient } = await import("@play/shop/api");
    const { fakeShop } = await import("../testing");
    restore = fakeChain({ contracts: { [manaToken(CHAIN.ETHEREUM).address]: { abi: ERC20_ABI, answer: () => 0n }, [latestOffChainMarketplace(CHAIN.ETHEREUM).address]: { abi: MARKETPLACE_ABI, answer: () => 0n } } });
    const shop = fakeShop([{ method: "POST", path: /^\/v1\/trades$/, reply: ({ body }) => ({ status: 201, body: { ok: true, data: { ...(body as object), id: "t-9", contract: MARKET } } }) }]);
    setShopClient(shop.client);
    const phases: string[] = [];
    try {
      await placeBid({ review: freshReview(), provider: wallet, target: { contractAddress: BOOK.collection, chainId: CHAIN.ETHEREUM, tokenId: "42" }, priceWei: manaFromWhole(3), expiresAtMs: Date.now() + 86_400_000, terms: null, onPhase: (phase) => phases.push(phase), wait: noWait });
    } finally {
      setShopClient(null);
    }
    expect(phases).toEqual(["approving", "approving", "signing", "publishing"]);
    expect(lower(decodeFunctionData({ abi: ERC20_ABI, data: wallet.sent[0]!.data as Hex }).args)).toEqual([latestOffChainMarketplace(CHAIN.ETHEREUM).address, manaFromWhole(3)]);
    expect(shop.requests.filter((r) => !r.url.pathname.includes("/reported-tokens/")).map((r) => r.method)).toEqual(["POST"]);
  });

  it("asks for no approval, and says nothing of one, when the allowance already covers every open bid and the new one", async () => {
    const { trade, phases } = await place(pages((wallet) => [mine("a", 5)(wallet)]), manaFromWhole(8));
    expect(trade?.id).toBe("t-9");
    expect(relayed).toHaveLength(0);
    expect(phases).toEqual(["signing", "publishing"]);
  });

  it("counts the open bids past the first page", async () => {
    const { offsets } = await place(pages((wallet) => Array.from({ length: 120 }, (_, i) => mine(`${i}`, 1)(wallet))));
    expect(approved()).toEqual([MARKET, manaFromWhole(123)]);
    // The first page again at the end: nothing was added while the others were read.
    expect(offsets).toEqual(["0", "100", "0"]);
  });

  it("counts a bid the server still has open, whatever this device's clock says of its date", async () => {
    const { trade } = await place(pages((wallet) => [mine("a", 5, { expiresAt: Date.now() - 3_600_000 })(wallet)]));
    expect(trade?.id).toBe("t-9");
    expect(approved()).toEqual([MARKET, manaFromWhole(8)]);
  });

  it.each<[string, { made?: Made; allowance?: bigint }]>([
    ["another bid is open", { made: pages((wallet) => [mine("a", 5)(wallet), mine("b", 2)(wallet)]) }],
    ["one of them is gone", { made: none }],
  ])("asks for nothing when %s since the total was shown", async (_, later) => {
    const placed = await place(pages((wallet) => [mine("a", 5)(wallet)]), 0n, { later });
    expect(placed.error).toBeInstanceOf(OfferTermsChangedError);
    nothingSent(placed);
  });

  it("asks for nothing when an approval is needed that wasn't shown, as the allowance was spent since", async () => {
    const placed = await place(pages((wallet) => [mine("a", 5)(wallet)]), manaFromWhole(8), { later: { allowance: manaFromWhole(7) } });
    expect(placed.error).toBeInstanceOf(OfferTermsChangedError);
    nothingSent(placed);
  });

  it.each<[string, bigint, bigint, string[], boolean]>([
    ["is spent: an approval that wasn't shown is needed, so nothing is asked", 8n, 7n, [], false],
    ["comes to cover it: the approval shown isn't asked for", 0n, 8n, ["signing", "publishing"], true],
  ])("lets the allowance decide last, when while the open bids are read again it %s", async (_, shown, then, phases, goes) => {
    let reads = 0;
    const allowance = { now: manaFromWhole(shown) };
    const placed = await place(
      (wallet) => {
        // The terms read them once; the second read is the write's own, and the allowance changes as it answers.
        if (++reads === 2) allowance.now = manaFromWhole(then);
        return { results: [mine("a", 5)(wallet)], total: 1 };
      },
      () => allowance.now,
    );
    expect(placed.phases).toEqual(phases);
    expect(relayed).toHaveLength(0);
    expect(placed.posted).toHaveLength(goes ? 1 : 0);
    if (!goes) expect(placed.error).toBeInstanceOf(OfferTermsChangedError);
  });

  it("holds behind an approval still on its way when that one doesn't cover the open bids either", async () => {
    const wallet = fakeWallet();
    const hash = `0x${"e".repeat(64)}`;
    restore = fakeChain({ contracts: { [MANA_POLYGON]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: () => 0n } }, pending: new Set([hash]) });
    const order: string[] = [];
    const ask = (before?: () => Promise<void>) => ensureManaAllowance({ provider: wallet, review: freshReview(), chainId: CHAIN.POLYGON, spender: MARKET, amount: 5n, wait: noWait, before, onShort: () => order.push("short"), onStep: (step) => order.push(step) });
    await expect(ask()).rejects.toBeInstanceOf(TxPendingError);
    await expect(ask(async () => void order.push("before"))).rejects.toBeInstanceOf(TxPendingError);
    expect(order).toEqual(["short", "approve", "before"]);
    expect(relayed).toHaveLength(1);
  });

  it("skips the approval it showed when the allowance covers it by then", async () => {
    const { trade, phases } = await place(pages((wallet) => [mine("a", 5)(wallet)]), 0n, { later: { allowance: manaFromWhole(8) } });
    expect(trade?.id).toBe("t-9");
    expect(relayed).toHaveLength(0);
    expect(phases).toEqual(["signing", "publishing"]);
  });

  it("sends no bid on Polygon whose approval wasn't shown", async () => {
    const placed = await place(none, 0n, { terms: null });
    expect(placed.error).toBeInstanceOf(OfferTermsChangedError);
    nothingSent(placed);
  });

  it.each<[string, Made]>([
    ["can't be read", () => null],
    ["don't come in time", () => "late"],
    ["aren't the server's envelope", () => ({ raw: {} })],
    ["come without a count", () => ({ results: [], total: undefined })],
    ["end before their count", () => ({ results: [], total: 4 })],
    ["fall short on a full page", (wallet, offset) => ({ results: offset ? [] : Array.from({ length: 99 }, (_, i) => mine(`${i}`, 1)(wallet)), total: 100 })],
    ["repeat one on the next page", (wallet, offset) => ({ results: offset ? [mine("0", 1)(wallet)] : Array.from({ length: 100 }, (_, i) => mine(`${i}`, 1)(wallet)), total: 101 })],
    ["change their count between pages", (wallet, offset) => ({ results: Array.from({ length: offset ? 1 : 100 }, (_, i) => mine(`${offset + i}`, 1)(wallet)), total: offset ? 102 : 101 })],
    ["gain one while they are read, as another on a page already read ends", (() => {
      let read = false;
      return (wallet, offset) => {
        const bids = Array.from({ length: 120 }, (_, i) => mine(`${i}`, 1)(wallet));
        const list = read ? [mine("new", 50)(wallet), ...bids.filter((b) => b.id !== "5")] : bids;
        read = true;
        return { results: list.slice(offset, offset + 100), total: list.length };
      };
    })()],
    ["may be more than the server counts", (wallet, offset) => ({ results: Array.from({ length: 100 }, (_, i) => mine(`${offset + i}`, 1)(wallet)), total: 1000 })],
    ["hold someone else's", pages(() => [mine("a", 5)(BOOK.creator)])],
    ["hold one that isn't open", pages((wallet) => [mine("a", 5, { status: "cancelled" })(wallet)])],
    ["hold one with no date", pages((wallet) => [mine("a", 5, { expiresAt: 0 })(wallet)])],
    ["hold one with no price", pages((wallet) => [mine("a", 5, { price: "" })(wallet)])],
    ["hold one for nothing", pages((wallet) => [mine("a", 0)(wallet)])],
    ["hold one with a price that isn't an amount", pages((wallet) => [mine("a", 5, { price: "-5" })(wallet)])],
    ["hold one on no contract", pages((wallet) => [mine("a", 5, { tradeContractAddress: undefined })(wallet)])],
    ["hold one whose date is a word", pages((wallet) => [{ ...mine("a", 5)(wallet), expiresAt: "Infinity" }])],
    ["hold one whose date is text", pages((wallet) => [{ ...mine("a", 5)(wallet), expiresAt: String(Date.now() + 86_400_000) }])],
    ["hold one whose date isn't whole", pages((wallet) => [mine("a", 5, { expiresAt: Date.now() + 86_400_000.5 })(wallet)])],
    ["hold one past any date", pages((wallet) => [mine("a", 5, { expiresAt: 8_640_000_000_000_001 })(wallet)])],
    ["hold one with a blank trade", pages((wallet) => [mine("a", 5, { tradeId: " " })(wallet)])],
    ["hold one whose trade isn't text", pages((wallet) => [{ ...mine("a", 5)(wallet), tradeId: 7 }])],
    ["hold one that is a trade and a legacy bid at once", pages((wallet) => [mine("a", 5, { bidAddress: LEGACY_BID_ROW.bidAddress })(wallet)])],
    ["hold a legacy one that names a trade's contract", pages((wallet) => [mine("a", 5, { tradeId: undefined, bidAddress: LEGACY_BID_ROW.bidAddress })(wallet)])],
    ["hold one whose contract is a list", pages((wallet) => [{ ...mine("a", 5)(wallet), tradeContractAddress: [MARKET] }])],
    ["hold one whose price is a number", pages((wallet) => [{ ...mine("a", 5)(wallet), price: 5 }])],
    ["add up to more than an approval carries", pages((wallet) => [mine("a", 5, { price: (2n ** 256n - 1n).toString() })(wallet), mine("b", 5)(wallet)])],
  ])("sends nothing when the other open bids %s", async (_, made) => {
    const placed = await place(none, 0n, { later: { made } });
    expect(placed.error?.message).toMatch(/couldn't check your other offers, so the offer wasn't sent/);
    nothingSent(placed);
  });

  it("leaves out the ones cancelled on the chain while the server still lists them", async () => {
    const wallet = fakeWallet().address.toLowerCase();
    const bids = [mine("a", 5)(wallet), mine("b", 7)(wallet)];
    const { setShopClient } = await import("@play/shop/api");
    setShopClient({ market: { bids: async () => ({ ok: true, data: { results: bids, total: 2 } }) } } as never);
    const open = () => readOpenOffers({ account: wallet, chainId: CHAIN.POLYGON, spender: MARKET });
    try {
      expect(await open()).toBe(manaFromWhole(12));
      markOfferCancelled(bids[0]!.tradeId!);
      expect(await open()).toBe(manaFromWhole(7));
    } finally {
      resetCancelledOffersForTests();
      setShopClient(null);
    }
  });

  it("reads a stored bid's dollars as dollars, never as MANA to accept", () => {
    const bid = { price: (5n * 10n ** 18n).toString() };
    expect([bidPrice(bid), bidUsd(bid), acceptablePrice(bid)]).toEqual([manaFromWhole(5), null, manaFromWhole(5)]);
    expect([bidPrice, bidUsd, acceptablePrice].map((read) => read({ ...bid, priceInUsd: true }))).toEqual([null, 5n * 10n ** 18n, null]);
  });

  it("leaves out a stored one priced in dollars, which this Shop doesn't accept", async () => {
    const wallet = fakeWallet().address.toLowerCase();
    const bids = [mine("a", 5, { priceInUsd: true })(wallet), mine("b", 7)(wallet)];
    const { setShopClient } = await import("@play/shop/api");
    setShopClient({ market: { bids: async () => ({ ok: true, data: { results: bids, total: 2 } }) } } as never);
    try {
      expect(await readOpenOffers({ account: wallet, chainId: CHAIN.POLYGON, spender: MARKET })).toBe(manaFromWhole(7));
    } finally {
      setShopClient(null);
    }
  });

  it("stops asking for pages once it is out of time", async () => {
    let answer!: () => void;
    const wallet = fakeWallet().address.toLowerCase();
    const asked: (string | null)[] = [];
    const client = { market: { bids: (query: { offset: number }) => (asked.push(String(query.offset)), new Promise((resolve) => { answer = () => resolve({ ok: true, data: { results: Array.from({ length: 100 }, (_, i) => mine(`${i}`, 1)(wallet)), total: 120 } }); })) } };
    const { setShopClient } = await import("@play/shop/api");
    setShopClient(client as never);
    try {
      await expect(readOpenOffers({ account: wallet, chainId: CHAIN.POLYGON, spender: MARKET }, 10)).rejects.toThrow(/couldn't check your other offers/);
      answer();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(asked).toEqual(["0"]);
    } finally {
      setShopClient(null);
    }
  });

  it("lets one offer out at a time across tabs, and counts it before the next goes", async () => {
    const wallet = fakeWallet();
    let allowance = manaFromWhole(100) as bigint;
    restore = fakeChain({
      contracts: {
        [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
        [MANA_POLYGON]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "allowance" ? allowance : 0n) },
      },
    });
    const open: unknown[] = [];
    const posts: (() => void)[] = [];
    const { setShopClient } = await import("@play/shop/api");
    const { fakeShop } = await import("../testing");
    setShopClient(
      fakeShop([
        { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: [...open], total: open.length } } }) },
        {
          method: "POST",
          path: /^\/v1\/trades$/,
          reply: ({ body }) =>
            new Promise((resolve) => {
              const id = `t-${posts.length}`;
              posts.push(() => {
                open.push(mine(id, Number((body as { sent: { amount: string }[] }).sent[0]!.amount) / 1e18)(wallet.address.toLowerCase()));
                resolve({ status: 201, body: { ok: true, data: { ...(body as object), id, contract: MARKET } } });
              });
            }),
        },
      ]).client,
    );
    // A tab of its own for each: its terms are read before either offer is sent.
    const tab = async () => {
      const terms = await readOfferTerms(wallet.address, CHAIN.POLYGON);
      return (whole: number) => placeBid({ review: freshReview(), provider: wallet, target: { contractAddress: BOOK.collection, chainId: CHAIN.POLYGON, tokenId: "42" }, priceWei: manaFromWhole(whole), expiresAtMs: Date.now() + 86_400_000, terms, wait: noWait });
    };
    try {
      const [one, two] = [await tab(), await tab()];
      const first = one(100);
      await vi.waitFor(() => expect(posts).toHaveLength(1));
      await expect(two(80)).rejects.toThrow(OfferUnderWayError);
      expect(wallet.signed).toHaveLength(1);
      posts[0]!();
      await first;

      // Out of the way, the first counts: what the second tab showed no longer holds.
      await expect(two(80)).rejects.toThrow(OfferTermsChangedError);
      expect([wallet.signed.length, relayed.length, posts.length]).toEqual([1, 0, 1]);
      const again = (await tab())(80);
      await vi.waitFor(() => expect(relayed).toHaveLength(1));
      allowance = manaFromWhole(180);
      await vi.waitFor(() => expect(posts).toHaveLength(2));
      posts[1]!();
      await again;
      expect(approved()).toEqual([MARKET, manaFromWhole(180)]);
    } finally {
      setShopClient(null);
    }
  });

  it.each<[string, () => unknown]>([
    ["has no Web Locks", () => undefined],
    ["won't let them be read", () => { throw new DOMException("no", "SecurityError"); }],
    ["refuses the lock", () => ({ request: async () => { throw new DOMException("no", "InvalidStateError"); } })],
  ])("sends no offer when the browser %s, even one already covered", async (_, locks) => {
    withLocks(locks);
    for (const allowance of [0n, manaFromWhole(100) as bigint]) {
      const placed = await place(none, allowance);
      expect(placed.error).toBeInstanceOf(OfferLockUnavailableError);
      nothingSent(placed);
    }
  });

  it("lets the next offer go after one whose post was refused", async () => {
    const wallet = fakeWallet();
    restore = fakeChain({ contracts: { [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n }, [MANA_POLYGON]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "allowance" ? manaFromWhole(100) : 0n) } } });
    const { setShopClient } = await import("@play/shop/api");
    const { fakeShop } = await import("../testing");
    let refused = 1;
    setShopClient(
      fakeShop([
        { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: [], total: 0 } } }) },
        { method: "POST", path: /^\/v1\/trades$/, reply: ({ body }) => (refused-- > 0 ? { status: 503, body: { ok: false, message: "down" } } : { status: 201, body: { ok: true, data: { ...(body as object), id: "t-1", contract: MARKET } } }) },
      ]).client,
    );
    try {
      const terms = await readOfferTerms(wallet.address, CHAIN.POLYGON);
      const send = () => placeBid({ review: freshReview(), provider: wallet, target: { contractAddress: BOOK.collection, chainId: CHAIN.POLYGON, tokenId: "42" }, priceWei: manaFromWhole(3), expiresAtMs: Date.now() + 86_400_000, terms, wait: noWait });
      await expect(send()).rejects.not.toBeInstanceOf(OfferUnderWayError);
      expect((await send()).id).toBe("t-1");
    } finally {
      setShopClient(null);
    }
  });

  it("carries a total up to, and never at, all of an approval's bits", () => {
    const max = 2n ** 256n - 1n;
    expect(offerTotal({ open: (max - 2n) as ManaWei }, 1n)).toBe(max - 1n);
    expect(offerTotal({ open: (max - 1n) as ManaWei }, 1n)).toBeNull();
    expect(offerTotal({ open: max as ManaWei }, 1n)).toBeNull();
    expect(offerTotal({ open: 0n as ManaWei }, 0n)).toBeNull();
  });

  describe("the wallet that signs the approval", () => {
    const { address } = fakeWallet();
    const terms = { account: address.toLowerCase(), chainId: CHAIN.POLYGON, spender: MARKET, open: manaFromWhole(100), allowance: 0n };
    const approve = (over: { spender?: string; amount?: bigint; from?: string; token?: ReturnType<typeof manaToken> } = {}) =>
      metaTransactionTypedData(over.token ?? manaToken(CHAIN.POLYGON), "collection", over.from ?? terms.account, 0n, encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [(over.spender ?? MARKET) as Hex, over.amount ?? manaFromWhole(180)] }));
    const sign = async (typed: unknown, from = terms.account) => {
      const request = vi.fn(async () => "0xsigned");
      const answer = approvingOnly({ request } as never, terms, manaFromWhole(180)).request({ method: "eth_signTypedData_v4", params: [from, JSON.stringify(typed, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))] });
      return { answer, request };
    };

    it("signs the approval that was shown", async () => {
      const { answer } = await sign(approve());
      await expect(answer).resolves.toBe("0xsigned");
    });

    it.each([
      ["a wei more", approve({ amount: manaFromWhole(180) + 1n })],
      ["all the MANA there is", approve({ amount: 2n ** 256n - 1n })],
      ["another contract to take it", approve({ spender: BOOK.creator })],
      ["another account", approve({ from: BOOK.creator.toLowerCase() })],
      ["another token", approve({ token: latestOffChainMarketplace(CHAIN.POLYGON) })],
      ["another chain", approve({ token: { ...manaToken(CHAIN.POLYGON), chainId: CHAIN.AMOY } })],
      ["something else", { primaryType: "Trade", domain: {}, message: {} }],
    ])("refuses %s", async (_, typed) => {
      const { answer, request } = await sign(typed);
      await expect(answer).rejects.toThrow(/isn't the approval you were shown/);
      expect(request).not.toHaveBeenCalled();
    });

    it("says which account it is on", async () => {
      const request = vi.fn(async () => [terms.account]);
      await expect(approvingOnly({ request } as never, terms, 1n).request({ method: "eth_accounts" })).resolves.toEqual([terms.account]);
    });

    describe("once its owner chose to pay the fee", () => {
      const send = async (over: Record<string, string> = {}, amount = manaFromWhole(180)) => {
        const request = vi.fn(async () => "0xhash");
        const data = encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [terms.spender as Hex, amount] });
        const tx = { from: terms.account, to: manaToken(CHAIN.POLYGON).address, data, ...over };
        return { request, answer: approvingOnly({ request } as never, terms, manaFromWhole(180), true).request({ method: "eth_sendTransaction", params: [tx] }) };
      };

      it("sends the approval that was shown", async () => {
        await expect((await send()).answer).resolves.toBe("0xhash");
      });

      it.each([
        ["another amount", () => send({}, manaFromWhole(181))],
        ["another account", () => send({ from: BOOK.creator })],
        ["another contract", () => send({ to: BOOK.collection })],
        ["a value with it", () => send({ value: "0x1" })],
      ])("refuses %s", async (_, asked) => {
        const { request, answer } = await asked();
        await expect(answer).rejects.toThrow(/isn't the approval you were shown/);
        expect(request).not.toHaveBeenCalled();
      });

      it("signs nothing", async () => {
        const request = vi.fn();
        await expect(approvingOnly({ request } as never, terms, 1n, true).request({ method: "eth_signTypedData_v4", params: [] })).rejects.toThrow(/isn't the approval you were shown/);
      });
    });

    it.each(["eth_sendTransaction", "eth_sign", "eth_signTypedData", "personal_sign", "wallet_sendCalls", "wallet_switchEthereumChain"])("refuses %s", async (method) => {
      const request = vi.fn();
      await expect(approvingOnly({ request } as never, terms, 1n).request({ method, params: [] })).rejects.toThrow(/isn't the approval you were shown/);
      expect(request).not.toHaveBeenCalled();
    });
  });

  const TOKEN = { contractAddress: BOOK.collection, tokenId: "105312", chainId: CHAIN.POLYGON };

  it("refuses a bid on another token than the one its owner is giving, before any wallet work", async () => {
    const wallet = fakeWallet();
    for (const other of [{ tokenId: "105313" }, { contractAddress: BOOK.creator }, { chainId: CHAIN.ETHEREUM }]) {
      await expect(acceptBid({ review: freshReview(), checkToken: offSale, approvalShown: true, provider: wallet, account: wallet.address, bid: { ...LEGACY_BID_ROW, seller: wallet.address }, token: { ...TOKEN, ...other }, wait: noWait })).rejects.toThrow(OfferMismatchError);
    }
    expect(wallet.sent).toEqual([]);
  });

  describe("accepting a signed offer", () => {
    const PRICE = manaFromWhole(8) as bigint;
    const FINGERPRINT = `0x${"ab".repeat(32)}`;

    const versions = deployedOffChainMarketplaces(CHAIN.POLYGON).map((m) => String(m.address));
    const [NEWEST, OLDER] = [versions[0]!, versions[1]!];

    /**
     * The owner accepts an 8 MANA offer made for `market`, whose trade the node answers as `over` makes it. `approved` are
     * the marketplaces the owner let move these tokens already. `onRead`: the approval was read. `signIn`: the owner's
     * sign-in as the attempt starts; `onTradeRead`: the node is answering the trade.
     */
    async function accept(
      over: (trade: Trade) => unknown,
      { chainId = CHAIN.POLYGON, market = chainId === CHAIN.POLYGON ? NEWEST : latestOffChainMarketplace(chainId).address, approved = [market], fingerprint, steps, onRead, onWallet, pending, counts, failFirstSend, bound, signIn, onTradeRead, reported = false, checkToken = offSale, buyer = () => ({ holds: PRICE, allows: PRICE }), readTimeoutMs, head }: { /** What the bidder holds and lets `market` take, as of the block each read names. */ buyer?: (block: number | null) => { holds: bigint | typeof STALL; allows: bigint }; /** How long each chain read may take. */ readTimeoutMs?: number; /** The newest block of the node that answers each time. */ head?: () => number; /** Whether the token is on sale, as each read before a write finds it. */ checkToken?: () => Promise<void>; reported?: boolean; chainId?: ChainId; market?: string; approved?: string[]; fingerprint?: string; steps?: AcceptStep[]; onRead?: () => void; onWallet?: (method: string) => void; pending?: Set<string>; counts?: { latest: number; pending: number }; failFirstSend?: unknown; bound?: (intent: ConfirmedIntent) => void; signIn?: (owner: string) => void; onTradeRead?: (owner: string) => void } = {},
    ) {
      const asked: string[] = [];
      relayed = [];
      const bidder = fakeWallet({ key: `0x${"77".repeat(32)}` });
      const owner = fakeWallet({ chainId });
      if (failFirstSend !== undefined) owner.failNext("eth_sendTransaction", failFirstSend);
      const target = { contractAddress: BOOK.collection, chainId, tokenId: "105312" };
      restore = fakeChain({
        contracts: {
          [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
          [market]: { abi: MARKETPLACE_ABI, answer: () => 0n },
          [manaToken(chainId).address]: {
            abi: ERC20_ABI,
            answer: (fn, args, block) => {
              // Only the offer's bidder, and what it lets the marketplace of the offer take.
              expect(lower(args)).toEqual([bidder.address, ...(fn === "allowance" ? [market] : [])].map((a) => a.toLowerCase()));
              return fn === "balanceOf" ? buyer(block).holds : buyer(block).allows;
            },
          },
          [BOOK.collection]: {
            abi: [...ERC721_ABI, ...COLLECTION_V2_ABI],
            answer: (fn, args) => {
              if (fn !== "isApprovedForAll") return 0n;
              asked.push(String(args[1]).toLowerCase());
              onRead?.();
              return approved.includes(String(args[1]).toLowerCase());
            },
          },
        },
        pending,
        counts,
        head,
      });
      const signed = await createBidTrade({ provider: bidder, review: freshReview(), asset: target, priceWei: PRICE, expiresAtMs: Date.now() + 86_400_000, fingerprint });
      const offer = bid({ id: "b9", fingerprint: fingerprint ?? "", tradeId: "t-9", bidder: bidder.address, seller: owner.address, price: PRICE.toString(), tradeContractAddress: market, chainId });
      const trade: Trade = { ...signed, id: "t-9", contract: market };
      const { setShopClient } = await import("@play/shop/api");
      const { fakeShop } = await import("../testing");
      setShopClient(fakeShop([{ method: "GET", path: /^\/v1\/trades\/t-9$/, reply: () => (onTradeRead?.(owner.address), over(trade) === null ? { status: 404, body: { ok: false, message: "not found" } } : { body: { ok: true, data: over(trade) } }) }, { method: "GET", path: /^\/v1\/reported-tokens\/\d+\/0x[0-9a-f]{40}\/105312$/, reply: () => ({ body: { ok: true, data: { reported } } }) }]).client);
      // Each request the owner's wallet is asked, as it starts.
      const provider: Eip1193Provider = { request: (request) => (onWallet?.(request.method), owner.request(request)) };
      // `bound`: a wallet with a bound entry, as the in-app one has, which only a confirmed operation reaches.
      if (bound) registerBoundSigner(provider, async (from, typed, intent) => (bound(intent), (await owner.request({ method: "eth_signTypedData_v4", params: [from, JSON.stringify(typed)] })) as string));
      signIn?.(owner.address);
      const hash = await acceptBid({ review: freshReview(), checkToken, approvalShown: true, provider, account: owner.address, bid: offer, token: { ...TOKEN, chainId }, wait: { ...noWait, readTimeoutMs }, onStep: (step) => steps?.push(step) })
        .then((h) => ({ hash: h }), (error: unknown) => ({ error }))
        .finally(() => setShopClient(null));
      const [asksCollection, acceptances] = [true, false].map((of) => relayed.filter((tx) => (tx.params[0].toLowerCase() === BOOK.collection.toLowerCase()) === of));
      const approvals = asksCollection!.map((tx) => lower(decodeFunctionData({ abi: ERC721_ABI, data: relayedCall(tx) }).args));
      // On Polygon the relay sends the acceptance, on Ethereum the owner's wallet.
      const accepted = [...acceptances!.map((tx) => ({ to: tx.params[0], data: relayedCall(tx) })), ...owner.sent];
      return { ...hash, sends: owner.sent.length + relayed.length, signs: owner.signed.length, asked, approvals, acceptedOn: accepted.map((tx) => tx.to.toLowerCase()), accepted };
    }
    const sent = (t: Trade, over: object) => ({ ...t, sent: [{ ...t.sent[0]!, ...over }] });
    const received = (t: Trade, over: object) => ({ ...t, received: [{ ...t.received[0]!, ...over }] });

    it("sends the offer its owner confirmed", async () => {
      const done = await accept((t) => t);
      expect(done).not.toHaveProperty("error");
      expect([done.sends, done.acceptedOn]).toEqual([1, [NEWEST]]);
    });

    it.each([
      ["without the permission, which is never asked for, on Polygon", [] as string[], CHAIN.POLYGON],
      ["without the permission, which is never asked for, on Ethereum", [] as string[], CHAIN.ETHEREUM],
      ["with the permission held", [NEWEST], CHAIN.POLYGON],
    ] as const)("sends nothing for a token reported as stolen, %s", async (_, approved, chainId) => {
      const steps: AcceptStep[] = [];
      const refused = await accept((t) => t, { reported: true, approved: [...approved], chainId, steps });
      expect((refused as { error?: unknown }).error).toBeInstanceOf(ReportedTokenError);
      expect([refused.sends, refused.signs, refused.approvals]).toEqual([0, 0, []]);
      expect(steps).not.toContain("approve");
    });

    describe.each<[string, { holds: bigint; allows: bigint }, string]>([
      ["holds one wei less than it offered", { holds: PRICE - 1n, allows: PRICE }, "balance"],
      ["lets the marketplace take one wei less", { holds: PRICE, allows: PRICE - 1n }, "permission"],
      ["does both", { holds: 0n, allows: 0n }, "both"],
    ])("when its bidder %s", (_, buyer, short) => {
      it.each<[string, Parameters<typeof accept>[1]]>([
        ["with the permission held", {}],
        ["without the permission, which is never asked for", { approved: [] }],
        ["for an offer on an older marketplace", { market: OLDER }],
        ["on Ethereum", { chainId: CHAIN.ETHEREUM }],
      ])("asks nothing of the wallet, %s", async (_when, where) => {
        const steps: AcceptStep[] = [];
        const refused = await accept((t) => t, { ...where, steps, buyer: () => buyer });
        expect((refused as { error?: unknown }).error).toMatchObject({ name: "BidderShortError", short });
        expect([refused.sends, refused.signs, steps]).toEqual([0, 0, []]);
      });

      it("accepts nothing once that is so after the permission was given", async () => {
        const refused = await accept((t) => t, { approved: [], buyer: () => (relayed.length > 0 ? buyer : { holds: PRICE, allows: PRICE }) });
        expect((refused as { error?: unknown }).error).toMatchObject({ name: "BidderShortError", short });
        expect([refused.approvals.length, refused.acceptedOn]).toEqual([1, []]);
      });
    });

    describe.each<[string, () => { holds: typeof STALL; allows: bigint }]>([
      ["fails to be read", () => { throw new Error("down"); }],
      ["never comes", () => ({ holds: STALL, allows: PRICE })],
    ])("when what its bidder can pay %s", (_, buyer) => {
      it.each([
        ["with the permission held", [NEWEST]],
        ["without the permission, which is never asked for", [] as string[]],
      ])("asks nothing of the wallet, %s", async (_when, approved) => {
        const refused = await accept((t) => t, { approved, buyer, readTimeoutMs: 50 });
        expect((refused as { error?: unknown }).error).toBeInstanceOf(Error);
        expect((refused as { error?: unknown }).error).not.toBeInstanceOf(BidderShortError);
        expect([refused.sends, refused.signs]).toEqual([0, 0]);
      });
    });

    it("reads what its bidder can pay as of one block, no older than the last one the page saw something mined in", async () => {
      noteMined(CHAIN.POLYGON, 100n);
      const heads = [98, 99];
      const blocks: (number | null)[] = [];
      // A node behind still has the MANA that the bidder spent by block 100.
      const refused = await accept((t) => t, { head: () => heads.shift() ?? 100, buyer: (block) => (blocks.push(block), { holds: block === 100 ? 0n : PRICE, allows: PRICE }) });
      expect((refused as { error?: unknown }).error).toMatchObject({ short: "balance" });
      expect([blocks, refused.sends]).toEqual([[100, 100], 0]);
    });

    describe.each<[string, Error]>([
      ["is on sale", new TokenListedError()],
      ["can't be told not to be on sale", new Error("down")],
    ])("when the token %s", (_, found) => {
      it.each([
        ["without the permission, which is never asked for", [] as string[]],
        ["with the permission held", [NEWEST]],
      ])("sends nothing, %s", async (_when, approved) => {
        const refused = await accept((t) => t, { approved, checkToken: () => Promise.reject(found) });
        expect((refused as { error?: unknown }).error).toBe(found);
        expect([refused.sends, refused.signs, refused.approvals]).toEqual([0, 0, []]);
      });

      it("accepts nothing once that is read after the permission was given", async () => {
        const refused = await accept((t) => t, { approved: [], checkToken: async () => { if (relayed.length > 0) throw found; } });
        expect((refused as { error?: unknown }).error).toBe(found);
        expect([refused.approvals, refused.acceptedOn]).toEqual([[[NEWEST, true]], []]);
      });
    });

    it.each<[string, (t: Trade) => unknown]>([
      ["names nobody to give the token to", (t) => received(t, { beneficiary: undefined })],
      ["leaves who gets the token empty", (t) => received(t, { beneficiary: "0x0000000000000000000000000000000000000000" })],
      ["writes its addresses with their checksum", (t) => ({ ...received(t, { contractAddress: getAddress(BOOK.collection) }), contract: getAddress(NEWEST) })],
      ["writes that it carries no fingerprint", (t) => received(t, { extra: "0x" })],
      ["writes that it names no buyers with zeros", (t) => ({ ...t, checks: { ...t.checks, allowedRoot: `0x${"00".repeat(32)}` } })],
      ["took effect a moment ago", (t) => ({ ...t, checks: { ...t.checks, effective: Date.now() - 1000 } })],
      ["takes effect this very second", (t) => ({ ...t, checks: { ...t.checks, effective: Math.floor(Date.now() / 1000) * 1000 } })],
    ])("sends it when the trade %s", async (_, over) => {
      const done = await accept(over);
      expect(done).not.toHaveProperty("error");
      expect(done.acceptedOn).toEqual([NEWEST]);
    });

    it("sends an offer on an Estate with the fingerprint its owner confirmed, however it is written", async () => {
      const done = await accept((t) => received(t, { extra: FINGERPRINT.toUpperCase().replace("0X", "0x") }), { fingerprint: FINGERPRINT });
      expect(done).not.toHaveProperty("error");
      const [[trade]] = decodeFunctionData({ abi: MARKETPLACE_ABI, data: done.accepted[0]!.data }).args as unknown as [[{ received: { extra: string }[] }]];
      expect(trade.received.map((leg) => leg.extra.toLowerCase())).toEqual([FINGERPRINT]);
    });

    it.each([
      ["another one", `0x${"cd".repeat(32)}`],
      ["none", ""],
    ])("sends nothing when the offer on an Estate was confirmed with a fingerprint and carries %s", async (_, extra) => {
      const refused = await accept((t) => received(t, { extra }), { fingerprint: FINGERPRINT, approved: [] });
      expect((refused as { error?: unknown }).error).toBeInstanceOf(OfferMismatchError);
      expect([refused.sends, refused.signs, refused.asked]).toEqual([0, 0, []]);
    });

    it.each<[string, unknown]>([
      ["is missing", undefined],
      ["is text", "soon"],
      ["is a fraction", Date.now() + 86_400_000.5],
      ["is past what a number holds", Number.MAX_SAFE_INTEGER + 1],
    ])("asks for no approval when the trade's expiry %s", async (_, expiration) => {
      const refused = await accept((t) => ({ ...t, checks: { ...t.checks, expiration } }), { approved: [] });
      expect((refused as { error?: unknown }).error).toBeInstanceOf(OfferMismatchError);
      expect([refused.sends, refused.signs, refused.asked]).toEqual([0, 0, []]);
    });

    it.each<[string, (t: Trade) => unknown]>([
      ["expires within this very second", (t) => ({ ...t, checks: { ...t.checks, expiration: Math.floor(Date.now() / 1000) * 1000 + 999 } })],
      ["expired while its owner confirmed it", (t) => ({ ...t, checks: { ...t.checks, expiration: Date.now() - 1 } })],
      ["isn't there any more", () => null],
    ])("asks for no approval when the offer %s", async (_, over) => {
      const refused = await accept(over, { approved: [] });
      expect((refused as { error?: unknown }).error).toBeInstanceOf(OfferClosedError);
      expect([refused.sends, refused.signs, refused.asked]).toEqual([0, 0, []]);
    });

    it.each<[string, (t: Trade) => unknown]>([
      ["takes effect later", (t) => ({ ...t, checks: { ...t.checks, effective: Date.now() + 3_600_000 } })],
      ["takes effect past what clocks differ by", (t) => ({ ...t, checks: { ...t.checks, effective: Date.now() + EFFECTIVE_SKEW_MS + 60_000 } })],
      ["has no date it takes effect", (t) => ({ ...t, checks: { ...t.checks, effective: "now" } })],
      ["names the accounts that may take it", (t) => ({ ...t, checks: { ...t.checks, allowedRoot: `0x${"12".repeat(32)}` } })],
      ["asks the chain more first", (t) => ({ ...t, checks: { ...t.checks, externalChecks: [{ contractAddress: BOOK.creator, selector: "0x12345678", value: "0x", required: true }] } })],
    ])("asks for no approval when the offer %s, which the marketplace would refuse once it was paid for", async (_, over) => {
      const refused = await accept(over, { approved: [] });
      expect((refused as { error?: unknown }).error).toBeInstanceOf(OfferConditionsError);
      expect([refused.sends, refused.signs, refused.asked]).toEqual([0, 0, []]);
    });

    it("asks for no second permission while the first is still confirming, and says it is the permission that is", async () => {
      // The relay's hash for the permission never gets a receipt in this test.
      const pending = new Set([`0x${"e".repeat(64)}`]);
      const first: AcceptStep[] = [];
      const ran = await accept((t) => t, { approved: [], steps: first, pending });
      expect((ran as { error?: unknown }).error).toMatchObject({ name: "TxPendingError", txHash: `0x${"e".repeat(64)}` });
      expect([ran.signs, ran.approvals, ran.acceptedOn, first]).toEqual([1, [[NEWEST, true]], [], ["approve"]]);

      const again: AcceptStep[] = [];
      const second = await accept((t) => t, { approved: [], steps: again, pending });
      expect((second as { error?: unknown }).error).toMatchObject({ name: "TxPendingError", txHash: `0x${"e".repeat(64)}` });
      // Nothing signed or relayed this time, and the dialog is told the permission's step, not the acceptance's.
      expect([second.sends, second.signs, second.acceptedOn, again]).toEqual([0, 0, [], ["approve"]]);
    });

    it("says it is the permission when an earlier one on Ethereum may have gone out, and sends nothing", async () => {
      // The wallet disconnects as it is asked for the permission, and another transaction of the owner's waits at the node.
      const counts = { latest: 7, pending: 8 };
      const first: AcceptStep[] = [];
      const ran = await accept((t) => t, { chainId: CHAIN.ETHEREUM, approved: [], steps: first, counts, failFirstSend: Object.assign(new Error("Disconnected"), { code: 4900 }) });
      expect([ran.sends, ran.acceptedOn, first]).toEqual([0, [], ["approve"]]);

      const again: AcceptStep[] = [];
      const second = await accept((t) => t, { chainId: CHAIN.ETHEREUM, approved: [], steps: again, counts });
      expect((second as { error?: unknown }).error).toBeInstanceOf(OutcomeUnknownError);
      // Nothing sent this time, and the dialog is told the permission's step, not the acceptance's.
      expect([second.sends, second.acceptedOn, again]).toEqual([0, [], ["approve"]]);
    });

    it("asks again for a permission whose relay answer was lost, at the same nonce, and accepts", async () => {
      // The relay is handed the first permission, and its answer never comes back.
      const relay = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        await relay(url, init);
        throw new TypeError("Failed to fetch");
      }) as typeof fetch;
      const ran = await accept((t) => t, { approved: [] });
      globalThis.fetch = relay;
      expect([ran.signs, ran.acceptedOn]).toEqual([1, []]);

      const steps: AcceptStep[] = [];
      const second = await accept((t) => t, { approved: [], steps });
      expect(second).not.toHaveProperty("error");
      // The permission and the acceptance.
      expect([second.signs, second.approvals, second.acceptedOn, steps]).toEqual([2, [[NEWEST, true]], [NEWEST], ["approve", "accept"]]);
    });

    it("sends no acceptance of an offer that ran out while its approval was confirming", async () => {
      const real = Date.now.bind(Date);
      // An hour passes once the relay has the approval.
      vi.spyOn(Date, "now").mockImplementation(() => real() + (relayed.length > 0 ? 3_600_000 : 0));
      onTestFinished(() => void vi.restoreAllMocks());
      const steps: AcceptStep[] = [];
      const ran = await accept((t) => ({ ...t, checks: { ...t.checks, expiration: real() + 60_000 } }), { approved: [], steps });
      expect((ran as { error?: unknown }).error).toBeInstanceOf(OfferClosedError);
      expect([ran.approvals, ran.acceptedOn, steps]).toEqual([[[NEWEST, true]], [], ["approve"]]);
    });

    it.each<[string, string[]]>([
      ["the marketplace holds it", [NEWEST]],
      ["it is missing", []],
    ])("asks for nothing and sends nothing when the offer runs out while the approval is read and %s", async (_, approved) => {
      const real = Date.now.bind(Date);
      let reads = 0;
      // Five seconds pass in the read of the approval, past the offer's expiry.
      vi.spyOn(Date, "now").mockImplementation(() => real() + (reads > 0 ? 5_000 : 0));
      onTestFinished(() => void vi.restoreAllMocks());
      const steps: AcceptStep[] = [];
      const ran = await accept((t) => ({ ...t, checks: { ...t.checks, expiration: real() + 2_000 } }), { approved, steps, onRead: () => reads++ });
      expect((ran as { error?: unknown }).error).toBeInstanceOf(OfferClosedError);
      expect([ran.sends, ran.signs, ran.approvals, ran.acceptedOn, steps]).toEqual([0, 0, [], [], []]);
    });

    it.each<[string, string[], string, number, AcceptStep[]]>([
      ["reads its account before it is asked to sign the acceptance, with the permission held", [NEWEST], "eth_accounts", 2, ["accept"]],
      ["reads its account before it is asked to sign the missing permission", [], "eth_accounts", 2, ["approve"]],
    ])("asks for nothing and sends nothing when the offer runs out while the wallet %s", async (_, approved, method, nth, expected) => {
      const real = Date.now.bind(Date);
      let seen = 0;
      // Three seconds pass in that read, past an expiry two seconds away.
      vi.spyOn(Date, "now").mockImplementation(() => real() + (seen >= nth ? 3_000 : 0));
      onTestFinished(() => void vi.restoreAllMocks());
      const steps: AcceptStep[] = [];
      const ran = await accept((t) => ({ ...t, checks: { ...t.checks, expiration: real() + 2_000 } }), { approved, steps, onWallet: (m) => void (m === method && seen++) });
      const { error } = ran as { error?: unknown };
      expect(error).toBeInstanceOf(OfferClosedError);
      expect((error as OfferClosedError).permissionAnswered).toBe(false);
      expect([ran.sends, ran.signs, ran.approvals, ran.acceptedOn, steps]).toEqual([0, 0, [], [], expected]);
    });

    it("hands the relay no permission the wallet signed once the offer had run out", async () => {
      const real = Date.now.bind(Date);
      let signing = false;
      // Three seconds pass while the owner signs the permission, past an expiry two seconds away.
      vi.spyOn(Date, "now").mockImplementation(() => real() + (signing ? 3_000 : 0));
      onTestFinished(() => void vi.restoreAllMocks());
      const steps: AcceptStep[] = [];
      const ran = await accept((t) => ({ ...t, checks: { ...t.checks, expiration: real() + 2_000 } }), { approved: [], steps, onWallet: (m) => void (m === "eth_signTypedData_v4" && (signing = true)) });
      const { error } = ran as { error?: unknown };
      expect(error).toBeInstanceOf(OfferClosedError);
      // The wallet was asked: the owner is told that the offer ran out after it.
      expect((error as OfferClosedError).permissionAnswered).toBe(true);
      expect([ran.sends, ran.signs, ran.approvals, ran.acceptedOn, steps]).toEqual([0, 1, [], [], ["approve"]]);
    });

    it.each<[string, string[]]>([
      ["the marketplace holds it", [NEWEST]],
      ["it is missing", []],
    ])("asks for nothing and sends nothing for an offer that starts in a moment when %s, so it can be tried again", async (_, approved) => {
      const steps: AcceptStep[] = [];
      // The marketplace refuses it even a second early, and this device's clock may be the one behind.
      const ran = await accept((t) => ({ ...t, checks: { ...t.checks, effective: Date.now() + 2 * 60_000 } }), { approved, steps });
      expect((ran as { error?: unknown }).error).toBeInstanceOf(OfferNotYetEffectiveError);
      expect([ran.sends, ran.signs, ran.approvals, ran.acceptedOn, steps]).toEqual([0, 0, [], [], []]);
    });

    it("says that the wallet is asked for the approval only when it is missing", async () => {
      const [held, missing]: AcceptStep[][] = [[], []];
      await accept((t) => t, { steps: held });
      await accept((t) => t, { approved: [], steps: missing });
      expect([held, missing]).toEqual([["accept"], ["approve", "accept"]]);
    });

    it("sends nothing for an owner nobody confirmed", async () => {
      const owner = fakeWallet();
      await expect(acceptBid({ review: freshReview(), checkToken: offSale, approvalShown: true, provider: owner, account: "", bid: RECEIVED_BIDS[0]!, token: TOKEN, wait: noWait })).rejects.toBeInstanceOf(WalletAccountChangedError);
      expect([owner.sent, owner.signed, relayed]).toEqual([[], [], []]);
    });

    it("asks the permission of the marketplace the offer names, as its owner confirmed it", async () => {
      for (const market of [NEWEST, OLDER]) {
        const intents: unknown[] = [];
        const done = await accept((t) => t, { market, approved: [], bound: (intent) => void intents.push({ ...intent }) });
        expect(done).not.toHaveProperty("error");
        expect(intents).toEqual([{ kind: "operatorGrant", account: expect.stringMatching(/^0x/), chainId: CHAIN.POLYGON, registry: BOOK.collection.toLowerCase(), operator: market }]);
        expect(done.approvals).toEqual([[market, true]]);
      }
    });

    const session = (token: string) => (address: string) => setThirdwebSession({ token, address });

    it.each([
      ["without the permission", [] as string[]],
      ["holding the permission", [NEWEST]],
    ])("signs and sends nothing of it once its owner signed in again while the offer was read, %s", async (_, approved) => {
      onTestFinished(() => setThirdwebSession(null));
      const intents: unknown[] = [];
      const done = await accept((t) => t, { approved, bound: (intent) => void intents.push(intent), signIn: session("example-session-1"), onTradeRead: session("example-session-2") });
      expect((done as { error?: unknown }).error).toBeInstanceOf(ReviewEndedError);
      expect([intents, done.signs, done.sends, done.approvals]).toEqual([[], 0, 0, []]);
    });

    it.each([
      ["asks for the permission and accepts it, without the permission", [] as string[], [[NEWEST, true]]],
      ["accepts it, holding the permission", [NEWEST], []],
    ])("still under the sign-in it began with as the offer is read, %s", async (_, approved, approvals) => {
      onTestFinished(() => setThirdwebSession(null));
      const kept = await accept((t) => t, { approved, bound: () => {}, signIn: session("example-session-1"), onTradeRead: session("example-session-1") });
      expect(kept).not.toHaveProperty("error");
      expect([kept.approvals, kept.acceptedOn]).toEqual([approvals, [NEWEST]]);
    });

    it("asks about, approves and accepts on the marketplace an older offer was signed for", async () => {
      // The permission the owner confirmed is that marketplace's: a browser wallet asked for it reports no mismatch.
      const reports: IntentMismatchReport[] = [];
      setIntentMismatchReporter((report) => void reports.push(report));
      onTestFinished(() => setIntentMismatchReporter(null));
      // Letting the newest one move the tokens is no use to it.
      const done = await accept((t) => t, { market: OLDER, approved: [NEWEST] });
      expect(done).not.toHaveProperty("error");
      expect(reports).toEqual([]);
      expect(done.asked).toEqual([OLDER]);
      expect(done.approvals).toEqual([[OLDER, true]]);
      expect(done.acceptedOn).toEqual([OLDER]);
      const again = await accept((t) => t, { market: OLDER, approved: [OLDER] });
      expect([again.approvals, again.acceptedOn]).toEqual([[], [OLDER]]);
    });

    it.each<[string, (t: Trade) => unknown]>([
      ["is for another marketplace", (t) => ({ ...t, contract: OLDER })],
      ["is for a contract that is no marketplace", (t) => ({ ...t, contract: BOOK.creator })],
      ["pays one wei less", (t) => sent(t, { amount: (PRICE - 1n).toString() })],
      ["pays one wei more", (t) => sent(t, { amount: (PRICE + 1n).toString() })],
      ["pays an amount that can't be read", (t) => sent(t, { amount: "8 MANA" })],
      ["pays in another token", (t) => sent(t, { contractAddress: BOOK.creator })],
      ["pays what MANA is worth in dollars", (t) => sent(t, { assetType: 2 })],
      ["pays nothing", (t) => ({ ...t, sent: [] })],
      ["pays in two parts", (t) => ({ ...t, sent: [t.sent[0], t.sent[0]] })],
      ["takes another token", (t) => received(t, { tokenId: "105313" })],
      ["carries a fingerprint the offer doesn't", (t) => received(t, { extra: FINGERPRINT })],
      ["takes another collection's", (t) => received(t, { contractAddress: BOOK.creator })],
      ["takes an item, not this token", (t) => received(t, { assetType: 4, itemId: "105312", tokenId: undefined })],
      ["takes a second token too", (t) => ({ ...t, received: [t.received[0], { ...t.received[0]!, tokenId: "105313" }] })],
      ["gives the token to somebody else", (t) => received(t, { beneficiary: BOOK.creator })],
      ["is somebody else's", (t) => ({ ...t, signer: BOOK.creator })],
      ["is on another chain", (t) => ({ ...t, chainId: CHAIN.ETHEREUM })],
      ["is another trade", (t) => ({ ...t, id: "t-10" })],
      ["is a listing", (t) => ({ ...t, type: "public_nft_order" })],
    ])("sends nothing when the offer to send %s", async (_, over) => {
      // Nothing approved yet, so an approval asked for first would show.
      const refused = await accept(over, { approved: [] });
      expect((refused as { error?: unknown }).error).toBeInstanceOf(OfferMismatchError);
      expect([refused.sends, refused.signs, refused.asked]).toEqual([0, 0, []]);
    });
  });

  it("sends the token of a legacy bid to the Bid contract it knows, and to no other the bid names", async () => {
    const wallet = fakeWallet();
    const row = { ...LEGACY_BID_ROW, seller: wallet.address };
    const other = acceptBid({ review: freshReview(), checkToken: offSale, approvalShown: true, provider: wallet, account: wallet.address, bid: { ...row, bidAddress: BOOK.creator }, token: TOKEN, wait: noWait });
    await expect(other).rejects.toThrow(OfferMismatchError);
    expect([wallet.sent, wallet.signed]).toEqual([[], []]);
    restore = fakeChain({ contracts: oldBidChain(row) });
    for (const bidAddress of [undefined, getAddress(LEGACY_BID_ROW.bidAddress!)]) {
      await acceptBid({ review: freshReview(), checkToken: offSale, approvalShown: true, provider: wallet, account: wallet.address, bid: { ...row, bidAddress }, token: TOKEN, wait: noWait });
      const call = decodeFunctionData({ abi: LEGACY_ACCEPT_BID_ABI, data: relayedCall(relayed.at(-1)!) });
      expect(String(call.args[1]).toLowerCase()).toBe(LEGACY_BID_ROW.bidAddress);
    }
    expect([relayed.length, wallet.sent.length]).toEqual([2, 0]);
  });

  it.each([
    ["the relay", undefined],
    ["the wallet its owner pays from", true],
  ])("sends nothing of a legacy bid through %s for a token reported as stolen", async (_, paid) => {
    const wallet = fakeWallet();
    restore = fakeChain({ contracts: oldBidChain(LEGACY_BID_ROW, wallet.address) });
    const { setShopClient } = await import("@play/shop/api");
    const { fakeShop } = await import("../testing");
    setShopClient(fakeShop([{ method: "GET", path: /^\/v1\/reported-tokens\//, reply: () => ({ body: { ok: true, data: { reported: true } } }) }]).client);
    onTestFinished(() => setShopClient(null));
    await expect(acceptBid({ review: freshReview(), checkToken: offSale, approvalShown: true, paid, provider: wallet, account: wallet.address, bid: { ...LEGACY_BID_ROW, seller: wallet.address }, token: TOKEN, wait: noWait })).rejects.toBeInstanceOf(ReportedTokenError);
    expect([wallet.signed, relayed, wallet.sent]).toEqual([[], [], []]);
  });

  it.each<[string, Parameters<typeof legacyBidStub>[1] | null, unknown]>([
    ["pays one wei less", { price: BigInt(LEGACY_BID_ROW.price) - 1n }, OfferMismatchError],
    ["is from another bidder", { bidder: BOOK.creator }, OfferMismatchError],
    ["is another one: its own is gone", { id: `0x${"34".repeat(32)}` }, OfferClosedError],
    ["is none: the token has no bids left", { count: 0n }, OfferClosedError],
    ["is past the token's bids: its own is gone", { count: 3n }, OfferClosedError],
    ["has expired", { expiresAt: 1n }, OfferClosedError],
    ["ends at another time", { expiresAt: BigInt(Math.floor(LEGACY_BID_ROW.expiresAt / 1000)) + 1n }, OfferMismatchError],
    ["can't be read", null, "couldn't check this offer on chain"],
  ])("sends nothing when the legacy bid the Bid contract holds %s", async (_, held, error) => {
    const wallet = fakeWallet();
    restore = fakeChain({ contracts: held ? legacyBidStub(LEGACY_BID_ROW, held) : {} });
    await expect(acceptBid({ review: freshReview(), checkToken: offSale, approvalShown: true, provider: wallet, account: wallet.address, bid: { ...LEGACY_BID_ROW, seller: wallet.address }, token: TOKEN, wait: noWait })).rejects.toThrow(error as string);
    expect([wallet.sent, wallet.signed]).toEqual([[], []]);
  });

  it.each<[string, bigint, bigint, string]>([
    ["holds one wei less than it offered", -1n, 0n, "balance"],
    ["lets the Bid contract take one wei less", 0n, -1n, "permission"],
    ["does both", -1n, -1n, "both"],
  ])("asks nothing of the wallet for a legacy bid whose bidder %s", async (_, held, allowed, short) => {
    const wallet = fakeWallet();
    const price = BigInt(LEGACY_BID_ROW.price);
    const asked: unknown[] = [];
    let now = [price + held, price + allowed] as const;
    const mana: ContractStub = { abi: ERC20_ABI, answer: (fn, args) => (asked.push(...lower(args)), fn === "balanceOf" ? now[0] : now[1]) };
    restore = fakeChain({ contracts: { ...oldBidChain(LEGACY_BID_ROW), [manaToken(LEGACY_BID_ROW.chainId).address]: mana } });
    const accept = () => acceptBid({ review: freshReview(), checkToken: offSale, approvalShown: true, provider: wallet, account: wallet.address, bid: { ...LEGACY_BID_ROW, seller: wallet.address }, token: TOKEN, wait: noWait });
    await expect(accept()).rejects.toMatchObject({ name: "BidderShortError", short });
    expect([wallet.sent, wallet.signed]).toEqual([[], []]);
    expect(new Set(asked)).toEqual(new Set([LEGACY_BID_ROW.bidder.toLowerCase(), LEGACY_BID_ROW.bidAddress!.toLowerCase()]));
    // It goes through once its bidder can pay it.
    now = [price, price];
    await accept();
    expect([relayed.length, wallet.sent.length]).toEqual([1, 0]);
  });

  it("sends nothing of a legacy bid when only its permission is asked for: accepting it is its one request", async () => {
    const wallet = fakeWallet();
    restore = fakeChain({ contracts: oldBidChain(LEGACY_BID_ROW) });
    const offer = { review: freshReview(), checkToken: offSale, provider: wallet, account: wallet.address, bid: { ...LEGACY_BID_ROW, seller: wallet.address }, token: { ...LEGACY_BID_ROW, tokenId: LEGACY_BID_ROW.tokenId! }, wait: noWait };
    await expect(authorizeAcceptance(offer)).rejects.toBeInstanceOf(OfferMismatchError);
    expect([wallet.sent, wallet.signed]).toEqual([[], []]);
    // The same offer goes through once it is accepted.
    await acceptBid({ ...offer, approvalShown: true });
    expect([relayed.length, wallet.sent.length]).toEqual([1, 0]);
  });

  it("refuses a legacy bid on a chain with no Bid contract, saying so", async () => {
    const wallet = fakeWallet();
    const chainId = 424242;
    await expect(acceptBid({ review: freshReview(), checkToken: offSale, approvalShown: true, provider: wallet, account: wallet.address, bid: { ...LEGACY_BID_ROW, chainId }, token: { ...TOKEN, chainId }, wait: noWait })).rejects.toThrow("names no Bid contract");
    expect(wallet.sent).toEqual([]);
  });

  it("accepting a legacy bid sends the token to the Bid contract with the bid id; a trade bid accepts on the marketplace", async () => {
    const wallet = fakeWallet();
    restore = fakeChain({ contracts: oldBidChain(LEGACY_BID_ROW) });
    // A price nobody could have confirmed never reaches the wallet.
    for (const price of ["invalid", "0", undefined as never]) {
      await expect(acceptBid({ review: freshReview(), checkToken: offSale, approvalShown: true, provider: wallet, account: wallet.address, bid: { ...LEGACY_BID_ROW, seller: wallet.address, price }, token: TOKEN, wait: noWait })).rejects.toThrow("can't be read");
    }
    expect(wallet.sent).toEqual([]);
    const hash = await acceptBid({ review: freshReview(), checkToken: offSale, approvalShown: true, provider: wallet, account: wallet.address, bid: { ...LEGACY_BID_ROW, seller: wallet.address }, token: TOKEN, wait: noWait });
    const call = decodeFunctionData({ abi: LEGACY_ACCEPT_BID_ABI, data: relayedCall(relayed[0]!) });
    expect(lower(call.args)).toEqual([wallet.address, LEGACY_BID_ROW.bidAddress, 105312n, LEGACY_BID_ROW.blockchainId]);
    expect([relayed[0]!.params[0], wallet.sent]).toEqual([LEGACY_BID_ROW.contractAddress, []]);
    expect(hash).toBeDefined();
    expect(isBidTrade(RECEIVED_BIDS[0]!)).toBe(true);
    expect(isBidTrade(LEGACY_BID_ROW)).toBe(false);
  });

  it("says that a bid ran out, not that it may have been accepted, when it does as the wallet its owner pays from says its account", async () => {
    const wallet = fakeWallet();
    restore = fakeChain({ contracts: oldBidChain(LEGACY_BID_ROW, wallet.address) });
    onTestFinished(() => void vi.restoreAllMocks());
    const provider = readBeforeSend(wallet, 1, () => void vi.spyOn(Date, "now").mockReturnValue(LEGACY_BID_ROW.expiresAt + 1_000));
    await expect(acceptBid({ review: freshReview(), checkToken: offSale, approvalShown: true, paid: true, provider, account: wallet.address, bid: { ...LEGACY_BID_ROW, seller: wallet.address }, token: TOKEN, wait: noWait })).rejects.toBeInstanceOf(OfferClosedError);
    expect(wallet.sent).toEqual([]);
  });

  it("only the bidder cancels", async () => {
    const wallet = fakeWallet();
    await expect(cancelBid({ review: freshReview(), provider: wallet, bid: RECEIVED_BIDS[0]!, mode: "direct", wait: noWait })).rejects.toBeInstanceOf(WalletAccountChangedError);
    expect(wallet.sent).toHaveLength(0);
  });

  it("archiving a received bid is local and per account", () => {
    resetArchivedBidsForTests();
    localStorage.clear();
    archiveBid(BOOK.buyer, "b1");
    expect(archivedBidIds(BOOK.buyer)).toEqual(["b1"]);
    expect(archivedBidIds(BOOK.reseller)).toEqual([]);
    unarchiveBid(BOOK.buyer, "b1");
    expect(archivedBidIds(BOOK.buyer)).toEqual([]);
  });
});

/** A recipient with a key of its own: the book's synthetic addresses are low ones, where a token is lost. */
const FRIEND = `0x${"5e".repeat(20)}`;

describe("transfers", () => {
  it("refuses a bad, zero or own address before any prompt", () => {
    expect(transferProblem("nope", null)).toBe("invalidAddress");
    expect(transferProblem("0x0000000000000000000000000000000000000000", null)).toBe("lost");
    for (const lost of ["0x0000000000000000000000000000000000000001", "0x000000000000000000000000000000000000dEaD", "0x000000000000000000000000000000000000ffff", "0xdead000000000000000000000000000000000000"]) expect(transferProblem(lost, null), lost).toBe("lost");
    expect(transferProblem("0x0000000000000000000000000000000000010000", null)).toBeNull();
    expect(transferProblem(BOOK.buyer.toUpperCase().replace("0X", "0x"), BOOK.buyer)).toBe("sameAddress");
    expect(transferProblem(FRIEND, BOOK.buyer)).toBeNull();
  });

  it("tells a mistyped address by its capitals, when it has any to tell by", () => {
    const address = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
    expect(transferProblem(address, null)).toBeNull();
    expect(transferProblem(` ${address.replace("F3E9", "F3E8")} `, null)).toBe("mistyped");
    expect(transferProblem(address.replace("0x5aA", "0x5AA"), null)).toBe("mistyped");
    // All in one case says nothing of itself.
    expect(transferProblem(address.toLowerCase().replace("f3e9", "f3e8"), null)).toBeNull();
    expect(transferProblem(`0x${address.slice(2).toUpperCase()}`, null)).toBeNull();
  });

  it("relays a Polygon collection transfer; sends a NAME on Ethereum from the wallet, on its chain only", async () => {
    const wallet = fakeWallet({ chainId: CHAIN.POLYGON });
    restore = fakeChain({ contracts: { [BOOK.collection]: { abi: COLLECTION_V2_ABI, answer: () => 0n } } });
    await transferItem({ review: freshReview(), account: wallet.address, provider: wallet, contractAddress: BOOK.collection, chainId: CHAIN.POLYGON, tokenId: "42", to: FRIEND, wait: noWait });
    const inner = decodeFunctionData({ abi: ERC721_ABI, data: decodeFunctionData({ abi: COLLECTION_V2_ABI, data: relayed[0]!.params[1] }).args![1] as Hex });
    expect([inner.functionName, ...(lower(inner.args) as unknown[])]).toEqual(["safeTransferFrom", wallet.address, FRIEND, 42n]);
    expect(wallet.sent).toHaveLength(0);

    await expect(
      transferItem({ review: freshReview(), account: wallet.address, provider: wallet, contractAddress: BOOK.registrar.contract, chainId: CHAIN.ETHEREUM, tokenId: "42", to: FRIEND, collection: false, wait: noWait }),
    ).rejects.toBeInstanceOf(WrongNetworkError);
    wallet.chainId = CHAIN.ETHEREUM;
    await transferItem({ review: freshReview(), account: wallet.address, provider: wallet, contractAddress: BOOK.registrar.contract, chainId: CHAIN.ETHEREUM, tokenId: "42", to: FRIEND, collection: false, wait: noWait });
    expect(decodeFunctionData({ abi: ERC721_ABI, data: wallet.sent[0]!.data }).functionName).toBe("safeTransferFrom");
  });
});

/** Another account the wallet may switch to. */
const FRIEND_ELSE = `0x${"6f".repeat(20)}`;

describe("what is at the address a token goes to", () => {
  const TO = FRIEND;
  const terms = { chainId: CHAIN.POLYGON, contractAddress: BOOK.collection, tokenId: "42", from: BOOK.buyer, to: TO };
  const reverts = () => {
    throw new RpcError("execution reverted: ERC721: transfer to non ERC721Receiver implementer", 3);
  };
  /** A collection that answers each transfer as told, with `code` at the recipient. */
  /** `code`: what is at the recipient; null for a chain that doesn't answer it. `elsewhere`: the same on the other chain. */
  const collection = (answers: { safe?: () => unknown; plain?: () => unknown; code?: Hex | null; elsewhere?: Hex | null }) =>
    (restore = fakeChain({
      chainId: CHAIN.POLYGON,
      ...(answers.code === null ? {} : { code: answers.code ? { [TO.toLowerCase()]: answers.code } : {} }),
      ...(answers.elsewhere === null ? {} : { elsewhere: answers.elsewhere ? { [TO.toLowerCase()]: answers.elsewhere } : {} }),
      contracts: { [BOOK.collection]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "safeTransferFrom" ? answers.safe?.() : fn === "transferFrom" ? answers.plain?.() : 0n) } },
    }));

  it.each<[string, Parameters<typeof collection>[0], { contract: boolean | null; refuses: boolean | null; onOtherChain: boolean | null }]>([
    ["an account", {}, { contract: false, refuses: false, onOtherChain: false }],
    ["a contract that takes it", { code: "0x6001" }, { contract: true, refuses: false, onOtherChain: false }],
    ["a contract that can't", { code: "0x6001", safe: reverts }, { contract: true, refuses: true, onOtherChain: false }],
    ["an account that borrows code", { code: `0xEF0100${"11".repeat(20)}` as Hex }, { contract: false, refuses: false, onOtherChain: false }],
    ["an account whose borrowed code can't take it", { code: `0xef0100${"11".repeat(20)}`, safe: reverts }, { contract: false, refuses: true, onOtherChain: false }],
    ["a contract only on Ethereum", { elsewhere: "0x6001" }, { contract: false, refuses: false, onOtherChain: true }],
    ["a contract on both", { code: "0x6001", elsewhere: "0x6001" }, { contract: true, refuses: false, onOtherChain: false }],
    ["an account that borrows code on Ethereum", { elsewhere: `0xef0100${"11".repeat(20)}` }, { contract: false, refuses: false, onOtherChain: false }],
    // Nothing says this side is empty, so nothing is told of the other.
    ["a contract on Ethereum, with no answer here", { code: null, elsewhere: "0x6001" }, { contract: null, refuses: false, onOtherChain: false }],
    // Neither call goes: it is the token, or who has it.
    ["a contract, for a token that can't move", { code: "0x6001", safe: reverts, plain: reverts }, { contract: true, refuses: false, onOtherChain: false }],
  ])("tells %s", async (_, answers, expected) => {
    collection(answers);
    expect(await readRecipient(terms)).toEqual(expected);
  });

  const down = () => {
    throw new RpcError("RPC eth_call answered 502", 502);
  };
  it.each<[string, Parameters<typeof collection>[0], { contract: boolean | null; refuses: boolean | null; onOtherChain: boolean | null }]>([
    ["the code, and still tells a refusal", { code: null, safe: reverts }, { contract: null, refuses: true, onOtherChain: false }],
    ["the code, and still tells it takes it", { code: null }, { contract: null, refuses: false, onOtherChain: false }],
    ["the calls, and still tells a contract", { code: "0x6001", safe: down, plain: down }, { contract: true, refuses: null, onOtherChain: false }],
    ["the safe call alone", { code: "0x6001", safe: down }, { contract: true, refuses: null, onOtherChain: false }],
    ["the plain call, after the safe one reverted", { code: "0x6001", safe: reverts, plain: down }, { contract: true, refuses: null, onOtherChain: false }],
    ["anything", { code: null, safe: down, plain: down }, { contract: null, refuses: null, onOtherChain: false }],
    // Nothing is here, so a contract there may be the only one: that it is unknown is told.
    ["the other chain, with nothing here", { elsewhere: null }, { contract: false, refuses: false, onOtherChain: null }],
    ["the other chain, with a contract here", { code: "0x6001", elsewhere: null }, { contract: true, refuses: false, onOtherChain: false }],
  ])("tells what it read when the chain doesn't answer %s", async (_, answers, expected) => {
    collection(answers);
    expect(await readRecipient(terms)).toEqual(expected);
  });

  it("doesn't wait for the other chain before it sends: the review told that already", async () => {
    const calls: { chainId: number; method: string; params: unknown[] }[] = [];
    restore = fakeChain({ chainId: CHAIN.POLYGON, code: {}, calls, contracts: { [BOOK.collection]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: () => 0n } } });
    const wallet = fakeWallet({ chainId: CHAIN.POLYGON });
    await transferItem({ review: freshReview(), account: wallet.address, provider: wallet, contractAddress: BOOK.collection, chainId: CHAIN.POLYGON, tokenId: "42", to: TO, wait: noWait });
    expect(calls.filter((c) => c.method === "eth_getCode").map((c) => c.chainId)).toEqual([CHAIN.POLYGON]);
  });

  it("asks nobody to sign for a recipient that refuses it, though its code wasn't read", async () => {
    collection({ code: null, safe: reverts });
    const wallet = fakeWallet({ chainId: CHAIN.POLYGON });
    await expect(transferItem({ review: freshReview(), account: wallet.address, provider: wallet, contractAddress: BOOK.collection, chainId: CHAIN.POLYGON, tokenId: "42", to: TO, wait: noWait })).rejects.toBeInstanceOf(RecipientRefusesError);
    expect([wallet.signed, wallet.sent, relayed]).toEqual([[], [], []]);
  });

  it.each<[string, number, boolean]>([
    ["the relay on Polygon", CHAIN.POLYGON, true],
    ["the wallet on Polygon", CHAIN.POLYGON, false],
    ["the wallet on Ethereum", CHAIN.ETHEREUM, false],
  ])("asks nothing of %s once the wallet switched accounts while the recipient was read", async (_, chainId, gasless) => {
    collection({ code: "0x" });
    const wallet = fakeWallet({ chainId });
    const ask = wallet.request.bind(wallet);
    let asked = 0;
    // The first answer is the account the transfer was made for; the wallet answers another one after that.
    wallet.request = async (request: { method: string; params?: unknown }) => (request.method === "eth_accounts" && asked++ > 0 ? [FRIEND_ELSE] : ask(request as never));
    await expect(transferItem({ review: freshReview(), account: wallet.address, provider: wallet, contractAddress: BOOK.collection, chainId: chainId as never, tokenId: "42", to: TO, gasless, collection: true, wait: noWait })).rejects.toBeInstanceOf(WalletAccountChangedError);
    expect([wallet.signed, wallet.sent, relayed]).toEqual([[], [], []]);
  });

  it.each<[string, number, boolean]>([
    ["the relay on Polygon", CHAIN.POLYGON, true],
    ["the wallet on Polygon", CHAIN.POLYGON, false],
    ["the wallet on Ethereum", CHAIN.ETHEREUM, false],
  ])("asks nothing of %s when the wallet answers another account than the reviewed one from its first read", async (_, chainId, gasless) => {
    collection({ code: "0x" });
    const wallet = fakeWallet({ chainId });
    await expect(transferItem({ review: freshReview(), account: FRIEND_ELSE, provider: wallet, contractAddress: BOOK.collection, chainId: chainId as never, tokenId: "42", to: TO, gasless, collection: true, wait: noWait })).rejects.toBeInstanceOf(WalletAccountChangedError);
    expect([wallet.signed, wallet.sent, relayed]).toEqual([[], [], []]);
  });

  it("asks nobody to sign a transfer the recipient refuses, by the relay or from the wallet", async () => {
    collection({ code: "0x6001", safe: reverts });
    const wallet = fakeWallet({ chainId: CHAIN.POLYGON });
    for (const gasless of [true, false]) {
      await expect(transferItem({ review: freshReview(), account: wallet.address, provider: wallet, contractAddress: BOOK.collection, chainId: CHAIN.POLYGON, tokenId: "42", to: TO, gasless, wait: noWait })).rejects.toBeInstanceOf(RecipientRefusesError);
    }
    expect([wallet.signed, wallet.sent, relayed]).toEqual([[], [], []]);
  });

  it("goes on when nobody says what is there: the collection asks it again", async () => {
    collection({ safe: () => { throw new RpcError("RPC eth_call answered 502", 502); } });
    const wallet = fakeWallet({ chainId: CHAIN.POLYGON });
    await transferItem({ review: freshReview(), account: wallet.address, provider: wallet, contractAddress: BOOK.collection, chainId: CHAIN.POLYGON, tokenId: "42", to: TO, wait: noWait });
    expect(relayed).toHaveLength(1);
  });
});

describe("a relayed transfer that fails", () => {
  const send = (wallet: ReturnType<typeof fakeWallet>) =>
    transferItem({ review: freshReview(), account: wallet.address, provider: wallet, contractAddress: BOOK.collection, chainId: CHAIN.POLYGON, tokenId: "42", to: FRIEND, wait: noWait });
  const relay = (answer: () => Response | Promise<Response>) => {
    const before = globalThis.fetch;
    globalThis.fetch = (async () => answer()) as typeof fetch;
    onTestFinished(() => void (globalThis.fetch = before));
    restore = fakeChain({ contracts: { [BOOK.collection]: { abi: COLLECTION_V2_ABI, answer: () => 0n } } });
    return fakeWallet({ chainId: CHAIN.POLYGON });
  };
  const refusal = () => new Response(JSON.stringify({ ok: false, message: "no", error: "quota_reached", not_sent: true }), { status: 429 });

  it("never goes on to the wallet by itself, though the relay says that it sent nothing", async () => {
    const wallet = relay(refusal);
    await expect(send(wallet)).rejects.toBeInstanceOf(MetaTransactionError);
    expect(wallet.sent).toHaveLength(0);
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["no answer", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a gateway's answer", () => new Response("<html>502</html>", { status: 502 })],
    ["an answer with no hash", () => new Response(JSON.stringify({ ok: true }), { status: 200 })],
    ["a refusal that may have landed", () => new Response(JSON.stringify({ ok: false, error: "relay_unknown" }), { status: 409 })],
    ["a refusal after a timeout", () => new Response(JSON.stringify({ ok: false, error: "relay_unknown" }), { status: 504 })],
    ["a bare refusal", () => new Response(JSON.stringify({ message: "no" }), { status: 400 })],
  ])("sends nothing more after %s, which doesn't say whether it went out", async (_what, answer) => {
    const wallet = relay(answer);
    await expect(send(wallet)).rejects.toBeInstanceOf(OutcomeUnknownError);
    expect(wallet.sent).toHaveLength(0);
  });
});

describe("buying a listed token is MANA only", () => {
  it("allows exactly a MANA listing's price, then accepts it", async () => {
    const seller = fakeWallet({ key: `0x${"7".repeat(64)}` });
    const buyer = fakeWallet();
    restore = fakeChain({
      contracts: {
        [BOOK.collection]: heldBy(seller.address, MARKET),
        [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
        [MANA_POLYGON]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "allowance" ? manaFromWhole(1) : 0n) },
      },
    });
    const creation = await createManaListing({ review: freshReview(),
      provider: seller,
      nft: { contractAddress: BOOK.collection, tokenId: "42", chainId: CHAIN.POLYGON },
      priceWei: manaFromWhole(1),
      expiresAtMs: Date.now() + 1000,
    });
    const trade: Trade = { ...creation, id: "t", contract: MARKET };
    expect(manaAllowanceFor(trade, null)).toBe(manaFromWhole(1));
    const phases: string[] = [];
    await buyTradeWithMana({ review: freshReview(), provider: buyer, account: buyer.address, trade, onPhase: (p) => phases.push(p), wait: noWait });
    expect(phases).toEqual(["checking", "confirming", "pending"]);
    expect(relayed).toHaveLength(0);
    expect(decodeFunctionData({ abi: MARKETPLACE_ABI, data: buyer.sent[0]!.data }).functionName).toBe("accept");
  });

  it("a USD-pegged resale needs the server's current MANA quote (with headroom), and refuses without one", async () => {
    const seller = fakeWallet({ key: `0x${"7".repeat(64)}` });
    restore = fakeChain({ contracts: { [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n } } });
    const creation = await createDollarListing({ review: freshReview(),
      provider: seller,
      nft: { contractAddress: BOOK.collection, tokenId: "42", chainId: CHAIN.POLYGON },
      usdCents: 100,
      expiresAtMs: Date.now() + 1000,
    });
    const trade: Trade = { ...creation, id: "t", contract: MARKET };
    expect(() => manaAllowanceFor(trade, null)).toThrow(/unavailable/);
    expect(manaAllowanceFor(trade, manaFromWhole(2))).toBe(BigInt(MANA("2.1")));
  });

  it("asks the wallet for nothing on a listing that isn't the token shown for one price in that network's MANA", async () => {
    const OTHER_TOKEN = `0x${"5e".repeat(20)}`;
    const seller = fakeWallet({ key: `0x${"7".repeat(64)}` });
    const buyer = fakeWallet();
    restore = fakeChain({
      contracts: {
        [BOOK.collection]: heldBy(seller.address, MARKET),
        [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
        [MANA_POLYGON]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "allowance" ? manaFromWhole(1) : 0n) },
      },
    });
    const shown = { contractAddress: BOOK.collection, tokenId: "42" };
    const creation = await createManaListing({ review: freshReview(), provider: seller, nft: { ...shown, chainId: CHAIN.POLYGON }, priceWei: manaFromWhole(1), expiresAtMs: Date.now() + 1000 });
    const trade: Trade = { ...creation, id: "t", contract: MARKET };
    const sold = { assetType: 3, ...shown, extra: "" } as const;
    const [price] = trade.received;
    expect(trade.sent).toEqual([sold]);
    const others: [string, Trade][] = [
      ["a second price", { ...trade, received: [price!, price!] }],
      ["a price in another token", { ...trade, received: [{ ...price!, contractAddress: OTHER_TOKEN }] }],
      ["a second token", { ...trade, sent: [sold, { ...sold, tokenId: "43" }] }],
      ["no token", { ...trade, sent: [] }],
      ["a bid", { ...trade, type: "bid" }],
    ];
    for (const [what, other] of others) {
      await expect(buyTradeWithMana({ review: freshReview(), provider: buyer, account: buyer.address, trade: other, wait: noWait }), what).rejects.toBeInstanceOf(ListingMismatchError);
      if (other.type !== "bid") {
        await expect(acceptTrade({ review: freshReview(), provider: buyer, trade: other, wait: noWait }), what).rejects.toBeInstanceOf(ListingMismatchError);
        if (other.received !== trade.received) expect(() => manaAllowanceFor(other, null), what).toThrow(/no MANA price/);
      }
    }
    // The listing itself, on the page of another token.
    await expect(buyTradeWithMana({ review: freshReview(), provider: buyer, account: buyer.address, trade, token: { ...shown, tokenId: "43" }, wait: noWait })).rejects.toBeInstanceOf(ListingMismatchError);
    expect(buyer.sent).toHaveLength(0);
    expect(purchaseFailure(new ListingMismatchError(), null)).toEqual({ kind: "error", message: expect.stringContaining("nothing was sent") });
    // On its own page it is bought.
    await buyTradeWithMana({ review: freshReview(), provider: buyer, account: buyer.address, trade, token: shown, wait: noWait });
    expect(buyer.sent).toHaveLength(1);
    expect(decodeFunctionData({ abi: MARKETPLACE_ABI, data: buyer.sent[0]!.data }).functionName).toBe("accept");
  });
});

/** The wallet the Shop hands its pages, with `then` run as that reads its account before the `nth` transaction. */
function readBeforeSend(wallet: FakeWallet, nth: number, then: () => void): Eip1193Provider {
  let sends = 0;
  let reading = false;
  const guarded = accountWallet({
    request: async (args) => {
      if (reading && args.method === "eth_accounts") then();
      return wallet.request(args);
    },
  } as Eip1193Provider, wallet.address);
  return {
    request: (args) => {
      reading = args.method === "eth_sendTransaction" && ++sends === nth;
      return guarded.request(args);
    },
  } as Eip1193Provider;
}

describe("a token reported as stolen", () => {
  it.each<[string, bigint, boolean]>([
    ["its MANA approval", 0n, true],
    ["the clearing of an older one", 1n, true],
    ["nothing, for one that isn't reported", 0n, false],
  ])("is never paid for: a purchase stops before %s", async (_, allowance, reported) => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    restore = fakeChain({ contracts: { [LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address]: orderedBy(SELLER, 4000n), [BOOK.land]: heldBy(SELLER, LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address), [manaToken(CHAIN.ETHEREUM).address]: { abi: ERC20_ABI, answer: () => allowance } } });
    const { setShopClient } = await import("@play/shop/api");
    const { fakeShop } = await import("../testing");
    const asked: string[] = [];
    setShopClient(fakeShop([{ method: "GET", path: /^\/v1\/reported-tokens\//, reply: ({ url }) => (asked.push(url.pathname), { body: { ok: true, data: { reported } } }) }]).client);
    try {
      const order = { contractAddress: BOOK.land, tokenId: "42", price: "4000", chainId: CHAIN.ETHEREUM, marketplaceAddress: LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address };
      const error = await executeLegacyOrder({ review: freshReview(), provider: wallet, account: wallet.address, order, wait: noWait }).then(() => null, (e: unknown) => e);
      if (reported) expect(error).toBeInstanceOf(ReportedTokenError);
      expect(wallet.sent.length > 0).toBe(!reported);
      expect(asked[0]).toMatch(new RegExp(`/v1/reported-tokens/1/${BOOK.land}/42$`));
    } finally {
      setShopClient(null);
    }
  });

  it("says why a purchase stopped once an older approval was cleared for it", async () => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    restore = fakeChain({ contracts: { [LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address]: orderedBy(SELLER, 4000n), [BOOK.land]: heldBy(SELLER, LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address), [manaToken(CHAIN.ETHEREUM).address]: { abi: ERC20_ABI, answer: () => (wallet.sent.length > 0 ? 0n : 1n) } } });
    const { setShopClient } = await import("@play/shop/api");
    const { fakeShop } = await import("../testing");
    setShopClient(fakeShop([{ method: "GET", path: /^\/v1\/reported-tokens\//, reply: () => ({ body: { ok: true, data: { reported: wallet.sent.length > 0 } } }) }]).client);
    try {
      const order = { contractAddress: BOOK.land, tokenId: "42", price: "4000", chainId: CHAIN.ETHEREUM, marketplaceAddress: LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address };
      const failed = await executeLegacyOrder({ review: freshReview(), provider: wallet, account: wallet.address, order, wait: noWait }).catch((e: unknown) => e);
      expect(failed).toMatchObject({ name: "AllowanceClearedError" });
      // Another try can't succeed, so none is offered.
      expect(purchaseFailure(failed, null)).toEqual({
        kind: "error",
        message: expect.stringMatching(/^Your earlier MANA authorization was cleared, .*This item was reported as stolen, so this can't be completed\./),
        final: true,
      });
      expect(wallet.sent).toHaveLength(1);
    } finally {
      setShopClient(null);
    }
  });

  const WENT = "Your MANA authorization went out, but this item was then reported as stolen, so nothing was bought. You can turn that authorization off in Settings.";
  const ONLY = "This item was reported as stolen, so this can't be completed.";
  it.each<[string, "an older order" | "a signed listing", boolean, string]>([
    ["says that its approval went out when it was reported only then", "an older order", false, WENT],
    ["says that its approval went out when it was reported only then", "a signed listing", false, WENT],
    ["says no approval went out when it needed none", "an older order", true, ONLY],
    ["says no approval went out when it needed none", "a signed listing", true, ONLY],
  ])("%s, for %s (already allowed: %s)", async (_, kind, covered, message) => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    const market = latestOffChainMarketplace(CHAIN.ETHEREUM).address;
    const price = manaFromWhole(1);
    restore = fakeChain({ contracts: { [LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address]: orderedBy(SELLER, price), [BOOK.land]: heldBy(SELLER, LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address, market), [market]: { abi: MARKETPLACE_ABI, answer: () => 0n }, [manaToken(CHAIN.ETHEREUM).address]: { abi: ERC20_ABI, answer: () => (covered ? price : 0n) } } });
    const shown = { contractAddress: BOOK.land, tokenId: "42" };
    const creation = await createManaListing({ review: freshReview(), provider: fakeWallet({ key: `0x${"7".repeat(64)}`, chainId: CHAIN.ETHEREUM }), nft: { ...shown, chainId: CHAIN.ETHEREUM }, priceWei: price, expiresAtMs: Date.now() + 60_000 });
    const { setShopClient } = await import("@play/shop/api");
    const { fakeShop } = await import("../testing");
    // Only the sale's own read finds the report: the first is the approval's, asked only when one is needed.
    let asked = 0;
    setShopClient(fakeShop([{ method: "GET", path: /^\/v1\/reported-tokens\//, reply: () => ({ body: { ok: true, data: { reported: ++asked > (covered ? 0 : 1) } } }) }]).client);
    try {
      const given = { review: freshReview(), provider: wallet, account: wallet.address, wait: noWait };
      const failed = await (kind === "an older order"
        ? executeLegacyOrder({ ...given, order: { ...shown, price: price.toString(), chainId: CHAIN.ETHEREUM, marketplaceAddress: LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address } })
        : buyTradeWithMana({ ...given, trade: { ...creation, id: "t", contract: market }, token: shown })
      ).catch((e: unknown) => e);
      expect(failed).toMatchObject({ name: "ReportedTokenError", approvalSent: !covered });
      expect(purchaseFailure(failed, null)).toEqual({ kind: "error", message, final: true });
      expect(wallet.sent).toHaveLength(covered ? 0 : 1);
    } finally {
      setShopClient(null);
    }
  });

  it("is never paid for: a purchase through a trade stops before its MANA approval", async () => {
    const seller = fakeWallet({ key: `0x${"7".repeat(64)}` });
    const wallet = fakeWallet();
    restore = fakeChain({ contracts: { [BOOK.collection]: heldBy(seller.address, MARKET), [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n }, [MANA_POLYGON]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: () => 0n } } });
    const shown = { contractAddress: BOOK.collection, tokenId: "42" };
    const creation = await createManaListing({ review: freshReview(), provider: seller, nft: { ...shown, chainId: CHAIN.POLYGON }, priceWei: manaFromWhole(1), expiresAtMs: Date.now() + 1000 });
    const { setShopClient } = await import("@play/shop/api");
    const { fakeShop } = await import("../testing");
    setShopClient(fakeShop([{ method: "GET", path: /^\/v1\/reported-tokens\//, reply: () => ({ body: { ok: true, data: { reported: true } } }) }]).client);
    try {
      const phases: string[] = [];
      await expect(buyTradeWithMana({ review: freshReview(), provider: wallet, account: wallet.address, trade: { ...creation, id: "t", contract: MARKET }, token: shown, wait: noWait, onPhase: (phase) => phases.push(phase) })).rejects.toBeInstanceOf(ReportedTokenError);
      expect([wallet.sent.length, wallet.signed.length, relayed.length]).toEqual([0, 0, 0]);
      // Nothing told the buyer to look at their wallet.
      expect(phases).toEqual(["checking"]);
    } finally {
      setShopClient(null);
    }
  });
});

describe("a legacy on-chain order", () => {
  const LEGACY = LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address;
  const MANA_ETH = manaToken(CHAIN.ETHEREUM).address;
  const WEI_4000 = 4_000n * 10n ** 18n;
  const order = { contractAddress: BOOK.land, tokenId: "42", price: (WEI_4000).toString(), chainId: CHAIN.ETHEREUM, marketplaceAddress: LEGACY };

  it("is executed on the chain's legacy marketplace at the order's price; an Estate binds the reviewed fingerprint", async () => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    restore = fakeChain({ contracts: { [LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address]: orderedBy(SELLER, WEI_4000), [BOOK.land]: heldBy(SELLER, LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address), [MANA_ETH]: { abi: ERC20_ABI, answer: () => WEI_4000 } } });
    await executeLegacyOrder({ review: freshReview(), provider: wallet, account: getAddress(wallet.address), order, wait: noWait });
    const fingerprint = `0x${"ab".repeat(32)}` as const;
    await executeLegacyOrder({ review: freshReview(), provider: wallet, account: wallet.address, order: { ...order, contractAddress: BOOK.land }, fingerprint, wait: noWait });
    const calls = wallet.sent.map((tx) => ({ to: tx.to.toLowerCase(), call: decodeFunctionData({ abi: LEGACY_MARKETPLACE_ABI, data: tx.data as Hex }) }));
    expect(calls.map((c) => [c.to, c.call.functionName])).toEqual([
      [LEGACY.toLowerCase(), "executeOrder"],
      [LEGACY.toLowerCase(), "safeExecuteOrder"],
    ]);
    expect(lower(calls[1]!.call.args)).toEqual([BOOK.land.toLowerCase(), 42n, WEI_4000, fingerprint]);
  });

  it("a listing that changes while its approval waits on the wallet sends no sale: the approval stays tracked, the order is never sent", async () => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    // No allowance yet: the approval goes first, and the buyer's review ends while the wallet handles it.
    restore = fakeChain({ contracts: { [LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address]: orderedBy(SELLER, WEI_4000), [BOOK.land]: heldBy(SELLER, LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address), [MANA_ETH]: { abi: ERC20_ABI, answer: () => 0n } } });
    const review = freshReview();
    const provider = {
      ...wallet,
      async request(args: { method: string; params?: unknown[] }) {
        const answer = await wallet.request(args);
        if (args.method === "eth_sendTransaction") review.revoke();
        return answer;
      },
    };
    const err = await executeLegacyOrder({ review, provider, account: wallet.address, order, wait: noWait }).catch((e: unknown) => e);
    expect(err).toMatchObject({ approvalSent: true });
    const calls = wallet.sent.map((tx) => tx.to.toLowerCase());
    expect(calls).toEqual([MANA_ETH.toLowerCase()]);
  });

  it("says that its approval went out when it ends as the wallet says its account for the sale", async () => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    restore = fakeChain({ contracts: { [LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address]: orderedBy(SELLER, WEI_4000), [BOOK.land]: heldBy(SELLER, LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address), [MANA_ETH]: { abi: ERC20_ABI, answer: () => 0n } } });
    const review = freshReview();
    const err = await executeLegacyOrder({ review, provider: readBeforeSend(wallet, 2, () => review.revoke()), account: wallet.address, order, wait: noWait }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReviewEndedError);
    expect(err).toMatchObject({ approvalSent: true });
    expect(purchaseFailure(err, null)).toEqual({ kind: "error", message: expect.stringMatching(/^Your MANA authorization went out, but this listing changed or its dialog closed first, so nothing was bought\./) });
    expect(wallet.sent.map((tx) => tx.to.toLowerCase())).toEqual([MANA_ETH.toLowerCase()]);
  });

  it("refuses an order naming any other contract before asking for an allowance", async () => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    await expect(executeLegacyOrder({ review: freshReview(), provider: wallet, account: wallet.address, order: { ...order, marketplaceAddress: "0x000000000000000000000000000000000000dead" }, wait: noWait })).rejects.toThrow(
      "This order cannot be executed from the Shop.",
    );
    expect(wallet.sent).toEqual([]);
  });
});

describe("an Ethereum MANA allowance that is set but short", () => {
  const LEGACY = LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address;
  const BOOK_MARKET = latestOffChainMarketplace(CHAIN.ETHEREUM).address;
  const MANA_ETH = manaToken(CHAIN.ETHEREUM).address;
  const PRICE = manaFromWhole(80);
  const no = Object.assign(new Error("User rejected the request."), { code: 4001 });

  /** A wallet over Ethereum's MANA, which reverts an approve that changes one non-zero allowance into another. */
  function held(start: bigint, opts: { pending?: number[]; nonces?: Map<string, number>; mined?: () => number } = {}) {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    const chain = { allowance: start, approved: [] as bigint[], pending: new Set((opts.pending ?? []).map((n) => `0x${n.toString(16).padStart(64, "0")}`)) };
    const reverted = new Set<string>();
    restore = fakeChain({
      contracts: {
        [LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address]: orderedBy(SELLER, PRICE),
        [BOOK.land]: heldBy(SELLER, LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address),
        [MANA_ETH]: { abi: ERC20_ABI, answer: () => chain.allowance },
        [BOOK_MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
      },
      reverted,
      pending: chain.pending,
      nonces: opts.nonces,
      sender: wallet.address,
      mined: opts.mined,
    });
    const provider = {
      ...wallet,
      async request(args: { method: string; params?: unknown[] }) {
        const hash = await wallet.request(args);
        const tx = args.method === "eth_sendTransaction" ? wallet.sent.at(-1)! : null;
        if (tx && tx.to.toLowerCase() === MANA_ETH.toLowerCase()) {
          const amount = (decodeFunctionData({ abi: ERC20_ABI, data: tx.data }).args as unknown as [string, bigint])[1];
          chain.approved.push(amount);
          if (amount > 0n && chain.allowance > 0n) reverted.add(hash as string);
          else if (!chain.pending.has(hash as string)) chain.allowance = amount;
        }
        return hash;
      },
    };
    return { wallet, provider, chain };
  }
  const order = { contractAddress: BOOK.land, tokenId: "42", price: PRICE.toString(), chainId: CHAIN.ETHEREUM, marketplaceAddress: LEGACY };
  const ask = (provider: Eip1193Provider, amount = PRICE, over: Partial<Parameters<typeof ensureManaAllowance>[0]> = {}) =>
    ensureManaAllowance({ review: freshReview(), provider, chainId: CHAIN.ETHEREUM, spender: BOOK_MARKET, amount, wait: noWait, ...over });

  beforeEach(() => resetUnconfirmedApprovalsForTests());

  it("goes to zero before the new one is approved, and a purchase says each step", async () => {
    const { wallet, provider, chain } = held(manaFromWhole(50));
    const phases: string[] = [];
    await executeLegacyOrder({ review: freshReview(), provider, account: wallet.address, order, wait: noWait, onPhase: (p) => phases.push(p) });
    expect(chain.approved).toEqual([0n, PRICE]);
    expect(wallet.sent.map((tx) => tx.to.toLowerCase())).toEqual([MANA_ETH, MANA_ETH, LEGACY].map((a) => a.toLowerCase()));
    expect(phases).toEqual(["checking", "clearing", "approving", "confirming", "pending"]);
  });

  it("goes to zero before an offer's is approved, and the offer says each step", async () => {
    const { provider, chain } = held(manaFromWhole(1));
    const { setShopClient } = await import("@play/shop/api");
    const { fakeShop } = await import("../testing");
    setShopClient(fakeShop([{ method: "POST", path: /^\/v1\/trades$/, reply: ({ body }) => ({ status: 201, body: { ok: true, data: { ...(body as object), id: "t", contract: BOOK_MARKET } } }) }]).client);
    const phases: string[] = [];
    await placeBid({ review: freshReview(), provider, target: { contractAddress: BOOK.land, chainId: CHAIN.ETHEREUM, tokenId: "42" }, priceWei: PRICE, expiresAtMs: Date.now() + 86_400_000, terms: null, wait: noWait, onPhase: (p) => phases.push(p) }).finally(() => setShopClient(null));
    expect(chain.approved).toEqual([0n, PRICE]);
    expect(phases).toEqual(["approving", "clearing", "approving", "signing", "publishing"]);
  });

  it("approves nothing for an offer whose bidder isn't the wallet's account", async () => {
    const { wallet, provider, chain } = held(0n);
    const offer = placeBid({ review: freshReview(), provider, account: BOOK.reseller, target: { contractAddress: BOOK.land, chainId: CHAIN.ETHEREUM, tokenId: "42" }, priceWei: PRICE, expiresAtMs: Date.now() + 86_400_000, terms: null, wait: noWait });
    await expect(offer).rejects.toBeInstanceOf(WalletAccountChangedError);
    expect([chain.approved, wallet.sent.length, wallet.signed.length]).toEqual([[], 0, 0]);
  });

  it.each([
    ["none is set", 0n, [PRICE]],
    ["it is enough", PRICE, []],
    ["it is more than enough", PRICE + 1n, []],
  ])("clears nothing when %s", async (_, start, approved) => {
    const { provider, chain } = held(start);
    const steps: string[] = [];
    await ask(provider, PRICE, { onStep: (s) => steps.push(s) });
    expect(chain.approved).toEqual(approved);
    expect(steps).toEqual(approved.map(() => "approve"));
  });

  it("leaves it as it was when the wallet declines to clear it", async () => {
    const { wallet, provider, chain } = held(manaFromWhole(50));
    wallet.failNext("eth_sendTransaction", no);
    await expect(ask(provider)).rejects.toBe(no);
    expect([chain.allowance, wallet.sent]).toEqual([manaFromWhole(50), []]);
  });

  it.each([
    ["the marketplace of the account's offers", BOOK_MARKET, true],
    ["the one that settles old orders", LEGACY, false],
  ])("says that it was cleared when the wallet then declines the new one, for %s", async (_, spender, offers) => {
    const { wallet, provider, chain } = held(manaFromWhole(50));
    const failed = await ask(provider, PRICE, { spender, onStep: (s) => s === "approve" && wallet.failNext("eth_sendTransaction", no) }).catch((e: unknown) => e);
    expect(failed).toMatchObject({ name: "AllowanceClearedError", cause: no });
    expect(/open offers/.test((failed as Error).message)).toBe(offers);
    // A purchase's dialog tells it as it is, and not that nothing was sent.
    expect(purchaseFailure(failed, null)).toEqual({ kind: "error", message: (failed as Error).message });
    expect(chain.approved).toEqual([0n]);
    // The next attempt has one step left.
    await ask(provider, PRICE, { spender });
    expect(chain.approved).toEqual([0n, PRICE]);
  });

  it("says that it was cleared when what it was for ended meanwhile, and asks for no new one", async () => {
    const { provider, chain } = held(manaFromWhole(50));
    const review = freshReview();
    await expect(ask(provider, PRICE, { review, onStep: (s) => s === "approve" && review.revoke() })).rejects.toMatchObject({ name: "AllowanceClearedError" });
    expect(chain.approved).toEqual([0n]);
  });

  it("counts on no allowance while its clearing may still land, not even a purchase it covers", async () => {
    const { provider, chain } = held(manaFromWhole(50), { pending: [1] });
    const clearing = `0x${"1".padStart(64, "0")}`;
    await expect(ask(provider)).rejects.toMatchObject({ name: "TxPendingError", txHash: clearing, clears: true });
    // 50 is still allowed as far as the chain says, and the clearing would mine before this sale.
    await expect(ask(provider, manaFromWhole(10))).rejects.toMatchObject({ name: "TxPendingError", txHash: clearing, clears: true });
    chain.pending.delete(clearing);
    chain.allowance = 0n;
    await ask(provider, manaFromWhole(10));
    expect(chain.approved).toEqual([0n, manaFromWhole(10)]);
  });

  it("is over once nothing is allowed, when the wallet sent the clearing again under another hash", async () => {
    const { provider, chain } = held(manaFromWhole(50), { pending: [1] });
    await expect(ask(provider)).rejects.toMatchObject({ name: "TxPendingError" });
    // The first hash never mines: the one that replaced it did.
    chain.allowance = 0n;
    await ask(provider);
    expect(chain.approved).toEqual([0n, PRICE]);
  });

  it("holds back no later purchase once an approval the wallet sent again under another hash shows in the allowance", async () => {
    const { provider, chain } = held(0n, { pending: [1] });
    await expect(ask(provider)).rejects.toMatchObject({ name: "TxPendingError", clears: false });
    // The first hash never mines: the one that replaced it did.
    chain.allowance = PRICE;
    expect(await ask(provider)).toBeNull();
    // The purchase spent it, and another one follows in the same page.
    chain.allowance = 0n;
    await ask(provider);
    expect(chain.approved).toEqual([PRICE, PRICE]);
  });

  it.each([
    ["an approval", 0n, [PRICE, PRICE]],
    ["a clearing", manaFromWhole(50), [0n, 0n, PRICE]],
  ])("asks for %s again once the wallet cancelled it: its nonce is used and the allowance didn't move", async (_what, start, approved) => {
    resetSentForTests();
    const first = `0x${"1".padStart(64, "0")}`;
    let mined = 7;
    const { provider, chain } = held(start, { pending: [1], nonces: new Map([[first, 7]]), mined: () => mined });
    await expect(ask(provider)).rejects.toMatchObject({ name: "TxPendingError", txHash: first });
    await expect(ask(provider)).rejects.toMatchObject({ name: "TxPendingError", txHash: first });
    mined = 8;
    await ask(provider);
    expect(chain.approved).toEqual(approved);
  });

  it("tells what the one still confirming allows, also to a dearer purchase that comes after it", async () => {
    const { provider } = held(0n, { pending: [1] });
    await expect(ask(provider)).rejects.toMatchObject({ name: "TxPendingError", allows: PRICE });
    await expect(ask(provider, (PRICE * 2n) as ManaWei)).rejects.toMatchObject({ name: "TxPendingError", allows: PRICE });
  });

  it("tells the new one still confirming by its own hash", async () => {
    const { provider } = held(manaFromWhole(50), { pending: [2] });
    await expect(ask(provider)).rejects.toMatchObject({ name: "TxPendingError", txHash: `0x${"2".padStart(64, "0")}` });
  });
});

describe("a MANA approval still confirming", () => {
  const SPENDER = `0x${"5".repeat(40)}`;
  const AMOUNT = manaFromWhole(3);
  /** Each relayed approval gets its own hash, in order. */
  const approvalHash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
  let allowance = 0n;
  let allowanceDown = false;
  let nonceStalled = false;
  let nonceNow = 0n;
  const pending = new Set<string>();
  const reverted = new Set<string>();
  const stalled = new Set<string>();
  /** What the chain does when the n-th approval is relayed (by default, nothing until a test says so). */
  let onRelay: (n: number) => void = () => {};

  beforeEach(() => {
    allowance = 0n;
    allowanceDown = false;
    nonceStalled = false;
    nonceNow = 0n;
    pending.clear();
    reverted.clear();
    stalled.clear();
    onRelay = () => {};
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (!String(url).endsWith("/transactions")) throw new Error(`unexpected fetch ${String(url)}`);
      relayed.push((JSON.parse(String(init?.body)) as { transactionData: { params: [string, Hex] } }).transactionData);
      onRelay(relayed.length);
      return new Response(JSON.stringify({ ok: true, txHash: approvalHash(relayed.length) }));
    }) as typeof fetch;
    restore = fakeChain({
      contracts: {
        [LEGACY_MARKETPLACE[CHAIN.POLYGON]!.address]: orderedBy(SELLER, AMOUNT),
        [BOOK.collection]: heldBy(SELLER, LEGACY_MARKETPLACE[CHAIN.POLYGON]!.address),
        [MANA_POLYGON]: {
          abi: [...ERC20_ABI, ...COLLECTION_V2_ABI],
          answer: (fn) => {
            if (fn === "getNonce") return nonceStalled ? STALL : nonceNow;
            if (fn !== "allowance") return 0n;
            if (allowanceDown) throw new Error("the RPC is down");
            return allowance;
          },
        },
      },
      pending,
      reverted,
      stalled,
    });
  });

  /** A wallet whose account can change (or disconnect, or stop answering its account) between two purchases. */
  function switchable(first = fakeWallet()) {
    const box: { current: ReturnType<typeof fakeWallet> | null; stallAccounts: boolean; stallSign: boolean } = { current: first, stallAccounts: false, stallSign: false };
    const provider: Eip1193Provider = {
      request: (args) => {
        if (box.stallAccounts && args.method === "eth_accounts") return new Promise(() => {});
        if (box.stallSign && args.method === "eth_signTypedData_v4") return new Promise(() => {});
        if (box.current) return box.current.request(args);
        return args.method === "eth_accounts" ? Promise.resolve([]) : Promise.reject(new Error("disconnected"));
      },
    } as Eip1193Provider;
    return { provider, box };
  }

  const approve = (wallet: Eip1193Provider = fakeWallet(), amount = AMOUNT, wait: WaitOptions = noWait) =>
    ensureManaAllowance({ review: freshReview(), provider: wallet, chainId: CHAIN.POLYGON, spender: SPENDER, amount, wait });
  const quick = { ...noWait, readTimeoutMs: 20 };

  it("a purchase queued behind another ends unsigned and unsent once the wallet switched accounts", async () => {
    const { provider, box } = switchable();
    const other = fakeWallet({ key: `0x${"7".repeat(64)}` });
    onRelay = () => {
      box.current = other;
    };
    const [first, second] = await Promise.allSettled([approve(provider), approve(provider)]);
    expect(first).toMatchObject({ status: "fulfilled", value: approvalHash(1) });
    expect(second).toMatchObject({ status: "rejected", reason: { name: "WalletAccountChangedError" } });
    expect(relayed).toHaveLength(1);
    expect(other.signed).toHaveLength(0);
  });

  it("a legacy order bought once the wallet is on another account asks that one nothing, with the wallet the Shop hands its pages", async () => {
    const { provider, box } = switchable();
    const buyer = box.current!.address;
    const other = fakeWallet({ key: `0x${"9".repeat(64)}` });
    box.current = other;
    const order = { contractAddress: BOOK.collection, tokenId: "42", price: AMOUNT.toString(), chainId: CHAIN.POLYGON, marketplaceAddress: LEGACY_MARKETPLACE[CHAIN.POLYGON]!.address };
    const err = await executeLegacyOrder({ review: freshReview(), provider: accountWallet(provider, buyer), account: buyer, order, wait: noWait }).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "WalletAccountChangedError", approvalSent: false });
    expect([relayed.length, other.signed.length, other.sent.length]).toEqual([0, 0, 0]);
    expect(purchaseFailure(err, null)).toEqual({ kind: "error", message: WALLET_ON_ANOTHER_ACCOUNT });
  });

  it("a purchase confirmed on one account asks nothing of a wallet that is on another, whatever provider it comes with", async () => {
    restore?.();
    restore = fakeChain({
      contracts: {
        [BOOK.collection]: heldBy(SELLER, MARKET),
        [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
        [MANA_POLYGON]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: () => 0n },
      },
    });
    const creation = await createManaListing({ review: freshReview(),
      provider: fakeWallet({ key: `0x${"7".repeat(64)}` }),
      nft: { contractAddress: BOOK.collection, tokenId: "42", chainId: CHAIN.POLYGON },
      priceWei: AMOUNT,
      expiresAtMs: Date.now() + 60_000,
    });
    const order = { contractAddress: BOOK.collection, tokenId: "42", price: AMOUNT.toString(), chainId: CHAIN.POLYGON, marketplaceAddress: LEGACY_MARKETPLACE[CHAIN.POLYGON]!.address };
    const account = fakeWallet().address;
    const buys = [
      (provider: Eip1193Provider) => executeLegacyOrder({ review: freshReview(), provider, account, order, wait: noWait }),
      (provider: Eip1193Provider) => buyTradeWithMana({ review: freshReview(), provider, account, trade: { ...creation, id: "t", contract: MARKET }, wait: noWait }),
    ];
    for (const buy of buys) {
      const other = fakeWallet({ key: `0x${"9".repeat(64)}` });
      await expect(buy(other)).rejects.toMatchObject({ name: "WalletAccountChangedError", approvalSent: false });
      expect([relayed.length, other.signed.length, other.sent.length]).toEqual([0, 0, 0]);
    }
  });

  it("a legacy order whose wallet switched accounts after its approval went out sends no sale from the other account", async () => {
    const { provider, box } = switchable();
    const buyer = box.current!.address;
    const other = fakeWallet({ key: `0x${"9".repeat(64)}` });
    onRelay = () => {
      box.current = other;
    };
    const venue = LEGACY_MARKETPLACE[CHAIN.POLYGON]!.address;
    const order = { contractAddress: BOOK.collection, tokenId: "42", price: AMOUNT.toString(), chainId: CHAIN.POLYGON, marketplaceAddress: venue };
    const err = await executeLegacyOrder({ review: freshReview(), provider, account: buyer, order, wait: noWait }).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "WalletAccountChangedError", approvalSent: true });
    expect(relayed).toHaveLength(1);
    expect(other.sent).toHaveLength(0);
    expect(purchaseFailure(err, null)).toEqual({ kind: "error", message: expect.stringMatching(/authorization went out.*nothing was bought/) });
  });

  it("a trade whose wallet switched accounts after its approval went out sends no accept from the other account", async () => {
    restore?.();
    restore = fakeChain({
      contracts: {
        [BOOK.collection]: heldBy(SELLER, MARKET),
        [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
        [MANA_POLYGON]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "allowance" ? allowance : 0n) },
      },
    });
    const creation = await createManaListing({ review: freshReview(),
      provider: fakeWallet({ key: `0x${"7".repeat(64)}` }),
      nft: { contractAddress: BOOK.collection, tokenId: "42", chainId: CHAIN.POLYGON },
      priceWei: AMOUNT,
      expiresAtMs: Date.now() + 60_000,
    });
    const trade: Trade = { ...creation, id: "t", contract: MARKET };
    const { provider, box } = switchable();
    const buyer = box.current!.address;
    const other = fakeWallet({ key: `0x${"9".repeat(64)}` });
    onRelay = () => {
      box.current = other;
    };
    const err = await buyTradeWithMana({ review: freshReview(), provider, account: buyer, trade, wait: noWait }).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "WalletAccountChangedError", approvalSent: true });
    expect(relayed).toHaveLength(1);
    expect(other.sent).toHaveLength(0);
  });

  it("doesn't send an approval its buyer signed once the seller stopped letting the marketplace take the token", async () => {
    restore?.();
    const books: string[] = [MARKET];
    const token = heldBy(SELLER, MARKET);
    restore = fakeChain({
      contracts: {
        [BOOK.collection]: { ...token, answer: (fn, args, block) => (fn === "isApprovedForAll" ? books.length > 0 : token.answer(fn, args, block)) },
        [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
        [MANA_POLYGON]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: () => 0n },
      },
    });
    const creation = await createManaListing({ review: freshReview(), provider: fakeWallet({ key: `0x${"7".repeat(64)}` }), nft: { contractAddress: BOOK.collection, tokenId: "42", chainId: CHAIN.POLYGON }, priceWei: AMOUNT, expiresAtMs: Date.now() + 60_000 });
    const wallet = fakeWallet();
    const provider = {
      ...wallet,
      async request(args: { method: string; params?: unknown[] }) {
        const answer = await wallet.request(args);
        if (args.method === "eth_signTypedData_v4") books.length = 0;
        return answer;
      },
    };
    const err = await buyTradeWithMana({ review: freshReview(), provider, account: wallet.address, trade: { ...creation, id: "t", contract: MARKET }, wait: noWait }).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "SellerPermissionOffError", approvalSent: false });
    expect([wallet.signed.length, relayed.length, wallet.sent.length]).toEqual([1, 0, 0]);
  });

  describe.each<[string, (provider: Eip1193Provider, buyer: string, wait: WaitOptions) => Promise<string>]>([
    ["an older order its buyer pays the fee of", (provider, buyer, wait) =>
      executeLegacyOrder({ paid: "sale", review: freshReview(), provider, account: buyer, order: { contractAddress: BOOK.collection, tokenId: "42", price: AMOUNT.toString(), chainId: CHAIN.POLYGON, marketplaceAddress: LEGACY_MARKETPLACE[CHAIN.POLYGON]!.address }, wait })],
    ["a signed listing", async (provider, buyer, wait) => {
      restore?.();
      restore = fakeChain({
        contracts: {
          [BOOK.collection]: heldBy(SELLER, MARKET),
          [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
          [MANA_POLYGON]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "allowance" ? allowance : 0n) },
        },
      });
      const creation = await createManaListing({ review: freshReview(), provider: fakeWallet({ key: `0x${"7".repeat(64)}` }), nft: { contractAddress: BOOK.collection, tokenId: "42", chainId: CHAIN.POLYGON }, priceWei: AMOUNT, expiresAtMs: Date.now() + 60_000 });
      return buyTradeWithMana({ review: freshReview(), provider, account: buyer, trade: { ...creation, id: "t", contract: MARKET }, wait });
    }],
  ])("%s, once its approval went out", (kind, buy) => {
    const WENT = "Your MANA authorization went out, but your wallet then";
    const STOPPED = "so the purchase stopped before it was sent and nothing was bought.";
    const disconnected = () => Promise.reject(Object.assign(new Error("Disconnected."), { code: 4900 }));
    const SILENT = `${WENT} stopped answering, ${STOPPED} Check that your wallet is unlocked, then buy again.`;
    it.each<[string, { chain?: unknown; accounts?: unknown }, string]>([
      ["is on another network", { chain: "0x1" }, `${WENT} switched to Ethereum, ${STOPPED} Switch back to Polygon and buy again.`],
      ["is on a network the Shop has no name for", { chain: "0x2105" }, `${WENT} switched to another network, ${STOPPED} Switch back to Polygon and buy again.`],
      ["is locked", { accounts: [] }, SILENT],
      ["doesn't answer", { accounts: new Promise(() => {}) }, SILENT],
      ["disconnects before it says its network", { chain: disconnected }, SILENT],
      ["disconnects before it says its account", { accounts: disconnected }, SILENT],
      ["names no network that can be read", { chain: () => Promise.resolve(null) }, SILENT],
    ])("says so when the wallet %s", async (_, moved, message) => {
      const { provider, box } = switchable();
      const wallet = box.current!;
      let answers: { chain?: unknown; accounts?: unknown } = {};
      onRelay = () => void (answers = moved);
      const moving = {
        request: async (args) => {
          const given = args.method === "eth_chainId" ? answers.chain : args.method === "eth_accounts" ? answers.accounts : undefined;
          return given ? (typeof given === "function" ? given() : given) : provider.request(args);
        },
      } as Eip1193Provider;
      const failed = await buy(moving, wallet.address, quick).catch((e: unknown) => e);
      expect(purchaseFailure(failed, null)).toEqual({ kind: "error", message });
      expect(failed).toMatchObject({ approvalSent: true, cause: expect.any(Error) });
      expect([relayed.length, wallet.sent.length]).toEqual([1, 0]);
    });

    it.each<[string, Error]>([
      ["a wallet's own error of another network", Object.assign(new Error("Wrong network."), { name: "WrongNetworkError", current: 1, required: 137 })],
      ["a wallet that disconnected with the purchase in hand", Object.assign(new Error("Disconnected."), { code: 4900 })],
    ])("doesn't say that it stopped before it was sent on %s", async (_, answer) => {
      const { provider, box } = switchable();
      const wallet = box.current!;
      onRelay = () => wallet.failNext("eth_sendTransaction", answer);
      const failed = await buy(provider, wallet.address, quick).catch((e: unknown) => e);
      if (kind === "a signed listing") expect(failed).toBe(answer);
      else expect(failed).toBeInstanceOf(OutcomeUnknownError);
      expect(relayed).toHaveLength(1);
    });

    it("says only what happened when it needed no approval", async () => {
      allowance = AMOUNT;
      const { provider, box } = switchable();
      const wallet = box.current!;
      const elsewhere = { request: (args) => (args.method === "eth_chainId" ? Promise.resolve("0x1") : provider.request(args)) } as Eip1193Provider;
      await expect(buy(elsewhere, wallet.address, quick)).rejects.toBeInstanceOf(WrongNetworkError);
      expect([relayed.length, wallet.sent.length]).toEqual([0, 0]);
    });

    it("keeps the wallet's own error of its network when it disconnected and no approval was needed", async () => {
      allowance = AMOUNT;
      const { provider, box } = switchable();
      const wallet = box.current!;
      const answer = Object.assign(new Error("Disconnected."), { code: 4900 });
      const gone = { request: (args) => (args.method === "eth_chainId" ? Promise.reject(answer) : provider.request(args)) } as Eip1193Provider;
      await expect(buy(gone, wallet.address, quick)).rejects.toBe(answer);
      expect([relayed.length, wallet.sent.length]).toEqual([0, 0]);
    });

    it("says that its owner cancelled, and not that it stopped answering, when they decline to say its network", async () => {
      const { provider, box } = switchable();
      const wallet = box.current!;
      let out = false;
      onRelay = () => void (out = true);
      const answer = Object.assign(new Error("User rejected the request."), { code: 4001 });
      const declining = { request: (args) => (args.method === "eth_chainId" && out ? Promise.reject(answer) : provider.request(args)) } as Eip1193Provider;
      const failed = await buy(declining, wallet.address, quick).catch((e: unknown) => e);
      expect(purchaseFailure(failed, null)).toEqual({ kind: "error", message: "Your MANA authorization went out, but you then cancelled the purchase in your wallet, so nothing was bought. You can buy again, or turn that authorization off in Settings." });
      expect(failed).toMatchObject({ approvalSent: true, cause: answer });
      expect([relayed.length, wallet.sent.length]).toEqual([1, 0]);
    });
  });

  it("an offer below what the relay takes is refused with the sign-in that asked, and not at all while an earlier acceptance may still go through", async () => {
    restore?.();
    restore = fakeChain({ contracts: { [BOOK.collection]: heldBy(SELLER, MARKET), [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n } } });
    const creation = await createManaListing({ review: freshReview(), provider: fakeWallet({ key: `0x${"7".repeat(64)}` }), nft: { contractAddress: BOOK.collection, tokenId: "42", chainId: CHAIN.POLYGON }, priceWei: 1n, expiresAtMs: Date.now() + 60_000 });
    const wallet = fakeWallet();
    const trade = { ...creation, id: "t", contract: MARKET };
    const accept = () => relayAcceptTrade({ review: reviewAttempt(seenNow(), 41), provider: wallet, account: wallet.address, trade, tooLow: true, wait: noWait }).catch((e: unknown) => e);
    const refused = await accept();
    expect(refused).toMatchObject({ name: "MetaTransactionError", code: "sale_price_too_low", notSent: true, call: { signIn: 41 } });
    wallet.failNext("eth_sendTransaction", Object.assign(new Error("Disconnected."), { code: 4900 }));
    await acceptTrade({ review: freshReview(), provider: wallet, trade, buyer: wallet.address, wait: noWait }).catch(() => {});
    expect(await accept()).toBeInstanceOf(EarlierMayRunError);
    expect([wallet.signed.length, relayed.length, wallet.sent.length]).toEqual([0, 0, 0]);
  });

  describe("an older order on Polygon", () => {
    const VENUE = LEGACY_MARKETPLACE[CHAIN.POLYGON]!.address;
    const order = (price: bigint = AMOUNT) => ({ contractAddress: BOOK.collection, tokenId: "42", price: price.toString(), chainId: CHAIN.POLYGON, marketplaceAddress: VENUE });
    const buy = (wallet: FakeWallet, more: Partial<Parameters<typeof executeLegacyOrder>[0]> = {}) =>
      executeLegacyOrder({ review: freshReview(), provider: wallet, account: wallet.address, order: order(), wait: quick, ...more }).then((hash) => ({ hash, error: undefined }), (error: unknown) => ({ hash: undefined, error }));
    /** The relay refuses its n-th request, saying that it sent nothing. */
    const refuses = (n: number, code: string, status: number) => {
      const relay = globalThis.fetch;
      let asked = 0;
      globalThis.fetch = (async (...request: Parameters<typeof fetch>) => (++asked === n ? new Response(JSON.stringify({ ok: false, message: "no", code, error: code, not_sent: true }), { status }) : relay(...request))) as typeof fetch;
    };
    const calls = (abi: typeof LEGACY_MARKETPLACE_ABI | typeof ERC20_ABI, data: Hex) => {
      const call = decodeFunctionData({ abi, data } as never) as { functionName: string; args?: readonly unknown[] };
      return [call.functionName, lower(call.args)];
    };

    it.each([
      ["Ethereum", CHAIN.ETHEREUM],
      ["Polygon", CHAIN.POLYGON],
    ])("goes through the relay with its approval, from a wallet on %s that sends nothing", async (_, chainId) => {
      const wallet = fakeWallet({ chainId });
      const phases: string[] = [];
      expect((await buy(wallet, { onPhase: (p) => phases.push(p) })).error).toBeUndefined();
      expect(relayed.map((tx) => tx.params[0].toLowerCase())).toEqual([MANA_POLYGON, VENUE].map((to) => to.toLowerCase()));
      expect(calls(ERC20_ABI, relayedCall(relayed[0]!))).toEqual(["approve", [VENUE.toLowerCase(), AMOUNT]]);
      expect(calls(LEGACY_MARKETPLACE_ABI, relayedCall(relayed[1]!))).toEqual(["executeOrder", [BOOK.collection.toLowerCase(), 42n, AMOUNT]]);
      expect([phases, wallet.sent, wallet.chainId]).toEqual([["checking", "approving", "confirming", "pending"], [], chainId]);
    });

    it("pays for the step its buyer chose, and relays the other", async () => {
      refuses(1, "high_congestion", 503);
      const wallet = fakeWallet();
      expect((await buy(wallet)).error).toMatchObject({ name: "MetaTransactionError", code: "high_congestion", notSent: true });
      expect([relayed.length, wallet.sent.length]).toEqual([0, 0]);
      expect((await buy(wallet, { paid: "approval" })).error).toBeUndefined();
      expect(wallet.sent.map((tx) => calls(ERC20_ABI, tx.data))).toEqual([["approve", [VENUE.toLowerCase(), AMOUNT]]]);
      expect(relayed.map((tx) => tx.params[0].toLowerCase())).toEqual([VENUE.toLowerCase()]);
    });

    it("sends the purchase from the wallet only once its buyer chose it", async () => {
      allowance = AMOUNT;
      refuses(1, "high_congestion", 503);
      const wallet = fakeWallet();
      const { error } = await buy(wallet);
      expect(error).toMatchObject({ name: "MetaTransactionError", notSent: true });
      expect(wallet.sent).toEqual([]);
      expect((await buy(wallet, { paid: "sale" })).error).toBeUndefined();
      // The fee its buyer was shown is of this very call.
      expect((error as MetaTransactionError).call).toMatchObject({ chainId: CHAIN.POLYGON, from: wallet.address.toLowerCase(), to: wallet.sent[0]!.to, data: wallet.sent[0]!.data });
      expect(wallet.sent.map((tx) => calls(LEGACY_MARKETPLACE_ABI, tx.data))).toEqual([["executeOrder", [BOOK.collection.toLowerCase(), 42n, AMOUNT]]]);
      expect(relayed).toEqual([]);
    });

    it.each<[string, bigint, number]>([
      ["the approval", 0n, 1],
      ["the purchase", AMOUNT, 1],
    ])("doesn't know how %s ended once the relay's answer is lost, and sends nothing else", async (_, allowed, posts) => {
      allowance = allowed;
      const relay = globalThis.fetch;
      globalThis.fetch = (async (...request: Parameters<typeof fetch>) => {
        await relay(...request);
        throw new TypeError("Failed to fetch");
      }) as typeof fetch;
      const wallet = fakeWallet();
      const { error } = await buy(wallet);
      expect(error).toBeInstanceOf(OutcomeUnknownError);
      expect(error).toMatchObject({ relayed: true });
      expect([relayed.length, wallet.sent.length]).toEqual([posts, 0]);
    });

    it("signs nothing below what the relay takes, and at that price goes through it", async () => {
      const sells = (price: bigint) => {
        restore?.();
        restore = fakeChain({ contracts: { [VENUE]: orderedBy(SELLER, price), [BOOK.collection]: heldBy(SELLER, VENUE), [MANA_POLYGON]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "allowance" ? price : 0n) } } });
      };
      const wallet = fakeWallet();
      sells(MIN_RELAYED_SALE_WEI - 1n);
      expect((await buy(wallet, { order: order(MIN_RELAYED_SALE_WEI - 1n) })).error).toMatchObject({ name: "MetaTransactionError", code: "sale_price_too_low", notSent: true });
      expect([wallet.signed.length, relayed.length, wallet.sent.length]).toEqual([0, 0, 0]);
      expect((await buy(wallet, { order: order(MIN_RELAYED_SALE_WEI - 1n), paid: "sale" })).error).toBeUndefined();
      expect([relayed.length, wallet.sent.length]).toEqual([0, 1]);
      sells(MIN_RELAYED_SALE_WEI);
      expect((await buy(wallet, { order: order(MIN_RELAYED_SALE_WEI) })).error).toBeUndefined();
      expect([relayed.length, wallet.sent.length]).toEqual([1, 1]);
    });

    /** The relay takes its n-th request, and its answer never comes. */
    const loses = (n: number) => {
      const relay = globalThis.fetch;
      let asked = 0;
      globalThis.fetch = (async (...request: Parameters<typeof fetch>) => {
        const answer = await relay(...request);
        if (++asked === n) throw new TypeError("Failed to fetch");
        return answer;
      }) as typeof fetch;
    };
    const book = (id: Hex, allowed: bigint = AMOUNT) => {
      restore?.();
      restore = fakeChain({ contracts: { [VENUE]: orderedBy(SELLER, AMOUNT, id), [BOOK.collection]: heldBy(SELLER, VENUE), [MANA_POLYGON]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "allowance" ? allowed : 0n) } } });
    };
    const [ONE, OTHER] = [`0x${"0a".repeat(32)}`, `0x${"0b".repeat(32)}`] as [Hex, Hex];

    const chosen = (error: unknown) => {
      const { exit } = error as EarlierMayRunError;
      expect(exit).toBeDefined();
      return exit!;
    };
    /** Buys the order that its buyer reviewed, by its own id. */
    const buyOne = (wallet: FakeWallet, more: Parameters<typeof buy>[1] = {}) => buy(wallet, { order: { ...order(), id: ONE }, found: { id: ONE, seller: getAddress(SELLER) }, ...more });
    const wentOut = (wallet: FakeWallet) => [wallet.signed.length, relayed.length, wallet.sent.length];
    const lostByWallet = () => Object.assign(new Error("Disconnected."), { code: 4900 });

    it("buys the same order once more after a lost answer only once its buyer chose to, at the nonce of the first", async () => {
      book(ONE);
      loses(1);
      const wallet = fakeWallet();
      await buyOne(wallet);
      const { error } = await buyOne(wallet);
      expect(wentOut(wallet)).toEqual([1, 1, 0]);
      expect((await buyOne(wallet, { again: chosen(error) })).error).toBeUndefined();
      expect(wentOut(wallet)).toEqual([2, 2, 0]);
      const nonces = wallet.signed.map((typed) => (typeof typed === "string" ? JSON.parse(typed) : typed).message.nonce);
      expect(nonces[1]).toBe(nonces[0]);
    });

    /** The first try's answer is lost by the relay, and then the relay refuses the retry: what its buyer may pay for. */
    const refusedRetry = async (wallet: FakeWallet) => {
      book(ONE);
      loses(1);
      await buyOne(wallet);
      const again = chosen((await buyOne(wallet)).error);
      refuses(1, "high_congestion", 503);
      const refused = (await buyOne(wallet, { again })).error as MetaTransactionError;
      expect(refused).toMatchObject({ name: "MetaTransactionError", notSent: true });
      return { again, paying: refused.call!.exit! };
    };

    it("is paid for once while the relay may still run the first one, only after the relay said that it sent nothing", async () => {
      const wallet = fakeWallet();
      const { again, paying } = await refusedRetry(wallet);
      expect((await buyOne(wallet, { again, paid: "sale" })).error).toBeInstanceOf(EarlierMayRunError);
      expect(wallet.sent).toEqual([]);
      expect((await buyOne(wallet, { again: paying, paid: "sale" })).error).toBeUndefined();
      expect(wallet.sent.map((tx) => calls(LEGACY_MARKETPLACE_ABI, tx.data))).toEqual([["executeOrder", [BOOK.collection.toLowerCase(), 42n, AMOUNT]]]);
      expect((await buyOne(wallet, { again: paying, paid: "sale" })).error).toBeDefined();
      expect(wallet.sent).toHaveLength(1);
    });

    it("is offered again after each refusal while the relay keeps refusing", async () => {
      const wallet = fakeWallet();
      const { paying } = await refusedRetry(wallet);
      refuses(1, "quota_reached", 503);
      const next = (await buyOne(wallet, { again: paying })).error as MetaTransactionError;
      expect(next).toMatchObject({ name: "MetaTransactionError", notSent: true });
      expect((await buyOne(wallet, { again: next.call!.exit, paid: "sale" })).error).toBeUndefined();
      expect(wallet.sent).toHaveLength(1);
    });

    it("can be tried as often as its buyer wants, and never paid for, while the relay doesn't answer", async () => {
      book(ONE);
      const wallet = fakeWallet();
      loses(1);
      await buyOne(wallet);
      const nonces = new Set<unknown>();
      for (let n = 0; n < 3; n++) {
        const again = chosen((await buyOne(wallet)).error);
        expect((await buyOne(wallet, { again, paid: "sale" })).error).toBeInstanceOf(EarlierMayRunError);
        loses(1);
        const { error } = await buyOne(wallet, { again });
        expect(error).toBeInstanceOf(OutcomeUnknownError);
        expect(error).not.toBeInstanceOf(MetaTransactionError);
      }
      for (const typed of wallet.signed) nonces.add((typeof typed === "string" ? JSON.parse(typed) : typed).message.nonce);
      expect([wallet.signed.length, nonces.size, wallet.sent.length]).toEqual([4, 1, 0]);
    });

    it.each<[string, () => ReturnType<typeof orderedBy>]>([
      ["another order", () => orderedBy(SELLER, AMOUNT, OTHER)],
      ["another price", () => orderedBy(SELLER, AMOUNT + 1n, ONE)],
      ["another seller", () => orderedBy(OTHER_SELLER, AMOUNT, ONE)],
      ["an order it can't read", () => ({ ...orderedBy(SELLER, AMOUNT, ONE), answer: () => { throw new Error("no answer"); } })],
    ])("sends nothing for whoever chose to pay when the chain then has %s", async (_, now) => {
      const wallet = fakeWallet();
      const { paying } = await refusedRetry(wallet);
      restore?.();
      restore = fakeChain({ contracts: { [VENUE]: now(), [BOOK.collection]: heldBy(SELLER, VENUE), [MANA_POLYGON]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "allowance" ? AMOUNT : 0n) } } });
      expect((await buyOne(wallet, { again: paying, paid: "sale" })).error).toBeDefined();
      expect(wallet.sent).toEqual([]);
    });

    it("is paid for once more after the wallet lost the first one and the relay refused, with its order read again before each", async () => {
      book(ONE);
      const wallet = fakeWallet();
      wallet.failNext("eth_sendTransaction", lostByWallet());
      await buyOne(wallet, { paid: "sale" });
      const again = chosen((await buyOne(wallet)).error);
      refuses(1, "high_congestion", 503);
      const refused = (await buyOne(wallet, { again })).error as MetaTransactionError;
      expect(refused).toMatchObject({ name: "MetaTransactionError", notSent: true });
      // The first one's choice is spent: only the one that the refusal carries pays.
      expect((await buyOne(wallet, { again, paid: "sale" })).error).toBeInstanceOf(EarlierMayRunError);
      expect(wallet.sent).toEqual([]);
      expect((await buyOne(wallet, { again: refused.call!.exit, paid: "sale" })).error).toBeUndefined();
      expect(wallet.sent).toHaveLength(1);
    });

    it.each<[string, () => void]>([
      ["another order, at the same price", () => book(OTHER)],
      ["the same one at another price", () => {
        restore?.();
        restore = fakeChain({ contracts: { [VENUE]: orderedBy(SELLER, AMOUNT + 1n, ONE), [BOOK.collection]: heldBy(SELLER, VENUE), [MANA_POLYGON]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "allowance" ? AMOUNT : 0n) } } });
      }],
      ["another seller's", () => {
        restore?.();
        restore = fakeChain({ contracts: { [VENUE]: orderedBy(OTHER_SELLER, AMOUNT, ONE), [BOOK.collection]: heldBy(OTHER_SELLER, VENUE), [MANA_POLYGON]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "allowance" ? AMOUNT : 0n) } } });
      }],
      ["none: it was bought", () => {
        restore?.();
        restore = fakeChain({ contracts: { [VENUE]: orderedBy(SELLER, 0n, `0x${"00".repeat(32)}`), [BOOK.collection]: heldBy(SELLER, VENUE), [MANA_POLYGON]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "allowance" ? AMOUNT : 0n) } } });
      }],
    ])("sends nothing when Try again finds %s", async (_, now) => {
      book(ONE);
      const wallet = fakeWallet();
      wallet.failNext("eth_sendTransaction", lostByWallet());
      await buyOne(wallet, { paid: "sale" });
      const again = chosen((await buyOne(wallet)).error);
      const before = wentOut(wallet);
      now();
      expect((await buyOne(wallet, { again })).error).toMatchObject({ name: "ListingEndedError" });
      expect(wentOut(wallet)).toEqual(before);
    });

    it("asks for the approval its retry needs, and pays for it, without losing the choice to buy again", async () => {
      let given = 0n;
      restore?.();
      restore = fakeChain({ contracts: { [VENUE]: orderedBy(SELLER, AMOUNT, ONE), [BOOK.collection]: heldBy(SELLER, VENUE), [MANA_POLYGON]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "allowance" ? given : 0n) } } });
      const wallet = fakeWallet();
      given = AMOUNT;
      wallet.failNext("eth_sendTransaction", lostByWallet());
      await buyOne(wallet, { paid: "sale" });
      given = 0n;
      const { error } = await buyOne(wallet);
      expect(error).toBeInstanceOf(EarlierMayRunError);
      const again = chosen(error);
      refuses(1, "high_congestion", 503);
      expect((await buyOne(wallet, { again })).error).toMatchObject({ name: "MetaTransactionError", notSent: true });
      expect((await buyOne(wallet, { again, paid: "approval" })).error).toBeUndefined();
      expect(wallet.sent.map((tx) => tx.to.toLowerCase())).toEqual([MANA_POLYGON.toLowerCase()]);
      expect(relayed.map((tx) => tx.params[0].toLowerCase())).toEqual([VENUE.toLowerCase()]);
    });

    it("a lost purchase never goes again unasked, nor for another order, and no approval is asked for that one meanwhile", async () => {
      book(ONE);
      loses(1);
      const wallet = fakeWallet();
      expect((await buy(wallet)).error).toBeInstanceOf(OutcomeUnknownError);
      expect((await buy(wallet)).error).toBeInstanceOf(EarlierMayRunError);
      expect((await buy(wallet, { paid: "sale" })).error).toBeInstanceOf(EarlierMayRunError);
      // Another order of the same token, at the same price, whose approval would serve the first one too.
      book(OTHER, 0n);
      const signed = wallet.signed.length;
      const { error } = await buy(wallet);
      expect(error).toBeInstanceOf(EarlierMayRunError);
      expect(error).toMatchObject({ exit: undefined });
      expect([signed, wallet.signed.length, relayed.length, wallet.sent.length]).toEqual([1, 1, 1, 0]);
    });

    describe("with its approval missing, while another tab buys the same token", () => {
      const purchase = (from: string) => ({ chainId: CHAIN.POLYGON, from, to: VENUE, data: encodeFunctionData({ abi: LEGACY_MARKETPLACE_ABI, functionName: "executeOrder", args: [BOOK.collection as Hex, 42n, AMOUNT] }) });
      /** `wallet`, with `then` run while this purchase is about to read what the marketplace may take. */
      const during = (wallet: FakeWallet, then: () => Promise<void>): FakeWallet => {
        let reads = 0;
        return { ...wallet, request: async (args) => {
          if (args.method === "eth_accounts" && ++reads === 2) await then();
          return wallet.request(args);
        } };
      };
      const asks = async (paid: "approval" | undefined, then: (from: string) => Promise<void>) => {
        book(ONE, 0n);
        const wallet = fakeWallet();
        const steps: string[] = [];
        const { error } = await buy(during(wallet, () => then(wallet.address)), { paid, onStep: (step) => steps.push(step) });
        return { error, steps, went: [wallet.signed.length, relayed.length, wallet.sent.length] };
      };
      const other = (from: string, end: (record: { refused(): void }) => Promise<void> | void) =>
        inTurn(purchase(from), "relay", { review: freshReview(), reads: attemptReads(purchase(from)) }, async (turn) => end(turn.open(0n)));

      it.each([undefined, "approval"] as const)("asks for no approval once that one's answer was lost (paid: %s)", async (paid) => {
        const { error, steps, went } = await asks(paid, (from) => other(from, () => {}));
        // Its review didn't know of that one: it is read again before anything else.
        expect(error).toBeInstanceOf(AttemptStaleError);
        expect([steps, went]).toEqual([[], [0, 0, 0]]);
      });

      it.each([undefined, "approval"] as const)("asks for no approval once that one came and went (paid: %s)", async (paid) => {
        const { error, went } = await asks(paid, (from) => other(from, (record) => record.refused()));
        expect(error).toBeInstanceOf(AttemptStaleError);
        expect(went).toEqual([0, 0, 0]);
      });

      it.each([undefined, "approval"] as const)("asks for no approval while that one is still being made (paid: %s)", async (paid) => {
        let done!: () => void;
        const { error, went } = await asks(paid, async (from) => {
          let holds!: () => void;
          const held = new Promise<void>((resolve) => (holds = resolve));
          void inTurn(purchase(from), "relay", { review: freshReview(), reads: attemptReads(purchase(from)) }, () => {
            holds();
            return new Promise<void>((resolve) => (done = resolve));
          });
          await held;
        });
        done();
        expect(error).toBeInstanceOf(AttemptBusyError);
        expect(went).toEqual([0, 0, 0]);
      });

      it.each([undefined, "approval"] as const)("lets no other one begin while its approval is asked for (paid: %s)", async (paid) => {
        book(ONE, 0n);
        const wallet = fakeWallet();
        const method = paid ? "eth_sendTransaction" : "eth_signTypedData_v4";
        let tried: unknown;
        const watched: FakeWallet = { ...wallet, request: async (args) => {
          if (args.method === method && tried === undefined) tried = await other(wallet.address, () => {}).catch((e: unknown) => e);
          return wallet.request(args);
        } };
        await buy(watched, { paid });
        expect(tried).toBeInstanceOf(AttemptBusyError);
      });
    });

    it("says that the approval is what may still run, and offers that one again, after a page loaded again", async () => {
      book(ONE, 0n);
      const wallet = fakeWallet();
      wallet.failNext("eth_sendTransaction", Object.assign(new Error("Disconnected."), { code: 4900 }));
      await buy(wallet, { paid: "approval" });
      resetUnconfirmedApprovalsForTests();
      const steps: string[] = [];
      const first = await buy(wallet, { onStep: (step) => steps.push(step) });
      expect(first.error).toBeInstanceOf(EarlierMayRunError);
      expect((first.error as EarlierMayRunError).exit).toBeDefined();
      expect([steps, wallet.signed.length, relayed.length]).toEqual([["approval"], 0, 0]);
      const review = reviewAttempt(seenNow(), undefined, (first.error as EarlierMayRunError).exit);
      await buy(wallet, { review, onStep: (step) => steps.push(step) });
      expect(relayed[0]!.params[0].toLowerCase()).toBe(MANA_POLYGON.toLowerCase());
    });

    it.each([
      ["disconnected, though it says that its owner refused", Object.assign(new Error("User rejected the request."), { code: 4900 }), EarlierMayRunError],
      ["lost its network, though it says that there are no funds", Object.assign(new Error("insufficient funds"), { code: 4901 }), EarlierMayRunError],
      ["was told no by its owner", Object.assign(new Error("No."), { code: 4001 }), undefined],
    ])("asks the relay after a wallet %s only if nothing can have gone out", async (_, answer, next) => {
      allowance = AMOUNT;
      const wallet = fakeWallet();
      wallet.failNext("eth_sendTransaction", answer);
      expect((await buy(wallet, { paid: "sale" })).error).toBeDefined();
      const { error } = await buy(wallet);
      if (next) expect(error).toBeInstanceOf(next);
      else expect(error).toBeUndefined();
      expect(relayed).toHaveLength(next ? 0 : 1);
    });

    it("offers no fee to pay below what the relay takes while an earlier purchase may still go through, and looks again without sending", async () => {
      const low = MIN_RELAYED_SALE_WEI - 1n;
      restore?.();
      restore = fakeChain({ contracts: { [VENUE]: orderedBy(SELLER, low), [BOOK.collection]: heldBy(SELLER, VENUE), [MANA_POLYGON]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "allowance" ? AMOUNT : 0n) } } });
      const wallet = fakeWallet();
      wallet.failNext("eth_sendTransaction", Object.assign(new Error("Disconnected."), { code: 4900 }));
      await buy(wallet, { order: order(low), paid: "sale" });
      const { error } = await buy(wallet, { order: order(low) });
      expect(error).toBeInstanceOf(EarlierMayRunError);
      expect(error).not.toBeInstanceOf(MetaTransactionError);
      expect(await (error as EarlierMayRunError).check!()).toBe(true);
      expect([wallet.signed.length, relayed.length, wallet.sent.length]).toEqual([0, 0, 0]);
    });

    it("a refusal over an earlier one still open looks again without sending", async () => {
      allowance = AMOUNT;
      loses(1);
      const wallet = fakeWallet();
      const by = { order: { ...order(), id: `0x${"01".repeat(32)}` } };
      await buy(wallet, by);
      refuses(1, "high_congestion", 503);
      const { error } = await buy(wallet, by);
      expect(error).toBeInstanceOf(EarlierMayRunError);
      const before = [wallet.signed.length, relayed.length];
      expect(await (error as EarlierMayRunError).check!()).toBe(true);
      expect([wallet.signed.length, relayed.length]).toEqual(before);
    });

    it("keeps with a price too low the sign-in that asked, though another one came during its last read", async () => {
      const low = MIN_RELAYED_SALE_WEI - 1n;
      restore?.();
      restore = fakeChain({ contracts: { [VENUE]: orderedBy(SELLER, low), [BOOK.collection]: heldBy(SELLER, VENUE), [MANA_POLYGON]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "allowance" ? AMOUNT : 0n) } } });
      const { error } = await buy(fakeWallet(), { order: order(low), review: reviewAttempt(seenNow(), 41) });
      expect((error as MetaTransactionError).call).toMatchObject({ signIn: 41, revision: null });
    });

    it("gets to pay for one below what the relay takes, with its permission missing and the relay refusing that too", async () => {
      const price = MIN_RELAYED_SALE_WEI - 1n;
      let given = 0n;
      restore?.();
      restore = fakeChain({ contracts: { [VENUE]: orderedBy(SELLER, price), [BOOK.collection]: heldBy(SELLER, VENUE), [MANA_POLYGON]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "allowance" ? given : 0n) } } });
      const relay = globalThis.fetch;
      globalThis.fetch = (async () => new Response(JSON.stringify({ ok: false, message: "no", code: "high_congestion", not_sent: true }), { status: 503 })) as typeof fetch;
      onTestFinished(() => void (globalThis.fetch = relay));
      const wallet = fakeWallet();
      const attempt = async (paid?: "approval" | "sale") => {
        const phases: string[] = [];
        const { error } = await buy(wallet, { order: order(price), paid, onPhase: (phase) => phases.push(phase) });
        return { code: (error as MetaTransactionError | undefined)?.code, call: (error as MetaTransactionError | undefined)?.call, last: phases.at(-1) };
      };
      // The permission is refused first, and is what its buyer is asked to pay for.
      const first = await attempt();
      expect([first.code, first.last]).toEqual(["high_congestion", "approving"]);
      wallet.request = ((ask) => async (args) => {
        const answer = await ask(args);
        if (args.method === "eth_sendTransaction") given = price;
        return answer;
      })(wallet.request.bind(wallet)) as typeof wallet.request;
      // Paid for, the purchase is asked for next, never the permission again.
      const second = await attempt("approval");
      expect([second.code, second.last]).toEqual(["sale_price_too_low", "checking"]);
      expect((await attempt("sale")).code).toBeUndefined();
      expect(wallet.sent.map((tx) => ({ to: tx.to, data: tx.data }))).toEqual([first.call, second.call].map((call) => ({ to: call!.to, data: call!.data })));
    });

    it.each<[string, "sale" | undefined, string, number]>([
      ["is handed to the relay", undefined, "eth_signTypedData_v4", 1],
      ["is paid for", "sale", "eth_accounts", 0],
    ])("sends nothing for one that was sold before it %s", async (_, paid, during, signs) => {
      allowance = AMOUNT;
      const wallet = fakeWallet();
      const provider = {
        ...wallet,
        async request(args: { method: string; params?: unknown[] }) {
          const answer = await wallet.request(args);
          if (args.method === during) {
            restore?.();
            restore = fakeChain({ contracts: { [VENUE]: orderedBy(SELLER, 0n, `0x${"00".repeat(32)}`), [BOOK.collection]: heldBy(SELLER, VENUE), [MANA_POLYGON]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "allowance" ? AMOUNT : 0n) } } });
          }
          return answer;
        },
      };
      const { error } = await buy(wallet, { provider, paid });
      expect(error).toMatchObject({ name: "ListingEndedError" });
      expect([wallet.signed.length, relayed.length, wallet.sent.length]).toEqual([signs, 0, 0]);
    });
  });

  it("a nonce read that never answers ends the approval unprompted and unsent, and frees the next purchase", async () => {
    nonceStalled = true;
    const wallet = fakeWallet();
    await expect(approve(wallet, AMOUNT, quick)).rejects.toMatchObject({ name: "ReadTimeoutError" });
    expect(wallet.signed).toHaveLength(0);
    expect(relayed).toHaveLength(0);
    nonceStalled = false;
    await expect(approve(wallet, AMOUNT, quick)).resolves.toBe(approvalHash(1));
  });

  it("an account read that never answers when a queued purchase starts ends that purchase unsent", async () => {
    const { provider, box } = switchable();
    onRelay = () => {
      box.stallAccounts = true;
    };
    const [first, second] = await Promise.allSettled([approve(provider, AMOUNT, quick), approve(provider, AMOUNT, quick)]);
    expect(first).toMatchObject({ status: "fulfilled", value: approvalHash(1) });
    expect(second).toMatchObject({ status: "rejected", reason: { name: "ReadTimeoutError" } });
    expect(relayed).toHaveLength(1);
  });

  it("a purchase queued behind one whose wallet request never settles gives up unsent, and so does the next", async () => {
    const { provider, box } = switchable();
    box.stallSign = true;
    // The wallet dropped the signature request without rejecting it: this decision never ends.
    void approve(provider).catch(() => {});
    const behind = () => ensureManaAllowance({ review: freshReview(), provider, chainId: CHAIN.POLYGON, spender: SPENDER, amount: AMOUNT, wait: noWait, queueTimeoutMs: 20 });
    await expect(behind()).rejects.toMatchObject({ name: "ApprovalBusyError" });
    // Giving up does not let a later purchase past the stuck one.
    await expect(behind()).rejects.toMatchObject({ name: "ApprovalBusyError" });
    expect(relayed).toHaveLength(0);
  });

  it("a relayed approval whose hash never gets a receipt ends once the owner's nonce is past the one it signed", async () => {
    pending.add(approvalHash(1));
    const wallet = fakeWallet();
    await expect(approve(wallet)).rejects.toMatchObject({ name: "TxPendingError", txHash: approvalHash(1) });
    // Still unmined and the nonce has not moved: it still holds a second approval back.
    await expect(approve(wallet)).rejects.toMatchObject({ name: "TxPendingError", txHash: approvalHash(1) });
    // The relay's replacement ran (the nonce moved) and a sale spent that allowance; the first hash never mines.
    nonceNow = 1n;
    // What this one confirmed is from before it ended: only one confirmed after that asks again.
    await expect(approve(wallet)).rejects.toMatchObject({ name: "AttemptStaleError" });
    await expect(approve(wallet)).resolves.toBe(approvalHash(2));
    expect(relayed).toHaveLength(2);
  });

  it("a purchase queued behind another ends unsent once the wallet disconnected", async () => {
    const { provider, box } = switchable();
    onRelay = () => {
      box.current = null;
    };
    const [first, second] = await Promise.allSettled([approve(provider), approve(provider)]);
    expect(first.status).toBe("fulfilled");
    expect(second.status).toBe("rejected");
    expect(relayed).toHaveLength(1);
  });

  it("a first wait whose receipt read never answers ends pending on its hash, and the purchase queued behind it too", async () => {
    stalled.add(approvalHash(1));
    const wallet = fakeWallet();
    const both = await Promise.allSettled([approve(wallet, AMOUNT, quick), approve(wallet, AMOUNT, quick)]);
    expect(both.map((r) => r.status === "rejected" && (r.reason as TxPendingError).txHash)).toEqual([approvalHash(1), approvalHash(1)]);
    expect(relayed).toHaveLength(1);
  });

  it("an allowance read that fails before sending sends nothing, and frees the next purchase", async () => {
    allowanceDown = true;
    const wallet = fakeWallet();
    await expect(approve(wallet)).rejects.toThrow("We couldn't read your MANA authorization. Nothing was sent. Try again in a moment.");
    expect(relayed).toHaveLength(0);
    allowanceDown = false;
    await expect(approve(wallet)).resolves.toBe(approvalHash(1));
  });

  it("two buys at once send one approval: the second waits for the first, then reads its own allowance", async () => {
    onRelay = () => {
      allowance = AMOUNT;
    };
    const wallet = fakeWallet();
    expect(await Promise.all([approve(wallet), approve(wallet)])).toEqual([approvalHash(1), null]);
    expect(relayed).toHaveLength(1);
  });

  it("two buys at once with the first approval unmined: both stop on its hash", async () => {
    pending.add(approvalHash(1));
    const wallet = fakeWallet();
    const both = await Promise.allSettled([approve(wallet), approve(wallet)]);
    expect(both.map((r) => r.status === "rejected" && (r.reason as TxPendingError).txHash)).toEqual([approvalHash(1), approvalHash(1)]);
    expect(relayed).toHaveLength(1);
  });

  it("a second buy for more, queued behind the first, asks for its own amount only once confirmed again after the first", async () => {
    const MORE = manaFromWhole(5);
    onRelay = (n) => {
      allowance = n === 1 ? AMOUNT : MORE;
    };
    const wallet = fakeWallet();
    const [first, second] = await Promise.allSettled([approve(wallet), approve(wallet, MORE)]);
    expect([first, second]).toMatchObject([{ value: approvalHash(1) }, { reason: { name: "AttemptStaleError" } }]);
    expect(relayed).toHaveLength(1);
    expect(await approve(wallet, MORE)).toBe(approvalHash(2));
    expect(relayed).toHaveLength(2);
  });

  it("says nothing of what an earlier one allows: here another approval may have set what is allowed", async () => {
    pending.add(approvalHash(1));
    await expect(approve()).rejects.toMatchObject({ name: "TxPendingError", txHash: approvalHash(1) });
    // Set from somewhere else meanwhile: more than the first asks for, and less than the second.
    allowance = manaFromWhole(4);
    await expect(approve(fakeWallet(), manaFromWhole(5))).rejects.toMatchObject({ name: "TxPendingError", txHash: approvalHash(1), allows: null });
  });

  it("an allowance that covers a smaller buy lets it pass, and keeps the larger approval's hash", async () => {
    allowance = manaFromWhole(1);
    pending.add(approvalHash(1));
    const wallet = fakeWallet();
    await expect(approve(wallet)).rejects.toMatchObject({ name: "TxPendingError", txHash: approvalHash(1) });
    await expect(approve(wallet, manaFromWhole(1))).resolves.toBeNull();
    await expect(approve(wallet)).rejects.toMatchObject({ name: "TxPendingError", txHash: approvalHash(1) });
    expect(relayed).toHaveLength(1);
  });

  it("a retry whose receipt read never answers stops on the known hash in bounded time, and keeps it", async () => {
    pending.add(approvalHash(1));
    const wallet = fakeWallet();
    await expect(approve(wallet)).rejects.toBeInstanceOf(TxPendingError);
    pending.delete(approvalHash(1));
    stalled.add(approvalHash(1));
    await expect(approve(wallet, AMOUNT, quick)).rejects.toMatchObject({ name: "TxPendingError", txHash: approvalHash(1) });
    await expect(approve(wallet, AMOUNT, quick)).rejects.toMatchObject({ name: "TxPendingError", txHash: approvalHash(1) });
    expect(relayed).toHaveLength(1);
  });

  it("sends no second approval while the first is unmined: a second buy stops on the first one's hash", async () => {
    pending.add(approvalHash(1));
    const wallet = fakeWallet();
    await expect(approve(wallet)).rejects.toMatchObject({ name: "TxPendingError", txHash: approvalHash(1) });
    await expect(approve(wallet)).rejects.toMatchObject({ name: "TxPendingError", txHash: approvalHash(1) });
    expect(relayed).toHaveLength(1);
  });

  it("once the first approval mines, the next buy reads the allowance again and sends none", async () => {
    pending.add(approvalHash(1));
    const wallet = fakeWallet();
    await expect(approve(wallet)).rejects.toBeInstanceOf(TxPendingError);
    pending.delete(approvalHash(1));
    allowance = AMOUNT;
    await expect(approve(wallet)).resolves.toBeNull();
    expect(relayed).toHaveLength(1);
  });

  it("a first approval that reverted is forgotten: the next buy sends a new one", async () => {
    pending.add(approvalHash(1));
    const wallet = fakeWallet();
    await expect(approve(wallet)).rejects.toBeInstanceOf(TxPendingError);
    pending.delete(approvalHash(1));
    reverted.add(approvalHash(1));
    await expect(approve(wallet)).resolves.toBe(approvalHash(2));
    expect(relayed).toHaveLength(2);
  });

  it("holds back only the same owner and spender", async () => {
    pending.add(approvalHash(1));
    await expect(approve(fakeWallet())).rejects.toBeInstanceOf(TxPendingError);
    await expect(approve(fakeWallet({ key: `0x${"7".repeat(64)}` }))).resolves.toBe(approvalHash(2));
    expect(relayed).toHaveLength(2);
  });
});

describe("how a MANA buy that threw ended", () => {
  const SALE = `0x${"d".repeat(64)}`;
  const APPROVAL = `0x${"a".repeat(64)}`;

  it("a wait that ran out before the sale went out is the approval's, and carries its hash", () => {
    expect(purchaseFailure(new TxPendingError(APPROVAL, "The MANA approval"), null)).toEqual({ kind: "approval-pending", txHash: APPROVAL, clears: false, allows: null });
    expect(purchaseFailure(new TxPendingError(APPROVAL, "The MANA approval", true), null)).toEqual({ kind: "approval-pending", txHash: APPROVAL, clears: true, allows: null });
    expect(purchaseFailure(new TxPendingError(SALE, "The purchase"), SALE)).toEqual({ kind: "pending", txHash: SALE });
  });

  it("a revert before the sale went out is the approval's, not a sold listing", () => {
    expect(purchaseFailure(new TxRevertedError(APPROVAL), null)).toEqual({ kind: "error", message: APPROVAL_REVERTED });
    expect(purchaseFailure(new TxRevertedError(SALE), SALE)).toEqual({ kind: "error", message: expect.stringMatching(/listing may have been sold/) });
  });
});
