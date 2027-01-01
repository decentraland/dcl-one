// @vitest-environment jsdom
// An email account accepting an offer on its Polygon wearable, on the token's offers page (`dapps-shop-email-trading`).
import "@/features/shop/test-setup";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { decodeFunctionData, toFunctionSelector, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import { resetApprovalQueueForTests } from "@web-core/approvalQueue";
import { invalidateShopQueries } from "@shop/discovery/queryCache";
import type { Bid } from "@shop/market/lib/api";
import { COLLECTION_V2_ABI, deployedOffChainMarketplaces, ERC20_ABI, ERC721_ABI, latestOffChainMarketplace, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { CHAIN } from "@shop/model/chain";
import { reviewAttempt } from "@shop/model/review";
import { BOOK } from "@shop/payment/fixtures";

import { managedShopProvider } from "@/data/lib/auth/shop-wallet";
import { setThirdwebSession } from "@/data/lib/auth/thirdweb";
import { bid, LEGACY_BID_ROW, MANA, nftRow } from "@/features/shop/market/fixtures";
import { createBidTrade, resetPendingPermissionsForTests, type Trade } from "@/features/shop/market/lib/trades";
import { resetCancelledOffersForTests } from "@/features/shop/market/store/cancelledOffers";
import { fakeChain, type FakeRoute, fakeWallet, type FakeWallet, listingRow, openListings, STALL } from "@/features/shop/market/testing";
import { webShopResale } from "@/features/shop/seller/lib/resaleAuthority";
import { mountShop, permissionNote } from "./market-test-harness";

vi.mock("@/data/lib/creators/chain/collectionFactories", () => ({ isDecentralandCollection: async () => true, trustedRpc: () => async () => "0x" }));

const FLAG = "dapps-shop-email-trading";
const MARKET = latestOffChainMarketplace(CHAIN.POLYGON).address;
const OLDER = deployedOffChainMarketplaces(CHAIN.POLYGON).find((m) => m.address !== MARKET)!;
const DAY = 86_400_000;
const ENDS = Date.now() + 20 * DAY;
const COLLECTION_META_TX = toFunctionSelector("executeMetaTransaction(address,bytes,bytes32,bytes32,uint8)");
const PAGE = `/shop/token/${BOOK.collection}/105312/bids`;
const STAYS = "The Marketplace's permission for this collection stays on. You can turn it off in the Shop settings.";
const originalFetch = globalThis.fetch;

let restoreChain: () => void;
let relayed: Hex[];
/** What the relay answers a call; `accept` and `setApprovalForAll` by name. */
let answer: (fn: string) => Response | Promise<Response>;
let approved: boolean | typeof STALL;
/** The transactions the network hasn't confirmed. */
let unconfirmed: Set<string>;
/** What the bidder holds and lets the marketplace take, in MANA wei; `down`: the reads fail. */
let funds: { balance: bigint; allowance: bigint; down?: boolean };
const EIGHT_MANA = 8n * 10n ** 18n;

const innerCall = (call: Hex) => {
  if (call.startsWith(COLLECTION_META_TX)) {
    const inner = decodeFunctionData({ abi: COLLECTION_V2_ABI, data: call }).args![1] as Hex;
    return decodeFunctionData({ abi: ERC721_ABI, data: inner });
  }
  return decodeFunctionData({ abi: MARKETPLACE_ABI, data: decodeFunctionData({ abi: MARKETPLACE_ABI, data: call }).args![1] as Hex });
};
const relayedCalls = () => relayed.map((call) => innerCall(call).functionName as string);
const SENT = `0x${"e".repeat(64)}`;
const sent = () => new Response(JSON.stringify({ ok: true, txHash: SENT }));
const refused = (code: string, status = 400) => new Response(JSON.stringify({ ok: false, error: code, code, message: "refused", not_sent: true }), { status });

beforeEach(() => {
  resetPendingPermissionsForTests();
  resetApprovalQueueForTests();
  resetCancelledOffersForTests();
  invalidateShopQueries();
  relayed = [];
  answer = sent;
  approved = true;
  unconfirmed = new Set();
  funds = { balance: EIGHT_MANA, allowance: EIGHT_MANA };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (!String(url).endsWith("/transactions")) throw new Error(`unexpected fetch ${String(url)}`);
    const call = (JSON.parse(String(init?.body)) as { transactionData: { params: [string, Hex] } }).transactionData.params[1];
    relayed.push(call);
    return answer(innerCall(call).functionName as string);
  }) as typeof fetch;
  restoreChain = fakeChain({
    pending: unconfirmed,
    contracts: {
      [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
      [BOOK.collection]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "isApprovedForAll" ? approved : 0n) },
      [manaToken(CHAIN.POLYGON).address]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: (fn, args) => {
        if (fn !== "balanceOf" && fn !== "allowance") return 0n;
        if (funds.down) throw new Error("down");
        expect(args.map((a) => String(a).toLowerCase())).toEqual([bidder.address, ...(fn === "allowance" ? [MARKET] : [])].map((a) => a.toLowerCase()));
        return fn === "balanceOf" ? funds.balance : funds.allowance;
      } },
    },
  });
  primeRemoteFlags({ [FLAG]: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  restoreChain();
  globalThis.fetch = originalFetch;
  primeRemoteFlags(null);
  setThirdwebSession(null);
});

