// @vitest-environment jsdom
import { freshReview } from "@dcl/one-ui/apps/shop/checkout/fresh-review";
import "../../test-setup";
import { decodeFunctionData, parseAbi, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeLocks } from "@dcl/one-ui/apps/shop/checkout/fakes";
import { landNetwork } from "@shop/land/contracts";
import { ERC20_ABI, ERC721_ABI, LEGACY_MARKETPLACE, LEGACY_MARKETPLACE_ABI, COLLECTION_V2_ABI, latestOffChainMarketplace, MARKETPLACE_ABI, manaToken } from "@shop/market/lib/contracts";
import type { OnChainTrade } from "@shop/market/lib/sendIntent";
import { SIGNATURES_ABI, tradeSignatureKeys } from "@shop/market/lib/signatureKeys";
import { CHAIN } from "@shop/model/chain";
import { manaFromWhole } from "@shop/model/money";
import { BOOK } from "@shop/payment/fixtures";
import { setShopClient } from "@play/shop/api";
import { resetApprovalQueueForTests } from "@web-core/approvalQueue";
import { resetUnconfirmedApprovalsForTests } from "../lib/mana";
import { createManaListing, onChainTrade } from "../lib/trades";
import { purchaseFailure } from "../lib/tx";
import { fakeChain, fakeShop, fakeWallet, noWait, STALL, type FakeWallet } from "../testing";
import { buyTradeWithMana, executeLegacyOrder } from "./executeOrder";
import { orderSellerPermission } from "./sellerPermission";

const LEGACY = LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address;
const MARKET = latestOffChainMarketplace(CHAIN.ETHEREUM).address;
const MANA = manaToken(CHAIN.ETHEREUM).address;
const TOKEN = { contractAddress: BOOK.land, tokenId: "42" };
const ESTATE = { contractAddress: landNetwork(CHAIN.ETHEREUM).estate, tokenId: "7" };
/** What stands for the Estate's parcels, as the buyer reviewed them and its seller signed for them. */
const PARCELS: Hex = `0x${"5e".repeat(32)}`;
const PRICE = manaFromWhole(3500);
const SELLER = fakeWallet({ key: `0x${"7".repeat(64)}`, chainId: CHAIN.ETHEREUM });
const NEXT = `0x${"9".repeat(40)}`;
const NONE = `0x${"0".repeat(40)}`;
/** What the marketplace answers for a token with no order. */
const NO_ORDER = [`0x${"00".repeat(32)}`, NONE, NONE, 0n, 0n];
/** What the chain says the time is, and when the listing runs out. This device's clock says neither. */
const NOW = 4_000_000_000;
const ENDS = NOW + 3_600;

const GONE = "This listing is no longer available, so nothing was bought. Refresh the page to see it as it is now.";
const WENT = "Your MANA authorization went out, but this listing is no longer available, so nothing was bought. You can turn that authorization off in Settings.";

/** `cancelled` is which of its keys the listing is recorded under. */
/** `all`, `one`: what the token's contract says of the permission the seller gave over all of theirs, and over that one. */
type Listing = { all?: unknown; one?: unknown; seller?: string; id?: Hex; price?: bigint; owner?: unknown; cancelled?: unknown; indexes?: Partial<Record<string, unknown>>; order?: unknown; parcels?: unknown };
/** `head`: the newest block of the node that answers, 100 unless a test says. */
type State = { allowance: bigint; time?: number; head?: unknown; listing: Listing; keys?: readonly Hex[] };

let restore: (() => void) | null = null;
let chain: State;

beforeEach(() => {
  const locks = createFakeLocks();
  vi.stubGlobal("navigator", Object.defineProperty(Object.create(navigator), "locks", { get: () => locks, configurable: true }));
  resetUnconfirmedApprovalsForTests();
  resetApprovalQueueForTests();
  chain = { allowance: PRICE, time: NOW, listing: {} };
});
afterEach(() => {
  restore?.();
  restore = null;
  vi.unstubAllGlobals();
});