const bidder = fakeWallet({ key: `0x${"22".repeat(32)}` });

/** The bidder's signed offer of 8 MANA, another signature each time. */
async function signedOffer(over: Partial<Trade> = {}, by: FakeWallet = bidder): Promise<Trade> {
  const trade = await createBidTrade({
    provider: by,
    review: reviewAttempt(),
    asset: { contractAddress: BOOK.collection, tokenId: "105312", chainId: CHAIN.POLYGON },
    priceWei: 8n * 10n ** 18n,
    expiresAtMs: ENDS,
  } as Parameters<typeof createBidTrade>[0]);
  return { ...trade, id: "bid-trade-b1", contract: MARKET, ...over } as Trade;
}

type Setup = { /** Whether the node says the token was reported as stolen, on each read. */ reported?: () => boolean; row?: Partial<Bid>; reads?: Trade[]; onSale?: boolean; orders?: FakeRoute; owner?: () => string; /** How many reads of the offer answer; the later ones fail. */ readable?: number; /** How many reads of the offer answer before one never does. */ silentFrom?: number; /** Runs right after the signer's last look at the operation, its signature made: before the page goes on with it. */ onSigned?: () => void; /** The in-app wallet refuses to sign, with a wallet's "unauthorized" code. */ refuses?: boolean };

async function open({ row, reads, onSale = false, orders, owner, readable = Infinity, silentFrom = Infinity, onSigned, refuses = false, reported = () => false }: Setup = {}) {
  const wallet = fakeWallet();
  setThirdwebSession({ token: "example-session-1", address: wallet.address });
  const sign = (typed: unknown, from: string) => refuses ? Promise.reject(Object.assign(new Error("refused"), { code: 4100 })) : wallet.request({ method: "eth_signTypedData_v4", params: [from, JSON.stringify(typed, (_k, v) => (typeof v === "bigint" ? v.toString() : v))] }) as Promise<string>;
  const resale: typeof webShopResale = async (...step) => {
    const holds = await webShopResale(...step);
    const before = wallet.signed.length;
    return () => {
      const held = holds();
      if (held && wallet.signed.length > before) onSigned?.();
      return held;
    };
  };
  const provider = managedShopProvider(wallet.address, sign, async () => undefined, undefined, undefined, resale);
  const trades = reads ?? [await signedOffer()];
  let n = 0;
  let silent = false;
  const jacket = () => nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: owner?.() ?? wallet.address, ...(onSale ? { onSale: { price: MANA(9), tradeId: "own-1" } } : {}) });
  const offered = bid({ id: "b1", bidder: bidder.address, seller: wallet.address, expiresAt: ENDS, tradeContractAddress: MARKET, ...row });
  const listed = { ...jacket().order, marketplaceAddress: MARKET, expiresAt: ENDS };
  const { setHost } = mountShop({
    path: PAGE,
    who: "web2",
    wallet,
    host: { provider: () => provider },
    routes: [
      { method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [jacket()], total: 1 } }) },
      orders ?? { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: onSale ? [listed] : [], total: onSale ? 1 : 0 } }) },
      { method: "GET", path: /^\/v1\/bids$/, reply: () => ({ body: { ok: true, data: { results: [offered], total: 1, page: 0, pages: 1, limit: 100 } } }) },
      { method: "GET", path: /^\/v1\/reported-tokens\/137\/0x[0-9a-f]{40}\/105312$/, reply: () => ({ body: { ok: true, data: { reported: reported() } } }) },
      { method: "GET", path: /^\/v1\/trades\/bid-trade-b1$/, reply: () => (n >= silentFrom ? ((silent = true), new Promise<never>(() => undefined)) : n >= readable ? { status: 500, body: { ok: false, message: "down" } } : { body: { ok: true, data: trades[Math.min(n++, trades.length - 1)] } }) },
    ],
  });
  /** The page takes the same account for a wallet's from here on. */
  const asWallet = () => act(() => setHost({ walletKind: "web3" }));
  return { wallet, asWallet, reads: () => n, silent: () => silent };
}

const review = async () => {
  fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
  return retype();
};
/** Types the offer's amount in the review on screen. */
const retype = async () => {
  const confirm = await screen.findByTestId("shop-accept-confirm");
  fireEvent.change(within(confirm).getByRole("textbox"), { target: { value: "8" } });
  await waitFor(() => expect(within(screen.getByTestId("shop-accept-confirm")).getByRole("button", { name: "Accept offer" })).toBeEnabled());
  return screen.getByTestId("shop-accept-confirm");
};
const press = (confirm: HTMLElement) => fireEvent.click(within(confirm).getByRole("button", { name: "Accept offer" }));
const signatures = (wallet: FakeWallet) => wallet.signed.length;
const nothing = (wallet: FakeWallet) => expect([relayed.length, signatures(wallet), wallet.sent.length]).toEqual([0, 0, 0]);

describe("when an email account accepts an offer on its wearable", () => {
  it("should accept exactly the offer it reviewed through the relay, with no wallet prompt or fee", async () => {
    const offer = await signedOffer();
    const { wallet } = await open({ reads: [offer] });
    const confirm = await review();
    expect(confirm).not.toHaveTextContent(/wallet|network fee/i);
    expect(within(confirm).queryByTestId("shop-accept-approval")).toBeNull();
    press(confirm);
    expect(await screen.findByTestId("shop-accept-done")).toHaveTextContent("before it reached your account");
    expect(relayedCalls()).toEqual(["accept"]);
    const [[taken]] = innerCall(relayed[0]!).args as unknown as [[{ signature: string; sent: { beneficiary: string; value: bigint }[] }]];
    expect(taken.signature).toBe(offer.signature);
    expect([taken.sent[0]!.beneficiary.toLowerCase(), taken.sent[0]!.value]).toEqual([wallet.address.toLowerCase(), 8n * 10n ** 18n]);
    expect(wallet.sent).toHaveLength(0);
  });

  it("should show what the permission covers while it is still being read", async () => {
    approved = STALL;
    await open();
    const note = within(await review()).getByTestId("shop-accept-approval");
    expect(note).toHaveTextContent("Accepting lets the Marketplace transfer your items in this collection.");
    // It isn't read aloud as it appears.
    expect(note).toHaveAttribute("role", "note");
  });

  it("should show what the permission covers and give it first when it is missing", async () => {
    approved = false;
    const { wallet } = await open();
    const confirm = await review();
    await waitFor(() => expect(within(confirm).getByTestId("shop-accept-approval")).toHaveTextContent("Accepting lets the Marketplace transfer your items in this collection. You can turn that off in the Shop settings. Any other listings you still have in this collection can be bought again at their prices."));
    const settings = within(confirm).getByRole("link", { name: /Shop settings/ });
    expect([settings.getAttribute("href"), settings.getAttribute("target")]).toEqual(["/shop/settings", "_blank"]);
    press(confirm);
    expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
    expect([relayedCalls(), wallet.sent.length]).toEqual([["setApprovalForAll", "accept"], 0]);
  });

  describe.each<[string, () => void, string]>([
    ["holds less MANA than it offered", () => void (funds.balance = EIGHT_MANA - 1n), "The buyer doesn't have enough MANA for this offer right now."],
    ["lets the Marketplace take less MANA than it offered", () => void (funds.allowance = EIGHT_MANA - 1n), "The buyer hasn't allowed the Marketplace to use enough MANA for this offer."],
    ["does both", () => void (funds = { balance: EIGHT_MANA - 1n, allowance: 0n }), "The buyer doesn't have enough MANA for this offer and hasn't allowed the Marketplace to use enough of it."],
  ])("and the buyer %s", (_, short, why) => {
    it("should say why as it opens, with nothing to accept", async () => {
      short();
      const { wallet } = await open();
      fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
      expect(await screen.findByText(`${why} You can accept it later if they fix it before the offer ends.`)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Accept offer" })).toBeNull();
      nothing(wallet);
    });

    it.each([
      ["before the permission it needs", false],
      ["with the permission held", true],
    ])("should send nothing %s", async (_when, held) => {
      approved = held;
      const { wallet } = await open();
      const confirm = await review();
      short();
      press(confirm);
      const gone = await screen.findByTestId("shop-accept-gone");
      expect(gone).toHaveTextContent(`${why} Nothing was sent.`);
      expect(permissionNote()).toBeNull();
      expect(screen.getByText("Offer can't be accepted")).toBeInTheDocument();
      nothing(wallet);
    });

    it("should accept nothing once the permission went out, and say that the permission stays", async () => {
      approved = false;
      answer = () => {
        short();
        return sent();
      };
      const { wallet } = await open();
      press(await review());
      const gone = await screen.findByTestId("shop-accept-gone");
      expect(gone).toHaveTextContent(`${why} It wasn't accepted.`);
      expect(permissionNote()).toBe(STAYS);
      expect(gone).not.toHaveTextContent("Nothing was sent");
      expect([relayedCalls(), signatures(wallet)]).toEqual([["setApprovalForAll"], 1]);
    });
  });

  it("should offer to accept nothing on a token reported as stolen, and keep its offers readable", async () => {
    const { wallet } = await open({ reported: () => true });
    expect(await screen.findByTestId("token-reported")).toHaveTextContent("This item was reported as stolen. It can't be bought, sold or rented here.");
    expect(await screen.findByTestId("shop-token-bid")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    nothing(wallet);
  });

  it("should ask for no permission when the token was reported after the review opened", async () => {
    approved = false;
    let known = false;
    const { wallet } = await open({ reported: () => known });
    const confirm = await review();
    known = true;
    press(confirm);
    expect(await screen.findByTestId("shop-accept-gone")).toHaveTextContent("This item was reported as stolen. It can't be bought, sold or rented here.");
    expect(screen.getByText("Offer can't be accepted")).toBeInTheDocument();
    nothing(wallet);
  });

  it("should stop the review once its page reads the token as reported", async () => {
    let known = false;
    const { wallet } = await open({ reported: () => known });
    await review();
    known = true;
    act(() => invalidateShopQueries());
    expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent("This item was reported as stolen. It can't be bought, sold or rented here.");
    expect(screen.queryByRole("button", { name: "Accept offer" })).toBeNull();
    nothing(wallet);
  });

  it("should ask for no permission when what the buyer can pay can't be read", async () => {
    approved = false;
    funds.down = true;
    const { wallet } = await open();
    press(await review());
    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't check this offer, so nothing was sent. Try again in a moment.");
    nothing(wallet);
  });

  it("should ask for no permission it didn't show", async () => {
    const { wallet } = await open();
    const confirm = await review();
    await waitFor(() => expect(within(confirm).queryByTestId("shop-accept-approval")).toBeNull());
    approved = false;
    press(confirm);
    expect(await screen.findByTestId("shop-accept-approval-needed")).toBeInTheDocument();
    nothing(wallet);
  });

  it.each<[string, () => Promise<Setup>, string]>([
    ["another price than its row", async () => ({ row: { price: MANA(9) } }), "This offer changed since the page loaded. Reload the page to see it as it is now."],
    ["another end than its row", async () => ({ row: { expiresAt: ENDS + 1000 } }), "This offer changed since the page loaded. Reload the page to see it as it is now."],
    ["a signature that isn't its bidder's", async () => ({ reads: [await signedOffer({ signature: `0x${"11".repeat(65)}` })] }), "This offer can't be accepted from this account."],
  ])("should let nothing be accepted for an offer with %s", async (_, setup, why) => {
    const { wallet } = await open(await setup());
    fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
    expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent(why);
    nothing(wallet);
  });

  it.each([
    ["an older marketplace", { tradeContractAddress: OLDER.address }],
    ["the older Bid contract", { tradeId: undefined, tradeContractAddress: undefined, bidAddress: LEGACY_BID_ROW.bidAddress, blockchainId: LEGACY_BID_ROW.blockchainId }],
  ])("should say on the row that an offer made on %s can't be accepted", async (_, row) => {
    const { wallet } = await open({ row: row as Partial<Bid> });
    expect(await screen.findByText("This offer was made with an older version of the Marketplace, so it can't be accepted from this account.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Accept" })).toHaveAttribute("aria-disabled", "true");
    nothing(wallet);
  });

  it("should sign nothing when another offer takes its id after the press", async () => {
    const { wallet } = await open({ reads: [await signedOffer(), await signedOffer()] });
    press(await review());
    expect(await screen.findByTestId("shop-accept-gone")).toHaveTextContent("It isn't the offer you reviewed anymore");
    nothing(wallet);
  });

  it("should accept nothing when the offer is replaced while the permission confirms, and say that the permission stays", async () => {
    approved = false;
    const offer = await signedOffer();
    const { wallet } = await open({ reads: [offer, offer, await signedOffer()] });
    press(await review());
    expect(await screen.findByTestId("shop-accept-gone")).toHaveTextContent("It isn't the offer you reviewed anymore, so it wasn't accepted.");
    expect(permissionNote()).toBe(STAYS);
    expect([relayedCalls(), signatures(wallet)]).toEqual([["setApprovalForAll"], 1]);
  });

  it("should sign nothing once the item left the account", async () => {
    let owner: string | null = null;
    const { wallet } = await open({ owner: () => owner ?? fakeWallet().address });
    const confirm = await review();
    owner = bidder.address;
    press(confirm);
    expect((await screen.findByRole("alert")).textContent).toBe("Neon Jacket isn't in this account anymore.");
    nothing(wallet);
    // The page reads the item again: its offers aren't this account's to accept now.
    await waitFor(() => expect(screen.queryByRole("button", { name: "Accept", hidden: true })).toBeNull());
  });

  it("should end with nothing sent when the last read of the offer never answers", async () => {
    const { wallet, silent } = await open({ silentFrom: 1 });
    const confirm = await review();
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    try {
      press(confirm);
      await waitFor(() => expect(screen.getByTestId("shop-accept-status")).toHaveTextContent("Checking the offer…"));
      // Its time runs from that read, which waits for the one of the permission: moved on before, the clock would skip nothing.
      await waitFor(() => expect(silent()).toBe(true));
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't check this offer, so nothing was sent. Try again in a moment.");
      nothing(wallet);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should read the offer again under a new sign-in, and go on only on a later press", async () => {
    const { wallet, reads } = await open();
    const confirm = await review();
    setThirdwebSession({ token: "example-session-2", address: wallet.address });
    press(confirm);
    await waitFor(() => expect(reads()).toBe(2));
    nothing(wallet);
    await waitFor(() => expect(within(screen.getByTestId("shop-accept-confirm")).getByRole("button", { name: "Accept offer" })).toBeEnabled());
    press(screen.getByTestId("shop-accept-confirm"));
    expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
  });

  it("should say the offer changed when reading it again finds another signature", async () => {
    const { wallet, reads } = await open({ reads: [await signedOffer(), await signedOffer()] });
    const confirm = await review();
    setThirdwebSession({ token: "example-session-2", address: wallet.address });
    press(confirm);
    expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent("This offer changed since the page loaded.");
    expect(reads()).toBe(2);
    nothing(wallet);
  });

  describe("and the acceptance fails", () => {
    const LOW = "This offer is too low to accept with no network fee.";
    const FAILS = "The offer can't go through now: it may have been cancelled, or its MANA spent.";
    it.each([
      ["is too low", "sale_price_too_low", false, `The offer wasn't accepted. ${LOW} Nothing was sent and you still have your item.`],
      ["is too low, after the permission", "sale_price_too_low", true, `The offer wasn't accepted. ${LOW} You still have your item.`],
      ["would fail", "invalid_transaction", false, `The offer wasn't accepted. ${FAILS} Nothing was sent.`],
      ["would fail, after the permission", "invalid_transaction", true, `The offer wasn't accepted. ${FAILS} You still have your item.`],
    ])("should say what was sent and what stays when the offer %s", async (_, code, asks, text) => {
      approved = !asks;
      answer = (fn) => (fn === "accept" ? refused(code) : sent());
      const { wallet } = await open();
      press(await review());
      expect((await screen.findByRole("alert")).textContent).toBe(text);
      expect(permissionNote()).toBe(asks ? STAYS : null);
      // Too low stays too low: no other try, and nothing left to cancel.
      const low = code === "sale_price_too_low";
      expect(screen.queryAllByRole("button", { name: "Try again" })).toHaveLength(low ? 0 : 1);
      expect(within(screen.getByTestId("buy-error").parentElement!).getByRole("button", { name: low ? "Close" : "Cancel" })).toBeInTheDocument();
      expect(wallet.sent).toHaveLength(0);
    });

    it.each([
      ["before the permission", 1, false, "We couldn't check this offer, so nothing was sent. Try again in a moment."],
      ["after the permission", 2, true, "We couldn't check this offer. Try again in a moment."],
    ])("should say what was sent when the offer can't be read %s", async (_, readable, asks, text) => {
      approved = !asks;
      await open({ reads: [await signedOffer()], readable });
      press(await review());
      expect((await screen.findByRole("alert")).textContent).toBe(`The offer wasn't accepted. ${text}`);
      expect(permissionNote()).toBe(asks ? STAYS : null);
    });

    it("should name the permission, not My items, when it can't tell whether that went out", async () => {
      approved = false;
      answer = () => {
        throw new TypeError("Failed to fetch");
      };
      await open();
      press(await review());
      expect(await screen.findByTestId("shop-accept-unknown")).toHaveTextContent("We couldn't tell whether the Marketplace's permission went out, so the offer wasn't accepted.");
      expect(screen.getByRole("dialog", { name: /^Permission not confirmed/ })).toBeInTheDocument();
    });

    it("should name the permission while the network hasn't confirmed it, with nothing accepted", async () => {
      approved = false;
      unconfirmed.add(SENT);
      await open();
      const confirm = await review();
      // The network's answer is waited for minutes: the clock moves past that wait at once.
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.now(), shouldAdvanceTime: true });
      press(confirm);
      await waitFor(() => expect(relayedCalls()).toEqual(["setApprovalForAll"]));
      await act(() => vi.advanceTimersByTimeAsync(200_000));
      expect(await screen.findByTestId("shop-accept-pending")).toHaveTextContent("Polygon hasn't confirmed the Marketplace's permission yet, so the offer wasn't accepted. Accept it once it does.");
      expect(permissionNote()).toBeNull();
      expect(relayedCalls()).toEqual(["setApprovalForAll"]);
    });

    it("should no longer say that the permission stays once it was turned off before another try", async () => {
      approved = false;
      answer = (fn) => {
        // Turned off elsewhere as the acceptance fails: the next review reads it as missing.
        approved = fn !== "accept";
        return approved ? sent() : refused("invalid_transaction");
      };
      await open();
      press(await review());
      await screen.findByRole("alert");
      expect(permissionNote()).toBe(STAYS);
      answer = () => refused("relay_disabled", 503);
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await screen.findByTestId("shop-accept-approval");
      // Back at the review, the sale can still go on: only what it asks for is said.
      expect(permissionNote()).toBeNull();
      const again = await retype();
      // One it gave is read again for a few seconds before it counts as missing.
      vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
      press(again);
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("no network fee isn't available right now.");
      expect(permissionNote()).toBeNull();
      expect(relayedCalls()).toEqual(["setApprovalForAll", "accept", "setApprovalForAll"]);
    });

    it.each([
      ["the permission", false, "Permission not confirmed", "We couldn't tell whether the Marketplace's permission went out, so the offer wasn't accepted. Wait a few minutes before you try again."],
      ["the acceptance", true, "Check My items", "We couldn't tell whether the offer for Neon Jacket was accepted. Wait a few minutes and check whether it's still in My items before you try again."],
    ])("should keep an email account's words whatever the page takes it for by then, when it can't tell how %s went", async (_, given, title, text) => {
      approved = given;
      answer = () => {
        throw new TypeError("Failed to fetch");
      };
      const { asWallet } = await open();
      press(await review());
      expect(await screen.findByTestId("shop-accept-unknown")).toHaveTextContent(text);
      asWallet();
      expect(screen.getByTestId("shop-accept-unknown")).toHaveTextContent(text);
      expect(screen.getByRole("dialog", { name: new RegExp(`^${title}`) })).toBeInTheDocument();
    });

    it("should say that the permission it just gave stays on when it can't tell how the acceptance went, in the same words by then", async () => {
      approved = false;
      answer = (fn) => {
        if (fn === "accept") throw new TypeError("Failed to fetch");
        return sent();
      };
      const { asWallet } = await open();
      press(await review());
      await screen.findByTestId("shop-accept-unknown");
      expect(permissionNote()).toBe(STAYS);
      expect(screen.getByRole("link", { name: /^Shop settings/ })).toHaveAttribute("href", "/shop/settings");
      asWallet();
      expect(permissionNote()).toBe(STAYS);
    });

    it.each([
      ["limits it", () => refused("rate_limited", 429), "Too many fee-free requests. Try again later."],
      ["is off", () => refused("relay_disabled", 503), "Accepting an offer with no network fee isn't available right now."],
    ])("should say why when the relay %s, and never ask for a fee", async (_, reply, why) => {
      answer = reply;
      const { wallet } = await open();
      press(await review());
      expect(await screen.findByRole("alert")).toHaveTextContent(why);
      expect([relayedCalls(), wallet.sent.length]).toEqual([["accept"], 0]);
    });

    it("should never say it wasn't sent when the relay's answer is lost, nor offer another acceptance", async () => {
      answer = () => {
        throw new TypeError("Failed to fetch");
      };
      const { wallet } = await open();
      press(await review());
      const unknown = await screen.findByTestId("shop-accept-unknown");
      expect(screen.getByRole("dialog", { name: /^Check My items/ })).toBeInTheDocument();
      expect(unknown).toHaveTextContent("We couldn't tell whether the offer for Neon Jacket was accepted. Wait a few minutes and check whether it's still in My items before you try again.");
      fireEvent.click(within(unknown).getByRole("button", { name: "Close" }));
      expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
      expect(wallet.sent).toHaveLength(0);
    });

    it.each<[string, (wallet: FakeWallet) => void, string]>([
      ["the switch goes off", () => act(() => primeRemoteFlags({ [FLAG]: false })), "Accepting offers from this account isn't available right now."],
      ["the account signs in again", (wallet) => setThirdwebSession({ token: "example-session-2", address: wallet.address }), "Your sign-in changed before the offer was accepted, so it wasn't."],
    ])("should stop after the permission when %s, and say that it stays", async (_, change, why) => {
      approved = false;
      const page = await open();
      answer = () => {
        change(page.wallet);
        return sent();
      };
      press(await review());
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(why);
      expect(permissionNote()).toBe(STAYS);
      expect([relayedCalls(), signatures(page.wallet)]).toEqual([["setApprovalForAll"], 1]);
    });

    it("should stop after the permission when its page reads the token as reported, and say so", async () => {
      approved = false;
      let known = false;
      const page = await open({ reported: () => known });
      answer = async () => {
        known = true;
        act(() => invalidateShopQueries());
        await screen.findByTestId("token-reported");
        return sent();
      };
      press(await review());
      expect(await screen.findByTestId("shop-accept-gone")).toHaveTextContent("This item was reported as stolen. It can't be bought, sold or rented here.");
      expect([relayedCalls(), signatures(page.wallet)]).toEqual([["setApprovalForAll"], 1]);
    });

    it("should say nothing of a wallet to unlock when its in-app wallet refuses to sign", async () => {
      await open({ refuses: true });
      press(await review());
      await waitFor(() => expect(screen.getByRole("dialog")).toHaveTextContent("Try again in a moment."));
      expect(screen.getByRole("dialog")).not.toHaveTextContent(/unlock|your wallet/i);
      expect(relayed).toHaveLength(0);
    });

    it.each<[string, () => void, string]>([
      ["the switch goes off", () => act(() => primeRemoteFlags({ [FLAG]: false })), "The offer wasn't accepted. Accepting offers from this account isn't available right now."],
      ["the offer's date passes", () => void vi.spyOn(Date, "now").mockReturnValue(ENDS + 1000), "It expired or was withdrawn before you confirmed. Nothing was sent."],
    ])("should hand the relay nothing when %s once the acceptance is signed", async (_, onSigned, why) => {
      const { wallet } = await open({ onSigned });
      press(await review());
      await waitFor(() => expect(signatures(wallet)).toBe(1));
      await waitFor(() => expect(screen.queryByText("Accepting the offer…")).toBeNull());
      expect(screen.getByRole("dialog")).toHaveTextContent(why);
      expect([relayed.length, wallet.sent.length]).toEqual([0, 0]);
    });
  });

  describe("and the item is for sale", () => {
    const LISTED = "Neon Jacket is on sale. Remove the listing to accept this offer.";
    const row = (seller: string) => listingRow({ contractAddress: BOOK.collection, tokenId: "105312", chainId: CHAIN.POLYGON }, seller, { marketplaceAddress: MARKET });

    it("should offer to remove its listing instead of accepting", async () => {
      const { wallet } = await open({ onSale: true });
      fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
      const blocked = await screen.findByTestId("shop-accept-blocked");
      expect(blocked).toHaveTextContent(LISTED);
      expect(screen.queryByTestId("shop-accept-confirm")).toBeNull();
      fireEvent.click(within(blocked).getByRole("button", { name: "Remove listing" }));
      expect(await screen.findByRole("dialog", { name: /^Remove listing/ })).toBeInTheDocument();
      nothing(wallet);
    });

    it.each([
      ["with the permission held", true],
      ["before the permission it needs", false],
    ])("should sign nothing for one made since the dialog opened, %s", async (_, held) => {
      approved = held;
      let rows: unknown[] = [];
      const { wallet } = await open({ orders: openListings(() => rows) });
      const confirm = await review();
      rows = [row(wallet.address)];
      press(confirm);
      const blocked = await screen.findByTestId("shop-accept-blocked");
      expect(blocked).toHaveTextContent(LISTED);
      expect(permissionNote()).toBeNull();
      nothing(wallet);
    });

    it("should accept nothing for one made while the permission was given, and say that the permission stays", async () => {
      approved = false;
      const { wallet } = await open({ orders: openListings(() => (relayed.length > 0 ? [row(fakeWallet().address)] : [])) });
      press(await review());
      expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent(LISTED);
      expect(permissionNote()).toBe(STAYS);
      expect([relayedCalls(), signatures(wallet)]).toEqual([["setApprovalForAll"], 1]);
    });

    it("should sign nothing when its listings can't be read, and accept once they can", async () => {
      let down = true;
      const { wallet } = await open({ orders: openListings(() => (down ? Promise.reject(new Error("down")) : [])) });
      press(await review());
      expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't check this offer, so nothing was sent. Try again in a moment.");
      nothing(wallet);
      down = false;
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      press(await retype());
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
    });
  });
});