/** The chain as `chain` says it is at each read. */
function listen() {
  restore?.();
  /** What a token's contract says of the marketplace that sells it here, and of no other. */
  const permission = (fn: string, args: readonly unknown[]) => {
    const { all = true, one = NONE } = chain.listing;
    if (fn === "getApproved") return one;
    return typeof all === "boolean" ? all && String(args[0]).toLowerCase() === SELLER.address && [LEGACY, MARKET].some((book) => book.toLowerCase() === String(args[1]).toLowerCase()) : all;
  };
  const answer = (fn: string, args: readonly unknown[]) => {
    if (fn === "cancelledSignatures") return typeof chain.listing.cancelled === "number" ? args[0] === chain.keys![chain.listing.cancelled] : (chain.listing.cancelled ?? false);
    // Another account's index says nothing of this listing.
    if (fn === "signerSignatureIndex" && String(args[0]).toLowerCase() !== SELLER.address) return 9n;
    return chain.listing.indexes?.[fn] ?? 0n;
  };
  restore = fakeChain({
    get time() {
      return chain.time;
    },
    head: () => ("head" in chain ? (chain.head as number) : 100),
    contracts: {
      [MANA]: { abi: ERC20_ABI, answer: () => chain.allowance },
      [BOOK.land]: { abi: ERC721_ABI, answer: (fn, args) => (fn !== "ownerOf" ? permission(fn, args) : String(args[0]) !== TOKEN.tokenId ? NEXT : "owner" in chain.listing ? chain.listing.owner : SELLER.address) },
      [ESTATE.contractAddress]: {
        abi: [...ERC721_ABI, ...parseAbi(["function verifyFingerprint(uint256,bytes) view returns (bool)"])],
        answer: (fn, args) => {
          if (fn === "getApproved" || fn === "isApprovedForAll") return permission(fn, args);
          const same = String(args[0]) === ESTATE.tokenId;
          return fn === "ownerOf" ? (same ? SELLER.address : NEXT) : (chain.listing.parcels ?? (same && args[1] === PARCELS));
        },
      },
      [LEGACY]: {
        abi: LEGACY_MARKETPLACE_ABI,
        answer: (_, args) => {
          const named = [TOKEN, ESTATE].some((token) => token.contractAddress.toLowerCase() === String(args[0]).toLowerCase() && token.tokenId === String(args[1]));
          if (!named) return NO_ORDER;
          const { order, id = `0x${"01".repeat(32)}`, seller = SELLER.address, price = PRICE } = chain.listing;
          return order ?? [id, seller, BOOK.land, price, BigInt(ENDS)];
        },
      },
      [MARKET]: { abi: [...MARKETPLACE_ABI, ...SIGNATURES_ABI], answer },
    },
  });
}

const quick = { ...noWait, readTimeoutMs: 20 };
const buyOrder = (wallet: FakeWallet, onPhase?: (phase: string) => void, { token = TOKEN, fingerprint }: { token?: typeof TOKEN; fingerprint?: Hex } = {}) =>
  executeLegacyOrder({ review: freshReview(), provider: wallet, account: wallet.address, fingerprint, order: { ...token, price: PRICE.toString(), chainId: CHAIN.ETHEREUM, marketplaceAddress: LEGACY }, wait: quick, onPhase });
async function buyTrade(wallet: FakeWallet, onPhase?: (phase: string) => void, { token = TOKEN, fingerprint, index = 0 }: { token?: typeof TOKEN; fingerprint?: Hex; index?: unknown } = {}) {
  const creation = await createManaListing({ review: freshReview(), provider: SELLER, nft: { ...token, chainId: CHAIN.ETHEREUM }, fingerprint, priceWei: PRICE, expiresAtMs: ENDS * 1000 }, { readIndexes: async () => ({ contractSignatureIndex: 0, signerSignatureIndex: 0 }) });
  const checks = { ...creation.checks, contractSignatureIndex: index as number, signerSignatureIndex: index as number };
  const trade = { ...creation, checks, id: "t", contract: MARKET };
  chain.keys = tradeSignatureKeys(onChainTrade(trade, wallet.address) as unknown as OnChainTrade, MARKET, CHAIN.ETHEREUM);
  return buyTradeWithMana({ review: freshReview(), provider: wallet, account: wallet.address, trade, token, wait: quick, onPhase });
}