describe("when an email account reads its own offer on the offers page", () => {
  it("should let it cancel it through the relay", async () => {
    const me = fakeWallet();
    const mine = await signedOffer({}, me);
    const { wallet } = await open({ owner: () => bidder.address, row: { bidder: me.address, seller: bidder.address }, reads: [mine] });
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: /^Cancel/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(await within(dialog).findByRole("button", { name: /^(Cancel offer|Cancel bid|Yes|Confirm)/ }));
    await waitFor(() => expect(relayedCalls()).toEqual(["cancelSignature"]));
    expect(wallet.sent).toHaveLength(0);
  });
});

describe("when the web Shop doesn't let an email account trade", () => {
  it("should not open the offers page to it", async () => {
    primeRemoteFlags({ [FLAG]: false });
    const { wallet } = await open();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Accept" })).toBeNull());
    expect(screen.queryByRole("heading", { name: "Offers" })).toBeNull();
    nothing(wallet);
  });
});

describe("when an email account reads the offers it received in My items", () => {
  const received = (row: Partial<Bid> = {}) => {
    const wallet = fakeWallet();
    setThirdwebSession({ token: "example-session-1", address: wallet.address });
    mountShop({
      path: "/shop/my-items?section=bids",
      who: "web2",
      wallet,
      manaHeld: true,
      routes: [
        { method: "GET", path: /^\/v3\/catalog\/importable$/, reply: () => ({ body: { data: [] } }) },
        { method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address })], total: 1 } }) },
        { method: "GET", path: /^\/v1\/bids$/, reply: ({ url }) => ({ body: { ok: true, data: { results: url.searchParams.get("bidder") ? [] : [bid({ id: "b1", bidder: bidder.address, seller: wallet.address, expiresAt: ENDS, tradeContractAddress: MARKET, ...row })], total: 1, page: 0, pages: 1, limit: 1000 } } }) },
      ],
    });
  };

  it("should send it to review a signed offer on its wearable", async () => {
    received();
    expect(await screen.findByRole("link", { name: "Review" })).toHaveAttribute("href", PAGE);
  });

  it.each<[string, () => void, Partial<Bid>]>([
    ["the switch is off", () => primeRemoteFlags({ [FLAG]: false }), {}],
    ["the offer is on an older marketplace", () => undefined, { tradeContractAddress: OLDER.address }],
  ])("should offer no review when %s", async (_, before, row) => {
    before();
    received(row);
    expect(await screen.findByRole("link", { name: "Neon Jacket" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Review" })).toBeNull();
  });
});