/** What the wallet was asked to send, by the name of each call. */
const asked = (wallet: FakeWallet) => wallet.sent.map((tx) => decodeFunctionData({ abi: [...ERC20_ABI, ...LEGACY_MARKETPLACE_ABI, ...MARKETPLACE_ABI], data: tx.data as Hex }).functionName);

const ENDED: [string, "an order" | "a signed listing", (chain: State) => void][] = [
  ["was sold or taken down", "an order", ({ listing }) => void (listing.order = NO_ORDER)],
  ["has another price", "an order", ({ listing }) => void (listing.price = PRICE + 1n)],
  ["ran out by the chain's clock", "an order", (now) => void (now.time = ENDS)],
  ["is for a token its seller no longer holds", "an order", ({ listing }) => void (listing.owner = NEXT)],
  // Under one key only, by the generation of its contract.
  ["was cancelled by its signature", "a signed listing", ({ listing }) => void (listing.cancelled = 0)],
  ["was cancelled by its signer and signature", "a signed listing", ({ listing }) => void (listing.cancelled = 1)],
  ["was cancelled by its signer and what it says", "a signed listing", ({ listing }) => void (listing.cancelled = 2)],
  ["was cancelled with all its seller had signed", "a signed listing", ({ listing }) => void (listing.indexes = { signerSignatureIndex: 1n })],
  ["was cancelled with all that was signed for its contract", "a signed listing", ({ listing }) => void (listing.indexes = { contractSignatureIndex: 1n })],
  // Either one proves it, whatever happens to the read of the other.
  ["was cancelled with all its seller had signed, and nobody answers about its contract", "a signed listing", ({ listing }) => void (listing.indexes = { signerSignatureIndex: 1n, contractSignatureIndex: STALL })],
  ["was cancelled with all that was signed for its contract, and nobody answers about its seller", "a signed listing", ({ listing }) => void (listing.indexes = { contractSignatureIndex: 1n, signerSignatureIndex: STALL })],
  ["was bought already", "a signed listing", ({ listing }) => void (listing.indexes = { signatureUses: 1n })],
  ["ran out by the chain's clock", "a signed listing", (now) => void (now.time = ENDS)],
  ["is for a token its seller no longer holds", "a signed listing", ({ listing }) => void (listing.owner = NEXT)],
];
const buyerOf = (kind: "an order" | "a signed listing") => (kind === "an order" ? buyOrder : buyTrade);

describe("a purchase whose listing is over", () => {
  it.each(ENDED)("asks the wallet for nothing when it %s: %s", async (_, kind, end) => {
    for (const allowance of [PRICE, 0n]) {
      const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
      chain = { allowance, time: NOW, listing: {} };
      end(chain);
      listen();
      const phases: string[] = [];
      const failed = await buyerOf(kind)(wallet, (phase) => phases.push(phase)).catch((e: unknown) => e);
      expect(failed).toMatchObject({ name: "ListingEndedError", approvalSent: false });
      // Nothing told the buyer to look at their wallet.
      expect(phases).toEqual(["checking"]);
      expect(purchaseFailure(failed, null)).toEqual({ kind: "error", message: GONE, final: true });
      expect(asked(wallet)).toEqual([]);
    }
  });

  it.each(ENDED)("says that its approval went out, and sends no purchase, when only then it %s: %s", async (_, kind, end) => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    chain.allowance = 0n;
    listen();
    const phases: string[] = [];
    const failed = await buyerOf(kind)(wallet, (phase) => {
      phases.push(phase);
      if (phase === "approving") end(chain);
    }).catch((e: unknown) => e);
    expect(phases).toEqual(["checking", "approving"]);
    expect(failed).toMatchObject({ name: "ListingEndedError", approvalSent: true });
    expect(purchaseFailure(failed, null)).toEqual({ kind: "error", message: WENT, final: true });
    expect(asked(wallet)).toEqual(["approve"]);
  });

  it("is looked at again between the clearing of an earlier allowance and the new approval", async () => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    chain.allowance = 1n;
    listen();
    const phases: string[] = [];
    const failed = await buyOrder(wallet, (phase) => {
      phases.push(phase);
      if (phase === "clearing") chain.listing.price = PRICE + 1n;
    }).catch((e: unknown) => e);
    expect(phases).toEqual(["checking", "clearing"]);
    expect(failed).toMatchObject({ name: "AllowanceClearedError", cause: { name: "ListingEndedError" } });
    // Buying again can't succeed, so it isn't offered.
    expect(purchaseFailure(failed, null)).toEqual({
      kind: "error",
      message: `Your earlier MANA authorization was cleared, and the new one didn't go through. Nothing else was sent. ${GONE}`,
      final: true,
    });
    expect(asked(wallet)).toEqual(["approve"]);
  });
});

describe("a purchase whose listing still stands", () => {
  it.each(["an order", "a signed listing"] as const)("goes on, whatever this device's clock says: %s", async (kind) => {
    vi.spyOn(Date, "now").mockReturnValue((NOW - 10) * 1000);
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    chain.allowance = 0n;
    listen();
    const phases: string[] = [];
    await buyerOf(kind)(wallet, (phase) => {
      phases.push(phase);
      vi.spyOn(Date, "now").mockReturnValue((ENDS + 86_400) * 1000);
    });
    vi.restoreAllMocks();
    expect(phases).toEqual(["checking", "approving", "confirming", "pending"]);
    expect(asked(wallet)).toEqual(["approve", kind === "an order" ? "executeOrder" : "accept"]);
  });

  it("goes on when the server writes the signatures' indexes as text", async () => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    listen();
    await buyTrade(wallet, undefined, { index: "0" });
    expect(asked(wallet)).toEqual(["accept"]);
  });

  it.each<[string, "an order" | "a signed listing", (chain: State) => void]>([
    ["the time", "an order", (now) => void (now.time = undefined)],
    ["the cancellation", "a signed listing", ({ listing }) => void (listing.cancelled = STALL)],
    ["whether all its seller had signed was cancelled", "a signed listing", ({ listing }) => void (listing.indexes = { signerSignatureIndex: STALL })],
    ["whether all that was signed for its contract was cancelled", "a signed listing", ({ listing }) => void (listing.indexes = { contractSignatureIndex: STALL })],
    ["the time", "a signed listing", (now) => void (now.time = undefined)],
  ])("goes on when nobody answers %s, as the contract has the last word: %s", async (_, kind, silence) => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    silence(chain);
    listen();
    await buyerOf(kind)(wallet);
    expect(asked(wallet)).toEqual([kind === "an order" ? "executeOrder" : "accept"]);
  });
});

describe("the wallet's turn in a purchase", () => {
  afterEach(() => setShopClient(null));

  it.each(
    (["an order", "a signed listing"] as const).flatMap((kind) =>
      (
        [
          ["its token is reported", "ReportedTokenError"],
          ["the wallet is on another network", "WrongNetworkError"],
          ["the wallet is on another account", "WalletAccountChangedError"],
        ] as const
      ).map(([why, name]) => [kind, why, name] as const),
    ),
  )("isn't announced for %s when, by the last look, %s", async (kind, why, name) => {
    for (const allowance of [PRICE, 0n]) {
      const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
      const request = wallet.request.bind(wallet);
      chain = { allowance, time: NOW, listing: {} };
      listen();
      const phases: string[] = [];
      let last = false;
      // The approval, when there is one, went out with nothing wrong: only what is read right before the sale says so.
      const reports: string[][] = [];
      const reported = async () => {
        last = allowance === 0n ? wallet.sent.length === 1 : true;
        await new Promise((resolve) => setTimeout(resolve, 5));
        reports.push([...phases]);
        return { body: { ok: true, data: { reported: last && name === "ReportedTokenError" } } };
      };
      setShopClient(fakeShop([{ method: "GET", path: /^\/v1\/reported-tokens\//, reply: reported }]).client);
      wallet.request = async (args) => {
        if (last && why.endsWith("account") && args.method === "eth_accounts") return [NEXT];
        if (last && why.endsWith("network") && args.method === "eth_chainId") return "0x89";
        return request(args);
      };
      const failed = await buyerOf(kind)(wallet, (phase) => phases.push(phase)).catch((e: unknown) => e);
      const before = allowance ? ["checking"] : ["checking", "approving"];
      expect(reports.at(-1)).toEqual(before);
      expect(phases).toEqual(before);
      expect(purchaseFailure(failed, null).kind).toBe("error");
      if (allowance) expect(failed).toMatchObject({ name });
      else expect((failed as Error).message).toMatch(/^Your MANA authorization went out/);
      expect(asked(wallet)).toEqual(allowance ? [] : ["approve"]);
    }
  });

  it.each(["an order", "a signed listing"] as const)("is announced as it is asked: %s", async (kind) => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    const request = wallet.request.bind(wallet);
    listen();
    const phases: string[] = [];
    wallet.request = async (args) => {
      if (args.method === "eth_sendTransaction") phases.push("asked");
      return request(args);
    };
    await buyerOf(kind)(wallet, (phase) => phases.push(phase));
    expect(phases).toEqual(["checking", "confirming", "asked", "pending"]);
  });
});

describe("an Estate", () => {
  const estate = { token: ESTATE, fingerprint: PARCELS };

  it.each(["an order", "a signed listing"] as const)("isn't bought once its parcels are others than the ones reviewed: %s", async (kind) => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    chain.allowance = 0n;
    listen();
    const failed = await buyerOf(kind)(wallet, (phase) => {
      if (phase === "approving") chain.listing.parcels = false;
    }, estate).catch((e: unknown) => e);
    expect(purchaseFailure(failed, null)).toEqual({ kind: "error", message: WENT, final: true });
    expect(asked(wallet)).toEqual(["approve"]);
  });

  it("isn't bought from a listing signed with no fingerprint, which its contract refuses", async () => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    chain.allowance = 0n;
    listen();
    const failed = await buyTrade(wallet, undefined, { token: ESTATE }).catch((e: unknown) => e);
    expect(purchaseFailure(failed, null)).toEqual({ kind: "error", message: GONE, final: true });
    expect(asked(wallet)).toEqual([]);
  });

  it.each([
    ["it holds the ones reviewed", undefined],
    ["nobody answers what it holds, as the contract has the last word", STALL],
  ])("is bought when %s", async (_, parcels) => {
    for (const kind of ["an order", "a signed listing"] as const) {
      const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
      chain.listing = { parcels };
      listen();
      await buyerOf(kind)(wallet, undefined, estate);
      expect(asked(wallet)).toEqual([kind === "an order" ? "safeExecuteOrder" : "accept"]);
    }
  });
});

describe("a purchase the buyer declines in the wallet", () => {
  const no = Object.assign(new Error("User rejected the request."), { code: 4001 });
  it.each(["an order", "a signed listing"] as const)("says that its approval went out, when it did: %s", async (kind) => {
    for (const allowance of [PRICE, 0n]) {
      const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
      chain = { allowance, time: NOW, listing: {} };
      listen();
      const failed = await buyerOf(kind)(wallet, (phase) => {
        if (phase === "confirming") wallet.failNext("eth_sendTransaction", no);
      }).catch((e: unknown) => e);
      expect(purchaseFailure(failed, null)).toEqual({
        kind: "error",
        message: allowance
          ? "The request was cancelled. Nothing was bought."
          : "Your MANA authorization went out, but you then cancelled the purchase in your wallet, so nothing was bought. You can buy again, or turn that authorization off in Settings.",
      });
      expect(asked(wallet)).toEqual(allowance ? [] : ["approve"]);
    }
  });
});

/** The seller's permission as the chain says it, and how each purchase ends then. */
const OFF = "The seller isn't selling this item right now, so nothing was bought.";
const OFF_WENT = "Your MANA authorization went out, but the seller isn't selling this item right now, so nothing was bought. You can try again later, or turn that authorization off in Settings.";
const UNREAD = "We couldn't check this listing, so nothing was bought. Try again in a moment.";
const UNREAD_WENT = "Your MANA authorization went out, but we then couldn't check this listing, so nothing was bought. Try again in a moment, or turn that authorization off in Settings.";
const kinds = ["an order", "a signed listing"] as const;
const book = (kind: (typeof kinds)[number]) => (kind === "an order" ? LEGACY : MARKET);

describe("a seller who doesn't let the marketplace take the token", () => {
  const stops: [string, (listing: Listing, kind: (typeof kinds)[number]) => void, string, string][] = [
    ["neither over all of theirs nor over that one", (l) => void (l.all = false), OFF, OFF_WENT],
    ["but another marketplace", (l) => Object.assign(l, { all: false, one: NEXT }), OFF, OFF_WENT],
    ["over all of theirs, and nobody answers about that one", (l) => Object.assign(l, { all: false, one: STALL }), UNREAD, UNREAD_WENT],
    ["over that one, and nobody answers about all of theirs", (l) => Object.assign(l, { all: STALL }), UNREAD, UNREAD_WENT],
    ["that anybody answers for", (l) => Object.assign(l, { all: STALL, one: STALL }), UNREAD, UNREAD_WENT],
    ["as nobody answers who holds it", (l) => void (l.owner = STALL), UNREAD, UNREAD_WENT],
  ];
  const cases = kinds.flatMap((kind) => stops.map((stop) => [kind, ...stop] as const));

  it.each(cases)("asks the wallet for nothing: %s, %s", async (kind, _, stop, message) => {
    for (const allowance of [PRICE, 0n]) {
      const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
      chain = { allowance, time: NOW, listing: {} };
      stop(chain.listing, kind);
      listen();
      const phases: string[] = [];
      const failed = await buyerOf(kind)(wallet, (phase) => phases.push(phase)).catch((e: unknown) => e);
      expect(purchaseFailure(failed, null)).toEqual({ kind: "error", message, ...(message === UNREAD ? {} : { final: true }) });
      expect(phases).toEqual(["checking"]);
      expect(asked(wallet)).toEqual([]);
    }
  });

  it.each(cases)("sends no purchase once its approval went out: %s, %s", async (kind, _, stop, _message, went) => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    chain.allowance = 0n;
    listen();
    const failed = await buyerOf(kind)(wallet, (phase) => void (phase === "approving" && stop(chain.listing, kind))).catch((e: unknown) => e);
    expect(purchaseFailure(failed, null)).toEqual({ kind: "error", message: went, ...(went === UNREAD_WENT ? {} : { final: true }) });
    expect(asked(wallet)).toEqual(["approve"]);
  });

  it.each(kinds)("isn't asked for the new approval once an earlier one was cleared: %s", async (kind) => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    chain.allowance = 1n;
    listen();
    const failed = await buyerOf(kind)(wallet, (phase) => void (phase === "clearing" && (chain.listing.all = false))).catch((e: unknown) => e);
    const ended = purchaseFailure(failed, null);
    expect(ended).toEqual({ kind: "error", message: expect.stringMatching(/^Your earlier MANA authorization was cleared, and the new one didn't go through\. Nothing else was sent\./), final: true });
    expect(ended).toMatchObject({ message: expect.stringContaining(OFF) });
    expect(asked(wallet)).toEqual(["approve"]);
  });

  it.each(kinds)("sells it again as soon as they do, with the same listing: %s", async (kind) => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    chain.listing.all = false;
    listen();
    await expect(buyerOf(kind)(wallet)).rejects.toMatchObject({ name: "SellerPermissionOffError" });
    chain.listing.all = true;
    await buyerOf(kind)(wallet);
    expect(asked(wallet)).toEqual([kind === "an order" ? "executeOrder" : "accept"]);
  });

  it.each(kinds)("sells it with that token's permission alone, or with one of the two read: %s", async (kind) => {
    for (const listing of [{ all: false, one: book(kind) }, { all: STALL, one: book(kind) }, { all: true, one: STALL }]) {
      const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
      chain.listing = listing;
      listen();
      await buyerOf(kind)(wallet);
      expect(asked(wallet)).toHaveLength(1);
    }
  });
});

describe("an order that took the place of the one reviewed", () => {
  const REVIEWED: Hex = `0x${"01".repeat(32)}`;
  const buyThat = (wallet: FakeWallet, id?: string, more: Partial<Parameters<typeof executeLegacyOrder>[0]> = {}) =>
    executeLegacyOrder({ review: freshReview(), provider: wallet, account: wallet.address, order: { id, ...TOKEN, price: PRICE.toString(), chainId: CHAIN.ETHEREUM, marketplaceAddress: LEGACY }, wait: quick, ...more });

  it("isn't bought, even at the same price", async () => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    chain.listing.id = `0x${"02".repeat(32)}`;
    listen();
    await expect(buyThat(wallet, REVIEWED)).rejects.toMatchObject({ name: "ListingEndedError" });
    expect(asked(wallet)).toEqual([]);
  });

  it("is told by its ID alone, when the page has the marketplace's", async () => {
    for (const id of [REVIEWED, REVIEWED.toUpperCase().replace("0X", "0x"), "order-1", undefined]) {
      const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
      listen();
      await buyThat(wallet, id);
      expect(asked(wallet)).toEqual(["executeOrder"]);
    }
  });

  it.each(["order-1", undefined])("isn't bought once its approval went out for the first one, which the page has as %s", async (id) => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    chain.allowance = 0n;
    listen();
    const failed = await buyThat(wallet, id, { onPhase: (phase) => void (phase === "approving" && (chain.listing.id = `0x${"02".repeat(32)}`)) }).catch((e: unknown) => e);
    expect(purchaseFailure(failed, null)).toMatchObject({ kind: "error", message: WENT });
    expect(asked(wallet)).toEqual(["approve"]);
  });

  it("isn't bought when it came after the review its page did", async () => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    listen();
    const found = {};
    const order = { chainId: CHAIN.ETHEREUM, marketplace: LEGACY, ...TOKEN, price: PRICE, id: "order-1", found };
    expect(await orderSellerPermission(order, quick)).toBe("on");
    chain.listing.id = `0x${"02".repeat(32)}`;
    await expect(buyThat(wallet, "order-1", { found })).rejects.toMatchObject({ name: "ListingEndedError" });
    expect(await orderSellerPermission(order, quick)).toBe("moved");
    expect(asked(wallet)).toEqual([]);
  });

  it("isn't bought by a review that found none, unless the page has its ID", async () => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    listen();
    for (const id of ["order-1", undefined]) await expect(buyThat(wallet, id, { found: {} })).rejects.toMatchObject({ name: "SellerPermissionUnreadError" });
    expect(asked(wallet)).toEqual([]);
    await buyThat(wallet, REVIEWED, { found: {} });
    expect(asked(wallet)).toEqual(["executeOrder"]);
  });

  it("isn't bought when nobody answers which one there is", async () => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    chain.listing.order = STALL;
    listen();
    expect(purchaseFailure(await buyThat(wallet, REVIEWED).catch((e: unknown) => e), null)).toEqual({ kind: "error", message: UNREAD });
    expect(asked(wallet)).toEqual([]);
  });
});

describe("a node that lags behind what this page already read", () => {
  const check = () => orderSellerPermission({ chainId: CHAIN.ETHEREUM, marketplace: LEGACY, ...TOKEN, price: PRICE }, quick);

  it.each(kinds)("doesn't bring a permission back that was turned off since: %s", async (kind) => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    chain.allowance = 0n;
    chain.head = 201;
    chain.listing.all = false;
    listen();
    expect(await check()).toBe("off");
    chain.head = 200;
    chain.listing.all = true;
    await expect(buyerOf(kind)(wallet)).rejects.toMatchObject({ name: "SellerPermissionUnreadError" });
    expect(asked(wallet)).toEqual([]);
    chain.head = 202;
    await buyerOf(kind)(wallet);
    expect(asked(wallet)).toEqual(["approve", kind === "an order" ? "executeOrder" : "accept"]);
  });

  it.each(["", "0x", true, null, "201"])("isn't told apart by a head that is no number of a block (%j)", async (head) => {
    chain.head = head;
    listen();
    expect(await check()).toBe("unread");
  });
});

describe("the approval of an order on Polygon", () => {
  const POLYGON_LEGACY = LEGACY_MARKETPLACE[CHAIN.POLYGON]!.address;
  const BOUGHT = { contractAddress: BOOK.collection, tokenId: "42" };
  let sells: boolean;
  let duringNonce: () => void;
  let posted: number;

  beforeEach(() => {
    sells = true;
    duringNonce = () => {};
    posted = 0;
    vi.stubGlobal("fetch", async () => {
      posted++;
      return new Response(JSON.stringify({ ok: true, txHash: `0x${"ab".repeat(32)}` }));
    });
    restore = fakeChain({
      time: NOW,
      contracts: {
        [manaToken(CHAIN.POLYGON).address]: {
          abi: [...ERC20_ABI, ...COLLECTION_V2_ABI],
          answer: (fn) => {
            if (fn === "getNonce") duringNonce();
            return 0n;
          },
        },
        [BOUGHT.contractAddress]: { abi: ERC721_ABI, answer: (fn) => (fn === "ownerOf" ? SELLER.address : fn === "isApprovedForAll" ? sells : NONE) },
        [POLYGON_LEGACY]: { abi: LEGACY_MARKETPLACE_ABI, answer: () => [`0x${"01".repeat(32)}`, SELLER.address, BOUGHT.contractAddress, PRICE, BigInt(ENDS)] },
      },
    });
  });

  const buy = (wallet: FakeWallet, onPhase?: (phase: string) => void) =>
    executeLegacyOrder({ review: freshReview(), provider: wallet, account: wallet.address, order: { ...BOUGHT, price: PRICE.toString(), chainId: CHAIN.POLYGON, marketplaceAddress: POLYGON_LEGACY }, wait: quick, onPhase });

  it("asks for no signature when the seller stops selling while its nonce is read", async () => {
    const wallet = fakeWallet({ chainId: CHAIN.POLYGON });
    duringNonce = () => void (sells = false);
    await expect(buy(wallet)).rejects.toMatchObject({ name: "SellerPermissionOffError" });
    expect([wallet.signed.length, wallet.sent.length, posted]).toEqual([0, 0, 0]);
  });

  it("posts nothing when they stop while the wallet signs", async () => {
    const wallet = fakeWallet({ chainId: CHAIN.POLYGON });
    await expect(buy(wallet, (phase) => void (phase === "approving" && (sells = false)))).rejects.toMatchObject({ name: "SellerPermissionOffError" });
    expect([wallet.signed.length, wallet.sent.length, posted]).toEqual([1, 0, 0]);
  });
});
