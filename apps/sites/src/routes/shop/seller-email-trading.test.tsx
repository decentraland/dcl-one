// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { emptyOrder, signedMarket } from "./listing-test-setup";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { decodeFunctionData, toFunctionSelector, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import { resetApprovalQueueForTests } from "@web-core/approvalQueue";
import { CHAIN } from "@shop/model/chain";
import { reviewAttempt } from "@shop/model/review";
import { payTheFee } from "@/features/shop/market/components/payFee.testing";
import { BOOK } from "@shop/payment/fixtures";
import { COLLECTION_V2_ABI, ERC20_ABI, ERC721_ABI, LEGACY_MARKETPLACE_ABI, deployedOffChainMarketplaces, latestOffChainMarketplace, MARKETPLACE_ABI, manaToken, orderMarketplaces } from "@shop/market/lib/contracts";

import { managedShopProvider } from "@/data/lib/auth/shop-wallet";
import { setThirdwebSession } from "@/data/lib/auth/thirdweb";
import { MANA, nftRow } from "@/features/shop/market/fixtures";
import { createManaListing, resetPendingPermissionsForTests, tradeTypedData, type Trade } from "@/features/shop/market/lib/trades";
import type { ReceiptLog } from "@/features/shop/market/lib/tx";
import { createDollarListing, fakeChain, type FakeRoute, fakeWallet, type FakeWallet, orderCancelledLog, STALL } from "@/features/shop/market/testing";
import { webShopResale } from "@/features/shop/seller/lib/resaleAuthority";
import { mountShop, type Mounted, permissionNote } from "./market-test-harness";

const factory = vi.hoisted(() => ({ isDecentralandCollection: vi.fn(async (..._: unknown[]) => true) }));
vi.mock("@/data/lib/creators/chain/collectionFactories", () => ({ isDecentralandCollection: factory.isDecentralandCollection, trustedRpc: () => async () => "0x" }));

const FLAG = "dapps-shop-email-trading";
const MARKET = latestOffChainMarketplace(CHAIN.POLYGON).address;
const OLDER = deployedOffChainMarketplaces(CHAIN.POLYGON).find((m) => m.address !== MARKET)!;
const DAY = 86_400_000;
/** When the jacket's listing ends, as its row shows it and as it was signed. */
const LISTED_UNTIL = Date.now() + 60 * DAY;
const ERC721_APPROVAL = toFunctionSelector("setApprovalForAll(address,bool)");
const COLLECTION_META_TX = toFunctionSelector("executeMetaTransaction(address,bytes,bytes32,bytes32,uint8)");
const originalFetch = globalThis.fetch;
let restoreChain: (() => void) | null = null;
let relayOk = true;
/** What the relay answers when it isn't `relayOk`. */
const relayDown = () => new Response(JSON.stringify({ ok: false, message: "relay down", error: "relay_disabled", not_sent: true }), { status: 503 });
/** The relay's limit on how often an account asks; `notSent`: its word that it sent nothing. */
const throttled = (notSent: boolean) => () => new Response(JSON.stringify({ ok: false, code: "rate_limited", ...(notSent ? { not_sent: true } : {}) }), { status: 429 });
/** The relay's word that the call would fail on chain, as cancelling a listing already sold would. */
const wouldFail = () => new Response(JSON.stringify({ ok: false, code: "invalid_transaction", message: "reverted", not_sent: true }), { status: 400 });
let refusal: () => Response = relayDown;
let relayed: Hex[] = [];
/** Runs as the relay is handed a call, before it answers. */
let onRelay: (call: Hex) => void = () => undefined;
/** Whether the Marketplace may already move the collection's items. */
let approved: boolean | typeof STALL = true;
/** How the network answers for each relayed step. */
let network: "confirms" | "reverts" | "late" = "confirms";
/** Moves the page's clock forward; back to the real one after each test. */
const realNow = Date.now.bind(Date);
let ahead = 0;
const advance = (ms: number) => void (ahead += ms);
/** The network keeps each step unconfirmed, and the page's wait for it is over by its first answer. */
const neverConfirms = () => void (network = "late");

/** The older books, each with the order it holds for the jacket (none by default), and what the last relayed call logged. */
const BOOKS = orderMarketplaces(CHAIN.POLYGON);
const IN_SECONDS = BigInt(Math.floor(LISTED_UNTIL / 1000));
type Held = { id: Hex; seller: string; price?: bigint; expiry?: bigint };
let orders: Record<string, Held | typeof STALL | Error | undefined> = {};
let logs: ReceiptLog[] = [];
const held = (market: string) => {
  const order = orders[market];
  if (order instanceof Error) throw order;
  if (!order || order === STALL) return order ?? emptyOrder;
  return [order.id, order.seller, BOOK.collection, order.price ?? 10n ** 18n, order.expiry ?? IN_SECONDS];
};
/** As the network runs a relayed `cancelOrder`: the book takes down whichever order it holds, and logs that one. */
const runCancelOrder = (market: string, call: Hex) => {
  if (innerCall(call).name !== "cancelOrder") return;
  const order = orders[market];
  if (!order || order === STALL || order instanceof Error) throw new Error("the book holds no order");
  logs = [orderCancelledLog(market, order.id, order.seller, { contractAddress: BOOK.collection, tokenId: "105312" })];
  orders[market] = undefined;
};

const innerCall = (call: Hex): { name: string; args: readonly unknown[] } => {
  const abi = call.startsWith(COLLECTION_META_TX) ? COLLECTION_V2_ABI : MARKETPLACE_ABI;
  const inner = decodeFunctionData({ abi, data: call }).args![1] as Hex;
  if (inner.startsWith(ERC721_APPROVAL)) return { name: "setApprovalForAll", args: [] };
  const { functionName, args } = decodeFunctionData({ abi: [...MARKETPLACE_ABI, ...LEGACY_MARKETPLACE_ABI], data: inner });
  return { name: functionName, args: args ?? [] };
};
/** What each call handed to the relay asks for: the collection's approval, or a cancellation. */
const relayedCalls = () => relayed.map((call) => innerCall(call).name);
/** The contract each was for. */
let relayedTo: string[] = [];

/** The signature of the trade that the one relayed cancellation takes down. */
const cancelledSignature = () => {
  const inner = decodeFunctionData({ abi: MARKETPLACE_ABI, data: relayed[0]! }).args![1] as Hex;
  return (decodeFunctionData({ abi: MARKETPLACE_ABI, data: inner }).args![0] as unknown as { signature: Hex }[])[0]!.signature;
};
/** Whether the in-app wallet refuses to sign, with a wallet's "unauthorized" code. */
let refuses = false;
/** Whether the relay's answer never arrives. */
let lost = false;
/** Runs as the marketplace is asked for the account's nonce, right before it signs a cancellation. */
let onNonce: () => void = () => undefined;
/** The account's turn in the collection. */
let approvals = 0n;
/** The account's turn in an older book, which counts the calls relayed there. */
let turn = 7n;

beforeEach(() => {
  resetPendingPermissionsForTests();
  resetApprovalQueueForTests();
  relayOk = true;
  refusal = relayDown;
  relayed = [];
  relayedTo = [];
  orders = {};
  logs = [];
  onRelay = () => undefined;
  onNonce = () => undefined;
  turn = 7n;
  approvals = 0n;
  approved = true;
  network = "confirms";
  ahead = 0;
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + ahead);
  refuses = false;
  lost = false;
  factory.isDecentralandCollection.mockResolvedValue(true);
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/transactions")) {
      const [to, call] = (JSON.parse(String(init?.body)) as { transactionData: { params: [string, Hex] } }).transactionData.params;
      relayed.push(call);
      relayedTo.push(to.toLowerCase());
      onRelay(call);
      if (relayOk && network !== "reverts") runCancelOrder(to.toLowerCase(), call);
      return relayOk
        ? new Response(JSON.stringify({ ok: true, txHash: `0x${"e".repeat(64)}` }))
        : refusal();
    }
    throw new Error(`unexpected fetch ${String(url)}`);
  }) as typeof fetch;
  restoreChain = fakeChain({
    pending: { has: () => network === "late" && (advance(200_000), true) } as unknown as Set<string>,
    reverted: { has: () => network === "reverts" } as unknown as Set<string>,
    logs: () => logs,
    contracts: {
      ...Object.fromEntries(BOOKS.map((market) => [market, { abi: [...LEGACY_MARKETPLACE_ABI, ...COLLECTION_V2_ABI], answer: (fn: string) => (fn === "getNonce" ? (onNonce(), turn) : held(market)) }])),
      [MARKET]: { abi: signedMarket, answer: (fn) => fn === "cancelledSignatures" ? false : (fn === "getNonce" && onNonce(), 0n) },
      [OLDER.address]: { abi: MARKETPLACE_ABI, answer: () => 0n },
      [BOOK.collection]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "isApprovedForAll" ? approved : approvals) },
      [manaToken(CHAIN.POLYGON).address]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: () => 0n },
    },
  });
  primeRemoteFlags({ [FLAG]: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  restoreChain?.();
  globalThis.fetch = originalFetch;
  primeRemoteFlags(null);
  setThirdwebSession(null);
});

/**
 * An email account signed in with thirdweb on the web Shop: its in-app wallet (`managedShopProvider` with the web Shop's
 * resale authority), whose signatures `wallet`'s key makes, so a test reads what it signed.
 */
function emailAccount(wallet: FakeWallet = fakeWallet()) {
  setThirdwebSession({ token: "example-session-1", address: wallet.address });
  const sign = (typed: unknown, from: string) => refuses ? Promise.reject(Object.assign(new Error("refused"), { code: 4100 })) : wallet.request({ method: "eth_signTypedData_v4", params: [from, JSON.stringify(typed, (_k, v) => (typeof v === "bigint" ? v.toString() : v))] }) as Promise<string>;
  const provider = managedShopProvider(wallet.address, sign, async () => undefined, undefined, undefined, webShopResale);
  return { wallet, host: { provider: () => provider } };
}

/** The token's new owner is on the page before the wallet or the relay answers: the queries tell theirs in a timer, before this one. */
const drawsNewOwner = (client: Mounted["client"]) =>
  act(async () => {
    client.setQueriesData<{ owner: string }>({ queryKey: ["token", BOOK.collection, "105312"] }, (token) => token && { ...token, owner: BOOK.reseller });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
const nfts = (row: ReturnType<typeof nftRow>): FakeRoute => ({ method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [row], total: 1 } }) });
/** The token's route, answering what `row` gives for each read, by its number; null fails it. */
const nftReads = (row: (read: number) => ReturnType<typeof nftRow> | null) => {
  const route = {
    reads: 0,
    method: "GET",
    path: /^\/v1\/nfts$/,
    reply: () => {
      const answer = row(++route.reads);
      return answer ? { body: { data: [answer], total: 1 } } : { status: 500, body: { ok: false, message: "down" } };
    },
  } satisfies FakeRoute & { reads: number };
  return route;
};
const book = (row?: ReturnType<typeof nftRow>): FakeRoute => ({
  method: "GET",
  path: /^\/v1\/orders$/,
  reply: () => ({ body: { data: row?.order ? [{ ...row.order, marketplaceAddress: MARKET }] : [], total: row?.order ? 1 : 0 } }),
});
const jacket = (wallet: FakeWallet, onSale = true) => {
  const row = nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address, ...(onSale ? { onSale: { price: MANA(1), tradeId: "old-1" } } : {}) });
  if (row.order) row.order.expiresAt = LISTED_UNTIL;
  return row;
};
/** The jacket on sale for 1 MANA with an order on `market`'s book, as its page, its list and that book have it. */
const ORDER_ID = `0x${"c1".repeat(32)}` as const;
const OTHER_ID = `0x${"c2".repeat(32)}` as const;
const onBook = (wallet: FakeWallet, market = BOOKS[0]!, over: Partial<Held> = {}): FakeRoute[] => {
  const row = jacket(wallet);
  Object.assign(row.order!, { id: ORDER_ID, tradeId: null, expiresAt: Number(over.expiry ?? IN_SECONDS * 1000n) });
  orders[market] = { id: ORDER_ID, seller: wallet.address, ...over };
  return [nfts(row), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [{ ...row.order, marketplaceAddress: market }], total: 1 } }) }];
};
const DOMAINS: Record<string, { name: string; version: string }> = { [BOOKS[0]!]: { name: "Decentraland Marketplace", version: "2" }, [BOOKS[1]!]: { name: "Decentraland Marketplace", version: "1" } };
/** The jacket's listing at 1 MANA, signed by `wallet` for itself: another salt, so another signature, each time. */
const signedListing = async (wallet: FakeWallet, over: object = {}): Promise<Trade> => {
  const old = await createManaListing({ review: reviewAttempt(), provider: wallet, nft: { contractAddress: BOOK.collection, tokenId: "105312", chainId: CHAIN.POLYGON }, priceWei: 10n ** 18n, expiresAtMs: LISTED_UNTIL });
  wallet.signed.length = 0;
  return { ...old, id: "old-1", contract: MARKET, ...over };
};
/** Answers the listing's reads in turn, the last one from then on. */
const tradeReads = (...reads: Trade[]): FakeRoute & { count: () => number } => {
  let n = 0;
  return { method: "GET", path: /^\/v1\/trades\/old-1$/, count: () => n, reply: () => ({ body: { ok: true, data: reads[Math.min(n++, reads.length - 1)] } }) };
};
const oldTrade = async (wallet: FakeWallet, over: object = {}): Promise<FakeRoute> => tradeReads(await signedListing(wallet, over));
const publish = (posted: unknown[] = []): FakeRoute => ({ method: "POST", path: /^\/v1\/trades$/, reply: ({ body }) => (posted.push(body), { status: 201, body: { ok: true, data: { ...(body as object), id: "list-1", contract: MARKET } } }) });
const signatures = (wallet: FakeWallet) => wallet.signed.map((data) => (data as { primaryType: string }).primaryType);

/** What is left of a sale that stopped after the account gave the permission. */
const STAYS = "The Marketplace's permission for this collection stays on. You can turn it off in the Shop settings.";

describe("when the address of a wallet signs in by email while its wallet pays", () => {
  it.each([
    ["authorizes a sale", "sell"],
    ["takes a listing down", "remove"],
  ])("should say nothing of a wallet, nor of how it ended, once the wallet that %s gives no answer", async (_what, action) => {
    approved = false;
    relayOk = false;
    const { wallet, host } = emailAccount();
    // Signed before the wallet's answers are held.
    const listed = action === "remove" ? [await oldTrade(wallet)] : [];
    let lose: ((e: Error) => void) | undefined;
    const answer = wallet.request.bind(wallet);
    const paying = { ...wallet, request: (args: Parameters<FakeWallet["request"]>[0]) => (args.method === "eth_sendTransaction" ? new Promise((_, reject) => (lose = reject)) : answer(args)) } as FakeWallet;
    const row = jacket(wallet, action === "remove");
    const { setHost } = mountShop({ path: `/shop/token/${BOOK.collection}/105312/${action === "sell" ? "sell" : "cancel"}`, who: "web3", wallet: paying, routes: [nfts(row), book(row), ...listed, publish()] });
    const dialog = () => screen.getByTestId(`shop-${action}`);
    if (action === "sell") {
      fireEvent.change(await screen.findByRole("textbox", { name: "Price" }), { target: { value: "3" } });
      fireEvent.click(within(dialog()).getByRole("button", { name: "Continue" }));
      fireEvent.click(within(await screen.findByTestId("shop-sell-confirm")).getByRole("button", { name: /^(Sell for .* MANA|Put up for sale)$/ }));
      fireEvent.click(await within(dialog()).findByRole("button", { name: "Authorize" }));
    } else {
      const confirm = await screen.findByTestId("shop-remove-confirm");
      fireEvent.click(within(confirm).getByRole("button", { name: "Remove listing" }));
    }
    await payTheFee();
    await waitFor(() => expect(lose).toBeDefined());
    act(() => setHost({ ...host, walletKind: "managed" }));
    expect(dialog()).toHaveTextContent("Finishing the last request…");
    expect(dialog()).not.toHaveTextContent(/wallet/i);
    await act(async () => lose!(new Error("The message port closed before a response was received.")));
    await waitFor(() => expect(dialog()).not.toHaveTextContent("Finishing the last request…"));
    expect(dialog()).not.toHaveTextContent(/wallet/i);
    // An earlier request that may still take the listing down stays said, as it is of any other of this address's.
    expect(screen.queryByTestId(`shop-${action}-unknown`)).toBeNull();
  });
});

describe("when an email account sells its wearable on the web Shop", () => {
  const page = `/shop/token/${BOOK.collection}/105312/sell`;
  const dialog = () => within(screen.getByTestId("shop-sell"));
  const review = async (typed: string) => {
    fireEvent.change(await screen.findByRole("textbox", { name: "Price" }), { target: { value: typed } });
    fireEvent.click(dialog().getByRole("button", { name: "Continue" }));
    return screen.findByTestId("shop-sell-confirm");
  };
  const press = (confirm: HTMLElement) => fireEvent.click(within(confirm).getByRole("button", { name: /^(Sell for .* MANA|Put up for sale)$/ }));

  describe("and the Marketplace has no permission over its collection yet", () => {
    beforeEach(() => void (approved = false));

    it("should show what the permission covers while it is still being read", async () => {
      approved = STALL;
      const { wallet, host } = emailAccount();
      mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet, false)), book()] });
      expect(within(await review("3")).getByTestId("shop-sell-approval")).toHaveTextContent("Selling lets the Marketplace transfer your items in this collection.");
    });

    it("should show what the permission covers, then grant it and list the item, with no fee and no wallet prompt", async () => {
      const { wallet, host } = emailAccount();
      const posted: unknown[] = [];
      mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet, false)), book(), publish(posted)] });
      const confirm = await review("3");
      await waitFor(() => expect(within(confirm).getByTestId("shop-sell-approval")).toHaveTextContent("Selling lets the Marketplace transfer your items in this collection. You can turn that off in the Shop settings. Any other listings you still have in this collection can be bought again at their prices."));
      expect(confirm).not.toHaveTextContent(/your wallet/i);
      const contract = within(within(confirm).getByTestId("shop-sell-contract")).getByRole("link", { name: /^Decentraland Marketplace/ });
      expect(contract).toHaveAttribute("href", expect.stringContaining(latestOffChainMarketplace(CHAIN.POLYGON).address));
      press(confirm);
      expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
      expect(permissionNote()).toBeNull();
      expect(relayedCalls()).toEqual(["setApprovalForAll"]);
      expect(signatures(wallet)).toEqual(["MetaTransaction", "Trade"]);
      expect([wallet.sent.length, posted.length]).toEqual([0, 1]);
    });

    it.each<[string, { held: boolean; lost?: boolean }, string[], string | null]>([
      ["the permission it just gave stays on", { held: false }, ["setApprovalForAll"], STAYS],
      ["nothing of the permission it gave before", { held: true }, [], null],
      ["the permission stays on, when the relay's answer to it was lost but the network has it", { held: false, lost: true }, ["setApprovalForAll"], STAYS],
    ])("should say, when the item leaves the account before it is listed, %s", async (_, { held, lost }, calls, stays) => {
      approved = held;
      const { wallet, host } = emailAccount();
      const posted: unknown[] = [];
      let left = false;
      const row = nftReads(() => (left ? { ...jacket(wallet, false), nft: { ...jacket(wallet, false).nft, owner: BOOK.reseller } } : jacket(wallet, false)));
      onRelay = () => {
        left = true;
        if (!lost) return;
        approved = true;
        throw new TypeError("Failed to fetch");
      };
      mountShop({ path: page, who: "web2", wallet, host, routes: [row, book(), publish(posted)] });
      const confirm = await review("3");
      if (held) {
        await waitFor(() => expect(within(confirm).queryByTestId("shop-sell-approval")).toBeNull());
        left = true;
      }
      press(confirm);
      expect((await dialog().findByRole("alert")).textContent).toBe("Nothing was listed. Neon Jacket isn't in this account anymore.");
      expect(permissionNote()).toBe(stays);
      expect([relayedCalls(), posted.length]).toEqual([calls, 0]);
    });

    it.each<[string, (posted: { fails: boolean }) => void, string, string]>([
      ["the network hasn't confirmed that its listing is down", () => neverConfirms(), "shop-sell-pending", "so it wasn't listed again. Set its new price once it is."],
      ["the answer about taking its listing down was lost", () => { throw new TypeError("Failed to fetch"); }, "shop-sell-unknown", "Check My items before you try again."],
      ["it can't tell whether the new listing was published", (posted) => void (posted.fails = true), "shop-sell-unknown", "before you list it again."],
    ])("should say that the permission it just gave stays on when %s", async (_, ends, screenId, says) => {
      const { wallet, host } = emailAccount();
      const posted = { fails: false };
      const answer = publish();
      const route: FakeRoute = { ...answer, reply: (asked) => (posted.fails ? { status: 500, body: { ok: false, message: "down" } } : answer.reply!(asked)) };
      onRelay = () => {
        approved = true;
        if (relayed.length === 2) ends(posted);
      };
      mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet), route] });
      press(await review("3"));
      expect(await screen.findByTestId(screenId)).toHaveTextContent(says);
      expect(permissionNote()).toBe(STAYS);
      expect(relayedCalls()).toEqual(["setApprovalForAll", "cancelSignature"]);
    });

    it("should no longer say that it stays once it was turned off before another try", async () => {
      const { wallet, host } = emailAccount();
      // Turned off elsewhere as the listing is refused: the next review reads it as missing.
      const refused: FakeRoute = { method: "POST", path: /^\/v1\/trades$/, reply: () => ((approved = false), { status: 400, body: { ok: false, message: "no" } }) };
      onRelay = () => void ((approved = true), (approvals = 1n));
      mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet, false)), book(), refused] });
      press(await review("3"));
      await dialog().findByRole("alert");
      expect(permissionNote()).toBe(STAYS);
      relayOk = false;
      onRelay = () => undefined;
      fireEvent.click(dialog().getByRole("button", { name: "Try again" }));
      const confirm = await review("3");
      await waitFor(() => expect(within(confirm).getByTestId("shop-sell-approval")).toHaveTextContent("Selling lets the Marketplace"));
      // One it gave is read again for a few seconds before it counts as missing.
      vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => void vi.useRealTimers());
      press(confirm);
      await act(() => vi.advanceTimersByTimeAsync(5_000));
      const alert = await dialog().findByRole("alert");
      expect(alert).toHaveTextContent("The step with no network fee isn't available right now. Nothing was listed.");
      expect(permissionNote()).toBeNull();
      expect(relayedCalls()).toEqual(["setApprovalForAll", "setApprovalForAll"]);
    });

    it("should still say that the permission stays on when another try fails", async () => {
      const { wallet, host } = emailAccount();
      const row = jacket(wallet, false);
      let fails = true;
      const refused: FakeRoute = { method: "POST", path: /^\/v1\/trades$/, reply: () => ({ status: 400, body: { ok: false, message: "no" } }) };
      const token = nftReads(() => (fails && relayed.length > 0 ? null : row));
      onRelay = () => void (approved = true);
      mountShop({ path: page, who: "web2", wallet, host, routes: [token, book(), refused] });
      press(await review("3"));
      await dialog().findByRole("alert");
      expect(permissionNote()).toBe(STAYS);
      fails = false;
      fireEvent.click(dialog().getByRole("button", { name: "Try again" }));
      // The sale goes on in the form: it says nothing of it.
      await screen.findByRole("textbox", { name: "Price" });
      expect(permissionNote()).toBeNull();
      press(await review("3"));
      expect(await dialog().findByRole("alert")).toHaveTextContent("The Shop didn't accept the listing. Nothing was listed.");
      expect(permissionNote()).toBe(STAYS);
      expect(relayedCalls()).toEqual(["setApprovalForAll"]);
    });

    it("should say that the permission stays on when the item leaves the account before another try", async () => {
      const { wallet, host } = emailAccount();
      const refused: FakeRoute = { method: "POST", path: /^\/v1\/trades$/, reply: () => ({ status: 400, body: { ok: false, message: "no" } }) };
      const { client } = mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet, false)), book(), refused] });
      press(await review("3"));
      await dialog().findByRole("alert");
      fireEvent.click(dialog().getByRole("button", { name: "Try again" }));
      await screen.findByRole("textbox", { name: "Price" });
      act(() => void client.setQueriesData<{ owner: string }>({ queryKey: ["token", BOOK.collection, "105312"] }, (token) => token && { ...token, owner: BOOK.reseller }));
      expect((await screen.findByTestId("shop-sell-blocked")).textContent).toContain("You don't own Neon Jacket, so you can't sell it.");
      expect(permissionNote()).toBe(STAYS);
    });

    it("should say that the permission stays on when the switch goes off before a first listing", async () => {
      const { wallet, host } = emailAccount();
      const posted: unknown[] = [];
      onRelay = () => act(() => primeRemoteFlags({ [FLAG]: false }));
      mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet, false)), book(), publish(posted)] });
      press(await review("3"));
      expect((await dialog().findByRole("alert")).textContent).toBe("We couldn't list it. Selling from this account isn't available right now.");
      expect(permissionNote()).toBe(STAYS);
      expect([relayedCalls(), posted.length]).toEqual([["setApprovalForAll"], 0]);
    });

    it("should ask for nothing it didn't show, and grant it once another press follows what it now shows", async () => {
      // Read as held when the dialog opened, gone by the press.
      approved = true;
      const { wallet, host } = emailAccount();
      mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet, false)), book(), publish()] });
      const confirm = await review("3");
      await waitFor(() => expect(within(confirm).queryByTestId("shop-sell-approval")).toBeNull());
      // The contract is named whether or not the permission is still missing.
      expect(within(confirm).getByTestId("shop-sell-contract")).toHaveTextContent("Decentraland Marketplace");
      approved = false;
      press(confirm);
      expect(await screen.findByTestId("shop-sell-approval-needed")).toHaveTextContent("The Marketplace needs your permission first. Review it and sell again.");
      expect(screen.getByTestId("shop-sell-approval")).toHaveTextContent("Selling lets the Marketplace transfer your items");
      expect([relayed.length, wallet.signed.length]).toEqual([0, 0]);
      press(screen.getByTestId("shop-sell-confirm"));
      expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
      expect(relayedCalls()).toEqual(["setApprovalForAll"]);
    });
  });

  it("should take its own listing down through the relay and list the new price, each step as reviewed", async () => {
    const { wallet, host } = emailAccount();
    const posted: unknown[] = [];
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet), publish(posted)] });
    expect(await screen.findByRole("dialog", { name: /^Edit price/ })).toBeInTheDocument();
    expect(await dialog().findByText(/^Buyers pay a resale in/)).toHaveTextContent("Buyers pay a resale in MANA, and it goes to your account.");
    const confirm = await review("3");
    expect(within(confirm).getByTestId("shop-sell-warning")).toHaveTextContent("The current listing is taken down first, and then the new one is listed.");
    press(confirm);
    expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
    expect(relayedCalls()).toEqual(["cancelSignature"]);
    expect(signatures(wallet)).toEqual(["MetaTransaction", "Trade"]);
    expect(posted).toHaveLength(1);
  });

  it("should let it press only once its listing is read and matched, and read it again when the read failed", async () => {
    const { wallet, host } = emailAccount();
    const old = await signedListing(wallet);
    let fails = true;
    const route: FakeRoute = { method: "GET", path: /^\/v1\/trades\/old-1$/, reply: () => (fails ? { status: 500, body: { ok: false, message: "down" } } : { body: { ok: true, data: old } }) };
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), route, publish()] });
    const blocked = await screen.findByTestId("shop-sell-blocked");
    expect(blocked).toHaveTextContent("We couldn't verify your active listings.");
    fails = false;
    fireEvent.click(within(blocked).getByRole("button", { name: "Try again" }));
    press(await review("3"));
    expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
    expect(cancelledSignature()).toBe(old.signature);
  });

  it("should cancel a listing on an older Marketplace there, exactly as it was read", async () => {
    const { wallet, host } = emailAccount();
    const unsigned = await signedListing(wallet, { contract: OLDER.address });
    const typed = tradeTypedData(unsigned, OLDER);
    const signature = (await wallet.request({ method: "eth_signTypedData_v4", params: [wallet.address, JSON.stringify(typed, (_k, v) => (typeof v === "bigint" ? v.toString() : v))] })) as string;
    wallet.signed.length = 0;
    const row = jacket(wallet);
    const older: FakeRoute = { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [{ ...row.order, marketplaceAddress: OLDER.address }], total: 1 } }) };
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(row), older, tradeReads({ ...unsigned, signature }), publish()] });
    press(await review("3"));
    expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
    expect([relayedCalls(), cancelledSignature()]).toEqual([["cancelSignature"], signature]);
    expect((wallet.signed[0] as { domain: { verifyingContract: string } }).domain.verifyingContract.toLowerCase()).toBe(OLDER.address.toLowerCase());
  });

  it("should change nothing when its list shows another date than the one signed", async () => {
    const { wallet, host } = emailAccount();
    const row = jacket(wallet);
    row.order!.expiresAt += 1000;
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(row), book(row), await oldTrade(wallet), publish()] });
    expect(await screen.findByTestId("shop-sell-changed")).toBeInTheDocument();
    expect([relayed.length, wallet.signed.length]).toEqual([0, 0]);
  });

  it.each([
    ["another signed listing on the same terms, the permission held", true, {}],
    ["another signed listing on the same terms, the permission missing", false, {}],
    ["a listing it didn't sign, the permission missing", false, { signature: `0x${"11".repeat(65)}` }],
  ])("should ask for nothing when what it reviewed is replaced after the press by %s", async (_, held, over) => {
    approved = held;
    const { wallet, host } = emailAccount();
    const posted: unknown[] = [];
    const reads = tradeReads(await signedListing(wallet), await signedListing(wallet, over));
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), reads, publish(posted)] });
    press(await review("3"));
    expect(await screen.findByTestId("shop-sell-changed")).toBeInTheDocument();
    expect(reads.count()).toBe(2);
    expect([relayed.length, wallet.signed.length, posted.length]).toEqual([0, 0, 0]);
  });

  it("should take nothing down when its listing is replaced while the permission confirms", async () => {
    approved = false;
    const { wallet, host } = emailAccount();
    const posted: unknown[] = [];
    const first = await signedListing(wallet);
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), tradeReads(first, first, await signedListing(wallet)), publish(posted)] });
    press(await review("3"));
    expect(await screen.findByTestId("shop-sell-changed")).toHaveTextContent("The listing of Neon Jacket isn't the one you were editing. Open it again to see how it is now.");
    expect(permissionNote()).toBe(STAYS);
    expect([relayedCalls(), signatures(wallet), posted.length]).toEqual([["setApprovalForAll"], ["MetaTransaction"], 0]);
  });

  it("should read its listing again under a new sign-in, and go on only on a later press", async () => {
    const { wallet, host } = emailAccount();
    const reads = tradeReads(await signedListing(wallet));
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), reads, publish()] });
    const confirm = await review("3");
    setThirdwebSession({ token: "example-session-2", address: wallet.address });
    press(confirm);
    await waitFor(() => expect(reads.count()).toBe(2));
    await waitFor(() => expect(within(screen.getByTestId("shop-sell-confirm")).getByRole("button", { name: /^Sell for/ })).toBeEnabled());
    expect([relayed.length, wallet.signed.length]).toEqual([0, 0]);
    press(screen.getByTestId("shop-sell-confirm"));
    expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
  });

  it("should say its listing changed, before any press goes on, when reading it again finds another signature", async () => {
    const { wallet, host } = emailAccount();
    const reads = tradeReads(await signedListing(wallet), await signedListing(wallet));
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), reads, publish()] });
    const confirm = await review("3");
    await waitFor(() => expect(within(confirm).getByRole("button", { name: /^Sell for/ })).toBeEnabled());
    setThirdwebSession({ token: "example-session-2", address: wallet.address });
    press(confirm);
    expect(await screen.findByTestId("shop-sell-changed")).toBeInTheDocument();
    expect([reads.count(), relayed.length, wallet.signed.length]).toEqual([2, 0, 0]);
  });

  describe("and the new listing's date passes while it goes on", () => {
    let clock: ReturnType<typeof vi.spyOn>;
    /** Past the date the form offers (30 days), before the old listing's. */
    const pass = () => void clock.mockReturnValue(LISTED_UNTIL - 20 * DAY);
    beforeEach(() => void (clock = vi.spyOn(Date, "now")));
    afterEach(() => clock.mockRestore());

    const start = async () => {
      const { wallet, host } = emailAccount();
      const posted: unknown[] = [];
      mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet), publish(posted)] });
      return { wallet, posted, confirm: await review("3") };
    };
    /** Signs as before, and the date passes as the `n`th signature comes back. */
    const passAtSignature = (wallet: FakeWallet, n: number) => {
      const request = wallet.request.bind(wallet);
      let signed = 0;
      wallet.request = async (asked) => {
        const answer = await request(asked);
        if (asked.method === "eth_signTypedData_v4" && ++signed === n) pass();
        return answer;
      };
    };
    const backOnForm = async () => {
      expect(await dialog().findByText("Choose a date after today.")).toBeInTheDocument();
    };

    it("should sign no cancellation when it passes right before", async () => {
      const { wallet, posted, confirm } = await start();
      onNonce = pass;
      press(confirm);
      await backOnForm();
      expect([relayed.length, wallet.signed.length, posted.length]).toEqual([0, 0, 0]);
      expect(screen.getByTestId("shop-sell")).not.toHaveTextContent("The earlier listing was removed.");
    });

    it("should relay no cancellation when it passes as it is signed", async () => {
      const { wallet, posted, confirm } = await start();
      passAtSignature(wallet, 1);
      press(confirm);
      await backOnForm();
      expect([relayed.length, signatures(wallet), posted.length]).toEqual([0, ["MetaTransaction"], 0]);
    });

    it("should say the earlier listing is down when it passes after the relay had it, and only list on the next try", async () => {
      const { wallet, posted, confirm } = await start();
      onRelay = pass;
      press(confirm);
      await backOnForm();
      expect(dialog().getByText(/The earlier listing was removed\. Check My items for any other listings\./)).toBeInTheDocument();
      expect([relayedCalls(), signatures(wallet), posted.length]).toEqual([["cancelSignature"], ["MetaTransaction"], 0]);
      fireEvent.change(dialog().getByLabelText("Expiration date"), { target: { value: new Date(LISTED_UNTIL).toISOString().slice(0, 10) } });
      press(await review("3"));
      expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
      expect([relayedCalls(), signatures(wallet), posted.length]).toEqual([["cancelSignature"], ["MetaTransaction", "Trade"], 1]);
    });

    it("should publish nothing when it passes as the listing is signed", async () => {
      const { wallet, posted, confirm } = await start();
      passAtSignature(wallet, 2);
      press(confirm);
      await backOnForm();
      expect(dialog().getByText(/The earlier listing was removed\./)).toBeInTheDocument();
      expect([relayedCalls(), signatures(wallet), posted.length]).toEqual([["cancelSignature"], ["MetaTransaction", "Trade"], 0]);
    });

    it("should keep saying it can't tell whether the listing came down when the relay's answer was lost as it passed", async () => {
      const { posted, confirm } = await start();
      onRelay = () => {
        pass();
        throw new TypeError("Failed to fetch");
      };
      press(confirm);
      expect(await screen.findByTestId("shop-sell-unknown")).toHaveTextContent("We couldn't tell whether the current listing of Neon Jacket was taken down");
      expect(posted).toHaveLength(0);
    });
  });

  it("should offer no fee to pay when the relay sends nothing of the cancellation, and leave the listing on sale", async () => {
    const { wallet, host } = emailAccount();
    const posted: unknown[] = [];
    relayOk = false;
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet), publish(posted)] });
    press(await review("3"));
    expect(await dialog().findByRole("alert")).toHaveTextContent("Taking the current listing down with no network fee isn't available right now. Its current listing wasn't taken down.");
    expect(dialog().getByText("We couldn't change its price.")).toBeInTheDocument();
    expect(screen.queryByTestId("shop-sell-pays")).toBeNull();
    expect([wallet.sent.length, posted.length, signatures(wallet)]).toEqual([0, 0, ["MetaTransaction"]]);
  });

  it("should leave the listing on sale at its price when the relay sends nothing of the permission a new price needs", async () => {
    approved = false;
    const { wallet, host } = emailAccount();
    const posted: unknown[] = [];
    relayOk = false;
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet), publish(posted)] });
    const confirm = await review("3");
    expect(await within(confirm).findByTestId("shop-sell-approval")).toHaveTextContent("Any other listings you still have in this collection can be bought again at their prices.");
    press(confirm);
    expect(await dialog().findByRole("alert")).toHaveTextContent("The step with no network fee isn't available right now. Its current listing wasn't taken down.");
    expect(dialog().getByText("We couldn't change its price.")).toBeInTheDocument();
    expect([relayedCalls(), posted.length]).toEqual([["setApprovalForAll"], 0]);
  });

  it.each([
    { step: "the permission", granted: false, call: "setApprovalForAll" },
    { step: "the cancellation", granted: true, call: "cancelSignature" },
  ])("should say to wait, and that the listing is still on, when the relay limits $step", async ({ granted, call }) => {
    approved = granted;
    const { wallet, host } = emailAccount();
    const posted: unknown[] = [];
    relayOk = false;
    refusal = throttled(true);
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet), publish(posted)] });
    press(await review("3"));
    expect(await dialog().findByRole("alert")).toHaveTextContent("Too many fee-free requests. Try again later. Its current listing wasn't taken down.");
    expect([relayedCalls(), wallet.sent.length, posted.length]).toEqual([[call], 0, 0]);
  });

  it("should take nothing down and list nothing when its listing isn't signed by it, or pays someone else", async () => {
    const { wallet, host } = emailAccount();
    const someone = fakeWallet({ key: `0x${"22".repeat(32)}` });
    const forged = await oldTrade(someone, { signer: wallet.address });
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), forged, publish()] });
    expect(await screen.findByTestId("shop-sell-changed")).toHaveTextContent("The listing of Neon Jacket isn't the one you were editing.");
    expect([relayed.length, wallet.signed.length]).toEqual([0, 0]);
  });

  it("should stop before the next step once the page sees the switch off, and say so", async () => {
    approved = false;
    const { wallet, host } = emailAccount();
    const posted: unknown[] = [];
    // The switch goes off as the permission is handed to the relay: nothing after it is signed.
    onRelay = () => act(() => primeRemoteFlags({ [FLAG]: false }));
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet), publish(posted)] });
    press(await review("3"));
    expect(await dialog().findByRole("alert")).toHaveTextContent("Selling from this account isn't available right now. Its current listing wasn't taken down.");
    expect(permissionNote()).toBe(STAYS);
    expect(dialog().getByText("We couldn't change its price.")).toBeInTheDocument();
    expect(relayedCalls()).toEqual(["setApprovalForAll"]);
    expect([signatures(wallet), posted.length]).toEqual([["MetaTransaction"], 0]);
    // The dialog stays on what happened, and starts nothing new.
    expect(dialog().queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("should send nothing and claim nothing of its listing when the switch goes off as it is pressed", async () => {
    const { wallet, host } = emailAccount();
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet), publish()] });
    const confirm = await review("3");
    act(() => {
      primeRemoteFlags({ [FLAG]: false });
      press(confirm);
    });
    const alert = await dialog().findByRole("alert");
    expect(alert).toHaveTextContent("Selling from this account isn't available right now.");
    expect(alert).not.toHaveTextContent(/still for sale/);
    expect(dialog().getByText("We couldn't change its price.")).toBeInTheDocument();
    expect([relayed.length, wallet.signed.length]).toEqual([0, 0]);
  });

  it("should publish nothing once the switch goes off after the old listing came down, and say it came down", async () => {
    const { wallet, host } = emailAccount();
    const posted: unknown[] = [];
    onRelay = () => act(() => primeRemoteFlags({ [FLAG]: false }));
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet), publish(posted)] });
    press(await review("3"));
    expect(await dialog().findByRole("alert")).toHaveTextContent("Selling from this account isn't available right now. The earlier listing was removed.");
    expect([relayedCalls(), signatures(wallet), posted.length]).toEqual([["cancelSignature"], ["MetaTransaction"], 0]);
  });

  it("should say that the item left the account when it does as the permission goes through", async () => {
    approved = false;
    const { wallet, host } = emailAccount();
    const posted: unknown[] = [];
    const { client } = mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet, false)), book(), publish(posted)] });
    const confirm = await review("3");
    // The page draws its new owner before the relay answers.
    const relay = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const answer = await relay(url, init);
      await drawsNewOwner(client);
      return answer;
    }) as typeof fetch;
    press(confirm);
    expect((await dialog().findByRole("alert")).textContent).toBe("Nothing was listed. Neon Jacket isn't in this account anymore.");
    expect(permissionNote()).toBe(STAYS);
    expect(dialog().queryByRole("button", { name: "Try again" })).toBeNull();
    expect([relayedCalls(), signatures(wallet), posted.length]).toEqual([["setApprovalForAll"], ["MetaTransaction"], 0]);
  });

  it("should say that the item left the account when its wallet refuses to sign for that", async () => {
    const { wallet, host } = emailAccount();
    const { client } = mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet, false)), book(), publish()] });
    const confirm = await review("3");
    wallet.request = async () => {
      await drawsNewOwner(client);
      throw Object.assign(new Error("refused"), { code: 4100 });
    };
    press(confirm);
    expect((await dialog().findByRole("alert")).textContent).toBe("Nothing was listed. Neon Jacket isn't in this account anymore.");
    expect(relayed).toHaveLength(0);
  });

  it("should say once that nothing was listed when the switch goes off during a first sale", async () => {
    approved = false;
    const { wallet, host } = emailAccount();
    onRelay = () => act(() => primeRemoteFlags({ [FLAG]: false }));
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet, false)), book(), publish()] });
    press(await review("3"));
    const alert = await dialog().findByRole("alert");
    expect(alert).toHaveTextContent("Selling from this account isn't available right now.");
    expect(alert).not.toHaveTextContent("Nothing was listed.");
    expect(dialog().getByText("We couldn't list it.")).toBeInTheDocument();
  });

  describe("and the Marketplace's permission a new price needs doesn't go through", () => {
    beforeEach(() => void (approved = false));

    const changePrice = async () => {
      const { wallet, host } = emailAccount();
      mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet), publish()] });
      press(await review("3"));
    };

    it("should say the listing is still on at its price while the network hasn't confirmed it", async () => {
      neverConfirms();
      await changePrice();
      expect(await screen.findByTestId("shop-sell-pending")).toHaveTextContent(
        "hasn't confirmed the Marketplace's permission yet, so the price of Neon Jacket wasn't changed. Its current listing wasn't taken down. Set its new price once the permission is confirmed.",
      );
      await waitFor(() => expect(screen.getByTestId("shop-sell")).toHaveTextContent("hasn't confirmed it yet, and the price wasn't changed."));
      expect(screen.getByTestId("shop-sell")).not.toHaveTextContent("listed");
      expect(relayedCalls()).toEqual(["setApprovalForAll"]);
    });

    it.each<[string, () => void, string]>([
      ["the network rejects it", () => void (network = "reverts"), "The network rejected the Marketplace's permission. Its current listing wasn't taken down."],
      ["the in-app wallet refuses to sign", () => void (refuses = true), "Try again in a moment. Its current listing wasn't taken down."],
    ])("should say the listing is still on, and nothing of a wallet to unlock, when %s", async (_, fails, why) => {
      fails();
      await changePrice();
      const alert = await dialog().findByRole("alert");
      expect(alert).toHaveTextContent(why);
      expect(alert).not.toHaveTextContent(/wallet|nothing was listed/i);
      expect(dialog().getByText("We couldn't change its price.")).toBeInTheDocument();
      expect(relayedCalls()).not.toContain("cancelSignature");
    });

    it("should say a first sale wasn't listed while the network hasn't confirmed it", async () => {
      neverConfirms();
      const { wallet, host } = emailAccount();
      mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet, false)), book(), publish()] });
      press(await review("3"));
      expect(await screen.findByTestId("shop-sell-pending")).toHaveTextContent("so Neon Jacket wasn't listed. Put it up for sale once it does.");
    });
  });

  it.each<[string, () => void]>([
    ["the relay says taking its listing down would fail", () => void ((relayOk = false), (refusal = wouldFail))],
    ["the network rejects taking its listing down", () => void (network = "reverts")],
  ])("should say it may be sold already, and read it again, when %s", async (_, rejects) => {
    rejects();
    const { wallet, host } = emailAccount();
    const token = nftReads(() => jacket(wallet));
    mountShop({ path: page, who: "web2", wallet, host, routes: [token, book(jacket(wallet)), await oldTrade(wallet), publish()] });
    const confirm = await review("3");
    const before = token.reads;
    press(confirm);
    const alert = await dialog().findByRole("alert");
    expect(alert).toHaveTextContent("The network rejected it. Neon Jacket may have been sold or taken off sale already.");
    expect(alert).not.toHaveTextContent(/still for sale|nothing was listed/i);
    expect(dialog().getByText("We couldn't change its price.")).toBeInTheDocument();
    expect(dialog().getByRole("button", { name: "Try again" })).toBeInTheDocument();
    // Recheck the owner after the additional on-chain reads and refresh again after the rejection.
    await waitFor(() => expect(token.reads).toBe(before + 4));
  });

  it("should only say that its listing wasn't taken down when it couldn't read it on this attempt", async () => {
    const { wallet, host } = emailAccount();
    let down = false;
    mountShop({ path: page, who: "web2", wallet, host, routes: [nftReads(() => (down ? null : jacket(wallet))), book(jacket(wallet)), await oldTrade(wallet), publish()] });
    const confirm = await review("3");
    down = true;
    press(confirm);
    const alert = await dialog().findByRole("alert");
    expect(alert).toHaveTextContent("Try again in a moment. Its current listing wasn't taken down.");
    expect(alert).not.toHaveTextContent(/still for sale|nothing was listed/i);
    expect(relayed).toHaveLength(0);
  });

  it.each<[string, () => void, string]>([
    ["the relay sent nothing", () => void (relayOk = false), "The step with no network fee isn't available right now."],
    ["the relay's answer was lost", () => void (lost = true), "so the price of Neon Jacket wasn't changed. Its current listing wasn't taken down. Wait a few minutes"],
    ["the network hasn't confirmed it", () => neverConfirms(), "so the price of Neon Jacket wasn't changed. Its current listing wasn't taken down. Set its new price"],
  ])("should not say its listing is still on once that listing's date passed, when %s", async (_, fails, why) => {
    approved = false;
    fails();
    const { wallet, host } = emailAccount();
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet), publish()] });
    fireEvent.change(await screen.findByLabelText("Expiration date"), { target: { value: new Date(LISTED_UNTIL + 30 * DAY).toISOString().slice(0, 10) } });
    const confirm = await review("3");
    onRelay = () => {
      advance(LISTED_UNTIL + 1000 - Date.now());
      if (lost) throw new TypeError("Failed to fetch");
    };
    press(confirm);
    await waitFor(() => expect(screen.getByTestId("shop-sell")).toHaveTextContent(why));
    expect(screen.getByTestId("shop-sell")).not.toHaveTextContent("still for sale");
  });

  it.each([
    ["a first sale", false, "Nothing was listed."],
    ["a new price", true, "Its current listing wasn't taken down."],
  ])("should say that the token was reported as stolen, and offer no other try, on %s", async (_, onSale, left) => {
    approved = false;
    let pressed = false;
    const report: FakeRoute = { method: "GET", path: /^\/v1\/reported-tokens\//, reply: () => ({ body: { ok: true, data: { reported: pressed } } }) };
    const { wallet, host } = emailAccount();
    const row = jacket(wallet, onSale);
    mountShop({ path: page, who: "web2", wallet, host, routes: [report, nfts(row), book(row), ...(onSale ? [await oldTrade(wallet)] : []), publish()] });
    const confirm = await review("3");
    await waitFor(() => expect(within(confirm).getByTestId("shop-sell-approval")).toHaveTextContent("Selling lets the Marketplace"));
    pressed = true;
    press(confirm);
    expect(await dialog().findByRole("alert")).toHaveTextContent(`This item was reported as stolen, so this can't be completed. ${left}`);
    expect(dialog().queryByRole("button", { name: "Try again" })).toBeNull();
    expect([relayed.length, wallet.signed.length]).toEqual([0, 0]);
  });

  it("should keep a browser wallet's own words when it refuses to sign", async () => {
    const wallet = fakeWallet();
    const old = await oldTrade(wallet);
    const request = wallet.request.bind(wallet);
    wallet.request = (args) => args.method === "eth_signTypedData_v4" ? Promise.reject(Object.assign(new Error("locked"), { code: 4100 })) : request(args);
    mountShop({ path: page, who: "web3", wallet, routes: [nfts(jacket(wallet)), book(jacket(wallet)), old, publish()] });
    press(await review("3"));
    expect(await dialog().findByRole("alert")).toHaveTextContent("Your wallet did not allow this request. Unlock it, reconnect this site and try again. Its current listing wasn't taken down.");
  });

  describe("and it can't tell whether the Marketplace's permission went through", () => {
    beforeEach(() => {
      approved = false;
      onRelay = () => {
        throw new TypeError("Failed to fetch");
      };
    });

    it("should say the price wasn't changed, and that the listing is still on, when it was changing a price", async () => {
      const { wallet, host } = emailAccount();
      mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet), publish()] });
      press(await review("3"));
      expect(await screen.findByRole("dialog", { name: /^Price not changed yet/ })).toBeInTheDocument();
      expect(screen.getByTestId("shop-sell-unknown")).toHaveTextContent(
        "We couldn't tell whether the Marketplace's permission went through, so the price of Neon Jacket wasn't changed. Its current listing wasn't taken down. Wait a few minutes before you try again.",
      );
      expect(relayedCalls()).toEqual(["setApprovalForAll"]);
    });

    it("should keep saying so when the page then takes the account for a wallet's", async () => {
      const { wallet, host } = emailAccount();
      const { setHost } = mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet), publish()] });
      press(await review("3"));
      const said = (await screen.findByTestId("shop-sell-unknown")).textContent;
      act(() => setHost({ walletKind: "web3" }));
      expect(screen.getByTestId("shop-sell-unknown").textContent).toBe(said);
      expect(screen.getByRole("dialog", { name: /^Price not changed yet/ })).toBeInTheDocument();
    });

    it("should say it wasn't listed yet on a first sale", async () => {
      const { wallet, host } = emailAccount();
      mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet, false)), book(), publish()] });
      press(await review("3"));
      expect(await screen.findByRole("dialog", { name: /^Not listed yet/ })).toBeInTheDocument();
      expect(screen.getByTestId("shop-sell-unknown")).toHaveTextContent("We couldn't tell whether the Marketplace's permission went through, so Neon Jacket wasn't listed. Wait a few minutes before you try again.");
    });
  });

  it("should sign nothing for a new sign-in of the same account after the press", async () => {
    approved = false;
    const { wallet, host } = emailAccount();
    onRelay = () => setThirdwebSession({ token: "example-session-2", address: wallet.address });
    const posted: unknown[] = [];
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet, false)), book(), publish(posted)] });
    press(await review("3"));
    expect(await dialog().findByRole("alert")).toBeInTheDocument();
    expect([signatures(wallet), posted.length]).toEqual([["MetaTransaction"], 0]);
  });

  describe("and it is on sale with an older kind of listing, an on-chain order", () => {
    it.each(BOOKS)("should take it down through the relay on its book, and list the new price (%s)", async (market) => {
      const { wallet, host } = emailAccount();
      const posted: unknown[] = [];
      mountShop({ path: page, who: "web2", wallet, host, routes: [...onBook(wallet, market), publish(posted)] });
      expect(await screen.findByRole("textbox", { name: "Price" })).toHaveValue("1");
      const confirm = await review("3");
      expect(within(confirm).getByTestId("shop-sell-warning")).toHaveTextContent("The current listing is taken down first, and then the new one is listed.");
      expect(confirm).not.toHaveTextContent(/network fee|your wallet/i);
      press(confirm);
      expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
      expect([relayedCalls(), relayedTo, signatures(wallet)]).toEqual([["cancelOrder"], [market], ["MetaTransaction", "Trade"]]);
      expect((wallet.signed[0] as { domain: object }).domain).toMatchObject({ ...DOMAINS[market], verifyingContract: market });
      expect([wallet.sent.length, posted.length]).toEqual([0, 1]);
    });

    it("should sign nothing when another order takes its place after the press", async () => {
      const { wallet, host } = emailAccount();
      const posted: unknown[] = [];
      mountShop({ path: page, who: "web2", wallet, host, routes: [...onBook(wallet), publish(posted)] });
      const confirm = await review("3");
      orders[BOOKS[0]!] = { id: OTHER_ID, seller: wallet.address };
      press(confirm);
      expect(await screen.findByTestId("shop-sell-changed")).toBeInTheDocument();
      expect([relayed.length, wallet.signed.length, posted.length]).toEqual([0, 0, 0]);
    });

    it.each<[string, boolean, string | null]>([
      ["and nothing of a permission it had", true, null],
      ["and that the permission it just gave stays on", false, STAYS],
    ])("should list nothing, and say so, when the network took another order down instead, %s", async (_, held, stays) => {
      approved = held;
      const { wallet, host } = emailAccount();
      const posted: unknown[] = [];
      const { client } = mountShop({ path: page, who: "web2", wallet, host, routes: [...onBook(wallet), publish(posted)] });
      const myItems = ["my-assets", wallet.address, "wearables"];
      client.setQueryData(myItems, []);
      onRelay = () => {
        approved = true;
        if (relayedCalls().at(-1) === "cancelOrder") orders[BOOKS[0]!] = { id: OTHER_ID, seller: wallet.address };
      };
      press(await review("3"));
      const alert = await dialog().findByRole("alert");
      expect(client.getQueryState(myItems)?.isInvalidated).toBe(true);
      expect(alert).toHaveTextContent("We couldn't change its price. Another listing of Neon Jacket was removed instead of this one, and nothing was listed. Check My items to see if it's still for sale.");
      expect(permissionNote()).toBe(stays);
      expect(dialog().queryByRole("button", { name: "Try again" })).toBeNull();
      expect(dialog().getByText("Close")).toBeInTheDocument();
      expect([relayedCalls(), posted.length]).toEqual([held ? ["cancelOrder"] : ["setApprovalForAll", "cancelOrder"], 0]);
      expect(signatures(wallet)).toEqual(relayedCalls().map(() => "MetaTransaction"));
    });

    it("should offer to remove one its list lacks, found while changing the price of a signed listing, and remove it", async () => {
      const { wallet, host } = emailAccount();
      // In milliseconds, as some clients wrote it: the page shows no date for it.
      orders[BOOKS[1]!] = { id: ORDER_ID, seller: wallet.address, price: 5n * 10n ** 18n, expiry: BigInt(LISTED_UNTIL) };
      mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet), publish()] });
      press(await review("3"));
      const blocked = await screen.findByTestId("shop-sell-blocked");
      expect(blocked).toHaveTextContent("We found another active listing for this item");
      expect([relayed.length, wallet.signed.length]).toEqual([0, 0]);
      fireEvent.click(within(blocked).getByRole("button", { name: "Manage listings" }));
      const confirm = within(await screen.findByTestId("shop-remove-confirm"));
      fireEvent.click(confirm.getByRole("radio", { name: /5/ }));
      await waitFor(() => expect(confirm.getByRole("button", { name: "Remove listing" })).toBeEnabled());
      fireEvent.click(confirm.getByRole("button", { name: "Remove listing" }));
      expect(await screen.findByTestId("shop-remove-done")).toBeInTheDocument();
      expect([relayedCalls(), relayedTo]).toEqual([["cancelOrder"], [BOOKS[1]]]);
    });
  });

  it("should say that the price can't be read, when the listing's can't", async () => {
    const { wallet, host } = emailAccount();
    const row = jacket(wallet);
    row.order!.price = "not a price";
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(row), book(row)] });
    expect(await screen.findByTestId("shop-sell-blocked")).toHaveTextContent("We couldn't read the price of this listing, so it can't be changed right now.");
    expect(screen.getByRole("dialog", { name: /^Price unavailable/ })).toBeInTheDocument();
    // The title says it: the item's card doesn't say it again, nor that it is still checking.
    expect(screen.getByTestId("shop-sell-blocked")).not.toHaveTextContent(/Price unavailable|Checking price/);
    expect([wallet.signed.length, relayed.length]).toEqual([0, 0]);
  });

  it("should send it to the overview while the switch is off, and keep an open dialog once it goes off", async () => {
    const { wallet, host } = emailAccount();
    primeRemoteFlags({ [FLAG]: false });
    const off = mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet, false)), book()] });
    await waitFor(() => expect(off.router.state.location.pathname).toBe("/shop/overview"));
    off.unmount();
    primeRemoteFlags({ [FLAG]: true });
    // A host that offers to connect a wallet: another wallet doesn't hold the item, so it isn't offered.
    mountShop({ path: page, who: "web2", wallet, host: { ...host, onConnectWallet: vi.fn() }, routes: [nfts(jacket(wallet, false)), book()] });
    await review("3");
    act(() => primeRemoteFlags({ [FLAG]: false }));
    expect(screen.getByTestId("shop-sell")).toBeInTheDocument();
    const blocked = await screen.findByTestId("shop-sell-blocked");
    expect(blocked).toHaveTextContent("Selling from this account isn't available right now.");
    expect(within(blocked).getAllByRole("button").map((b) => b.textContent)).toEqual(["Close"]);
  });

  it("should not be available for anything but a Polygon collection's wearable or emote", async () => {
    const { wallet, host } = emailAccount();
    const land = nftRow({ tokenId: "105312", name: "Parcel", category: "parcel", owner: wallet.address });
    mountShop({ path: `/shop/token/${BOOK.land}/105312/sell`, who: "web2", wallet, host, routes: [nfts(land), book()] });
    expect(await screen.findByTestId("shop-sell-blocked")).toHaveTextContent("Listing an item isn't available from this account.");
  });
});

describe("when an email account takes its listing down on the web Shop", () => {
  const page = `/shop/token/${BOOK.collection}/105312/cancel`;
  const dialog = () => within(screen.getByTestId("shop-remove"));
  const remove = async () => fireEvent.click(within(await screen.findByTestId("shop-remove-confirm")).getByRole("button", { name: "Remove listing" }));
  let m: Mounted;

  it.each([["", {}], [", also when the account can send on Ethereum", { "dapps-shop-ethereum-by-email": true }]])("should cancel it through the relay, with no fee and no wallet prompt%s", async (_, flags) => {
    primeRemoteFlags({ [FLAG]: true, ...flags });
    const { wallet, host } = emailAccount();
    m = mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet)] });
    await remove();
    expect(await screen.findByTestId("shop-remove-done")).toBeInTheDocument();
    expect([relayedCalls(), signatures(wallet), wallet.sent.length]).toEqual([["cancelSignature"], ["MetaTransaction"], 0]);
    expect(m.router.state.location.pathname).toBe(page);
  });

  it("should not ask for a switch of wallet when its in-app wallet answers as another account", async () => {
    const { wallet, host } = emailAccount();
    const inApp = host.provider();
    let moved = false;
    const provider = { ...inApp, request: (request: Parameters<typeof inApp.request>[0]) => (moved && request.method === "eth_accounts" ? Promise.resolve([BOOK.reseller]) : inApp.request(request)) };
    mountShop({ path: page, who: "web2", wallet, host: { provider: () => provider }, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet)] });
    await screen.findByTestId("shop-remove-confirm");
    moved = true;
    await remove();
    expect((await dialog().findByRole("alert")).textContent).toBe("The listing wasn't removed. Try again in a moment.");
    expect([relayed.length, wallet.sent.length, wallet.signed.length]).toEqual([0, 0, 0]);
  });

  it("should offer no fee to pay when the relay sends nothing", async () => {
    const { wallet, host } = emailAccount();
    relayOk = false;
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet)] });
    await remove();
    expect(await dialog().findByRole("alert")).toHaveTextContent("Removing it with no network fee isn't available right now.");
    expect(screen.queryByTestId("shop-remove-pays")).toBeNull();
    expect(wallet.sent).toHaveLength(0);
  });

  it("should say to wait, and that the listing is still on, when the relay limits it and sent nothing", async () => {
    const { wallet, host } = emailAccount();
    relayOk = false;
    refusal = throttled(true);
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet)] });
    await remove();
    expect(await dialog().findByRole("alert")).toHaveTextContent("Too many fee-free requests. Try again later.");
    expect(screen.queryByTestId("shop-remove-pays")).toBeNull();
    expect(wallet.sent).toHaveLength(0);
  });

  it("should not claim the listing is still on when the relay limits it without saying that it sent nothing", async () => {
    const { wallet, host } = emailAccount();
    relayOk = false;
    refusal = throttled(false);
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet)] });
    await remove();
    const unknown = await screen.findByTestId("shop-remove-unknown");
    expect(unknown).toHaveTextContent("Too many fee-free requests. Wait before trying again.");
    expect(unknown).toHaveTextContent("Check My items before you try again.");
    expect(unknown).not.toHaveTextContent("still for sale");
    expect(wallet.sent).toHaveLength(0);
  });

  it.each(["throttled", "unavailable"])("reports a refused manual retry for an email account (%s)", async (reason) => {
    const { wallet, host } = emailAccount();
    const routes = [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet)];
    onRelay = () => { throw new TypeError("Failed to fetch"); };
    mountShop({ path: page, who: "web2", wallet, host, routes });
    await remove();
    await screen.findByTestId("shop-remove-unknown");
    cleanup();
    onRelay = () => undefined;
    relayOk = false;
    refusal = reason === "throttled" ? throttled(true) : relayDown;
    mountShop({ path: page, who: "web2", wallet, host, routes });
    fireEvent.click(await within(await screen.findByTestId("shop-remove-blocked")).findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(dialog().getByRole("button", { name: "Remove listing" })).toBeEnabled());
    await remove();
    const error = await dialog().findByRole("alert");
    expect(error).toHaveTextContent(reason === "throttled" ? "Too many fee-free requests." : "Removing it with no network fee isn't available right now.");
    expect(error).toHaveTextContent("Check My items to see if it's still for sale.");
    expect(screen.queryByTestId("shop-gasless-failed")).toBeNull();
    expect(wallet.sent).toHaveLength(0);
  });

  it("should send it to My items, not to a wallet's activity, when it can't tell whether the listing came down", async () => {
    const { wallet, host } = emailAccount();
    onRelay = () => {
      throw new TypeError("Failed to fetch");
    };
    const routes = [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet)];
    mountShop({ path: page, who: "web2", wallet, host, routes });
    await remove();
    const unknown = await screen.findByTestId("shop-remove-unknown");
    expect(unknown).toHaveTextContent("We couldn't tell whether the listing of Neon Jacket was taken down. Check My items before you try again.");
    expect(unknown).not.toHaveTextContent(/wallet/i);
    expect(screen.getByTestId("shop-remove")).toHaveTextContent("Check your listing");
    expect(within(unknown).getAllByRole("button").map((b) => b.textContent)).toEqual(["Close", "Go to my items"]);
    cleanup();
    mountShop({ path: page, who: "web2", wallet, host, routes });
    const hold = await screen.findByTestId("shop-remove-blocked");
    expect(await within(hold).findByRole("button", { name: "Try again" })).toBeEnabled();
    expect(hold).toHaveTextContent("We couldn't tell if an earlier request to remove this listing was sent.");
    expect(hold).not.toHaveTextContent(/network fee/);
    expect(signatures(wallet)).toEqual(["MetaTransaction"]);
    expect(relayedCalls()).toEqual(["cancelSignature"]);
  });

  it("should say nothing of a wallet to unlock when its in-app wallet refuses to sign", async () => {
    refuses = true;
    const { wallet, host } = emailAccount();
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet)] });
    await remove();
    const alert = await dialog().findByRole("alert");
    expect(alert).toHaveTextContent("Try again in a moment.");
    expect(alert).not.toHaveTextContent(/wallet/i);
    expect(relayed).toHaveLength(0);
  });

  it("should keep a browser wallet's own words when it refuses to sign", async () => {
    const wallet = fakeWallet();
    const old = await oldTrade(wallet);
    const request = wallet.request.bind(wallet);
    wallet.request = (args) => args.method === "eth_signTypedData_v4" ? Promise.reject(Object.assign(new Error("locked"), { code: 4100 })) : request(args);
    mountShop({ path: page, who: "web3", wallet, routes: [nfts(jacket(wallet)), book(jacket(wallet)), old] });
    await remove();
    expect(await dialog().findByRole("alert")).toHaveTextContent("Your wallet did not allow this request. Unlock it, reconnect this site and try again.");
  });

  it("should say it may be sold already when the relay says the cancellation would fail", async () => {
    relayOk = false;
    refusal = wouldFail;
    const { wallet, host } = emailAccount();
    const token = nftReads(() => jacket(wallet));
    mountShop({ path: page, who: "web2", wallet, host, routes: [token, book(jacket(wallet)), await oldTrade(wallet)] });
    await remove();
    const before = token.reads;
    const alert = await dialog().findByRole("alert");
    expect(alert).toHaveTextContent("Neon Jacket may have been sold or taken off sale already.");
    expect(alert).not.toHaveTextContent("still for sale");
    await waitFor(() => expect(token.reads).toBeGreaterThan(before));
  });

  it.each([
    ["its list can't be read", { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ status: 503, body: { error: "down" } }) }, "We couldn't verify your active listings."],
    ["the listing itself can't be read", { method: "GET", path: /^\/v1\/trades\/old-1$/, reply: () => ({ status: 503, body: { error: "down" } }) }, "We couldn't verify your active listings."],
    ["the listing is gone from its list", book(), "The listing of Neon Jacket isn't the one you were looking at."],
  ] as [string, FakeRoute, string][])("should show no price and cancel nothing when %s", async (_, failing, text) => {
    const { wallet, host } = emailAccount();
    const others = [book(jacket(wallet)), await oldTrade(wallet)].filter((route) => String(route.path) !== String(failing.path));
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), failing, ...others] });
    const blocked = await screen.findByTestId("shop-remove-blocked");
    expect(blocked).toHaveTextContent(text);
    expect(within(blocked).getByText("Price unavailable")).toBeInTheDocument();
    expect([relayed.length, wallet.signed.length]).toEqual([0, 0]);
  });

  describe("and it is priced in dollars", () => {
    const HINT = "This price is set in dollars. The buyer pays that value in MANA.";
    const inDollars = (wallet: FakeWallet) => {
      const row = jacket(wallet);
      row.order!.price = (125n * 10n ** 17n).toString();
      return row;
    };
    const signedInDollars = async (wallet: FakeWallet, over: object = {}): Promise<Trade> => {
      const made = await createDollarListing({ review: reviewAttempt(), provider: wallet, nft: { contractAddress: BOOK.collection, tokenId: "105312", chainId: CHAIN.POLYGON }, usdCents: 1250, expiresAtMs: LISTED_UNTIL });
      wallet.signed.length = 0;
      return { ...made, id: "old-1", contract: MARKET, ...over } as Trade;
    };

    it("should show the price as signed, say how it is paid, and cancel exactly that listing", async () => {
      const { wallet, host } = emailAccount();
      const trade = await signedInDollars(wallet);
      m = mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(inDollars(wallet)), book(inDollars(wallet)), tradeReads(trade)] });
      const confirm = within(await screen.findByTestId("shop-remove-confirm"));
      expect(confirm.getByText("$12.50")).toBeInTheDocument();
      expect(confirm.queryByText("12.5")).toBeNull();
      expect(confirm.getByTestId("shop-remove-in-usd")).toHaveTextContent(HINT);
      expect(confirm.getByTestId("shop-remove-in-usd").querySelector("[data-network]")).toHaveAttribute("data-network", "polygon");
      await remove();
      expect(await screen.findByTestId("shop-remove-done")).toBeInTheDocument();
      expect([relayedCalls(), signatures(wallet), wallet.sent.length]).toEqual([["cancelSignature"], ["MetaTransaction"], 0]);
      expect(JSON.stringify(wallet.signed[0])).toContain(trade.signature.slice(2, 130));
    });

    it("should cancel nothing when it was signed for another amount, and show no price", async () => {
      const { wallet, host } = emailAccount();
      mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), tradeReads(await signedInDollars(wallet))] });
      const blocked = await screen.findByTestId("shop-remove-blocked");
      expect(blocked).toHaveTextContent("The listing of Neon Jacket isn't the one you were looking at.");
      expect(within(blocked).getByText("Price unavailable")).toBeInTheDocument();
      expect([relayed.length, wallet.signed.length]).toEqual([0, 0]);
    });

    it("should cancel nothing when one for the same amount in MANA takes its place after the press", async () => {
      const { wallet, host } = emailAccount();
      const inMana = await createManaListing({ review: reviewAttempt(), provider: wallet, nft: { contractAddress: BOOK.collection, tokenId: "105312", chainId: CHAIN.POLYGON }, priceWei: 125n * 10n ** 17n, expiresAtMs: LISTED_UNTIL });
      const first = await signedInDollars(wallet);
      mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(inDollars(wallet)), book(inDollars(wallet)), tradeReads(first, { ...inMana, id: "old-1", contract: MARKET } as Trade)] });
      await remove();
      expect(await dialog().findByRole("alert")).toHaveTextContent("This listing isn't the one shown here.");
      expect([relayed.length, wallet.signed.length]).toEqual([0, 0]);
    });

    it("should show the price and the hint of the listing chosen, and cancel that one, when it has several", async () => {
      const { wallet, host } = emailAccount();
      const inMana = await signedListing(wallet);
      const dollars = await signedInDollars(wallet, { id: "old-2" });
      const rows = [jacket(wallet).order!, { ...inDollars(wallet).order!, id: "order-2", tradeId: "old-2" }].map((row) => ({ ...row, marketplaceAddress: MARKET }));
      const list: FakeRoute = { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: rows, total: rows.length } }) };
      const other: FakeRoute = { method: "GET", path: /^\/v1\/trades\/old-2$/, reply: () => ({ body: { ok: true, data: dollars } }) };
      mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), list, tradeReads(inMana), other] });
      const confirm = within(await screen.findByTestId("shop-remove-confirm"));
      // Only its row in the list.
      expect(await confirm.findAllByText("$12.50")).toHaveLength(1);
      expect(confirm.queryByTestId("shop-remove-in-usd")).toBeNull();
      fireEvent.click(confirm.getAllByRole("radio")[1]!);
      expect(await confirm.findByTestId("shop-remove-in-usd")).toHaveTextContent(HINT);
      expect(confirm.getAllByText("$12.50")).toHaveLength(2);
      fireEvent.click(confirm.getAllByRole("radio")[0]!);
      await waitFor(() => expect(confirm.queryByTestId("shop-remove-in-usd")).toBeNull());
      expect(confirm.getAllByText("$12.50")).toHaveLength(1);
      fireEvent.click(confirm.getAllByRole("radio")[1]!);
      await confirm.findByTestId("shop-remove-in-usd");
      await remove();
      expect(await screen.findByTestId("shop-remove-done")).toBeInTheDocument();
      expect(relayedCalls()).toEqual(["cancelSignature"]);
      expect(cancelledSignature()).toBe(dollars.signature);
    });

    it("should change its price from dollars to the MANA typed, taking down exactly that listing", async () => {
      const { wallet, host } = emailAccount();
      const trade = await signedInDollars(wallet);
      const posted: unknown[] = [];
      mountShop({ path: `/shop/token/${BOOK.collection}/105312/sell`, who: "web2", wallet, host, routes: [nfts(inDollars(wallet)), book(inDollars(wallet)), tradeReads(trade), publish(posted)] });
      const input = await screen.findByRole("textbox", { name: "Price" });
      const sell = within(screen.getByTestId("shop-sell"));
      expect(input).toHaveValue("");
      expect(sell.getByText("$12.50")).toBeInTheDocument();
      fireEvent.change(input, { target: { value: "30" } });
      fireEvent.click(sell.getByRole("button", { name: "Continue" }));
      fireEvent.click(within(await screen.findByTestId("shop-sell-confirm")).getByRole("button", { name: "Sell for 30 MANA" }));
      expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
      expect(relayedCalls()).toContain("cancelSignature");
      expect(JSON.stringify(wallet.signed)).toContain(trade.signature.slice(2, 130));
      expect(posted).toHaveLength(1);
      expect((posted[0] as Trade).received).toMatchObject([{ assetType: 1, amount: MANA(30) }]);
    });
  });

  it("should cancel nothing when the price on screen isn't the one its list and its signature have", async () => {
    const { wallet, host } = emailAccount();
    const row = jacket(wallet);
    const shown = { ...row, order: { ...row.order!, price: MANA(2) } };
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(shown as typeof row), book(row), await oldTrade(wallet)] });
    expect(await screen.findByTestId("shop-remove-blocked")).toHaveTextContent("The listing of Neon Jacket isn't the one you were looking at. Open it again to see how it is now.");
    expect([relayed.length, wallet.signed.length]).toEqual([0, 0]);
  });

  it("should cancel nothing at another price than its list shows", async () => {
    const { wallet, host } = emailAccount();
    const row = jacket(wallet);
    const listed = { ...row, order: { ...row.order!, price: MANA(2) } };
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(row), book(listed as typeof row), await oldTrade(wallet)] });
    const blocked = await screen.findByTestId("shop-remove-blocked");
    expect(blocked).toHaveTextContent("The listing of Neon Jacket isn't the one you were looking at. Open it again to see how it is now.");
    expect(within(blocked).getByText("Price unavailable")).toBeInTheDocument();
    expect([relayed.length, wallet.signed.length]).toEqual([0, 0]);
  });

  it("should cancel nothing it signed with a fingerprint, which only an Estate has", async () => {
    const { wallet, host } = emailAccount();
    const made = await createManaListing({ review: reviewAttempt(), provider: wallet, nft: { contractAddress: BOOK.collection, tokenId: "105312", chainId: CHAIN.POLYGON }, priceWei: 10n ** 18n, expiresAtMs: LISTED_UNTIL, fingerprint: `0x${"ab".repeat(32)}` });
    wallet.signed.length = 0;
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), tradeReads({ ...made, id: "old-1", contract: MARKET } as Trade)] });
    expect(await screen.findByTestId("shop-remove-blocked")).toHaveTextContent("The listing of Neon Jacket isn't the one you were looking at.");
    expect([relayed.length, wallet.signed.length]).toEqual([0, 0]);
  });

  it("should cancel nothing when its list shows another date than the one signed", async () => {
    const { wallet, host } = emailAccount();
    const row = jacket(wallet);
    row.order!.expiresAt -= 1000;
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(row), book(row), await oldTrade(wallet)] });
    expect(await screen.findByTestId("shop-remove-blocked")).toHaveTextContent("The listing of Neon Jacket isn't the one you were looking at.");
    expect([relayed.length, wallet.signed.length]).toEqual([0, 0]);
  });

  it("should cancel nothing when another signed listing on the same terms takes its place after the press", async () => {
    const { wallet, host } = emailAccount();
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), tradeReads(await signedListing(wallet), await signedListing(wallet))] });
    await remove();
    expect(await dialog().findByRole("alert")).toHaveTextContent("This listing isn't the one shown here. Open it again to see how it is now.");
    expect([relayed.length, wallet.signed.length]).toEqual([0, 0]);
  });

  it("should cancel nothing once this page sees the switch off before the press", async () => {
    const { wallet, host } = emailAccount();
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet)] });
    await screen.findByTestId("shop-remove-confirm");
    act(() => primeRemoteFlags({ [FLAG]: false }));
    expect(await screen.findByTestId("shop-remove-blocked")).toHaveTextContent("Removing listings from this account isn't available right now.");
    expect([relayed.length, wallet.signed.length]).toEqual([0, 0]);
  });

  describe("and it is an older kind of listing, an on-chain order", () => {
    const ISNT_IT = "The listing of Neon Jacket isn't the one you were looking at. Open it again to see how it is now.";

    it.each(BOOKS)("should take exactly it down through the relay, on its book, with no fee (%s)", async (market) => {
      const { wallet, host } = emailAccount();
      mountShop({ path: page, who: "web2", wallet, host, routes: onBook(wallet, market) });
      const confirm = await screen.findByTestId("shop-remove-confirm");
      expect(confirm).toHaveTextContent("Remove this listing for Neon Jacket?");
      expect(confirm).not.toHaveTextContent(/network fee|wallet/i);
      await remove();
      expect(await screen.findByTestId("shop-remove-done")).toBeInTheDocument();
      expect([relayedCalls(), relayedTo, signatures(wallet), wallet.sent.length]).toEqual([["cancelOrder"], [market], ["MetaTransaction"], 0]);
      const [contract, tokenId] = innerCall(relayed[0]!).args;
      expect([String(contract).toLowerCase(), tokenId]).toEqual([BOOK.collection.toLowerCase(), 105312n]);
      const signed = wallet.signed[0] as { domain: object; message: { nonce: unknown } };
      expect(signed.domain).toMatchObject({ ...DOMAINS[market], verifyingContract: market });
      expect(String(signed.message.nonce)).toBe("7");
    });

    it.each([
      ["of the same listing", ORDER_ID, "We couldn't confirm your last try to remove this listing. Check My items first. If the item is still for sale, you can try again. If the last try also goes through, it could remove a newer listing of this item too."],
      ["of another listing of the item", OTHER_ID, "We couldn't confirm an earlier try to remove another listing of this item. It may still go through and remove this one too. Check My items first. If this listing is still for sale, you can try again."],
    ])("should warn of an earlier removal %s that the address sent from a wallet, name no wallet, and take it down once told to", async (_, id, says) => {
      const wallet = fakeWallet();
      relayOk = false;
      mountShop({ path: page, who: "web3", wallet, routes: onBook(wallet) });
      await remove();
      const pays = await screen.findByTestId("shop-gasless-failed");
      wallet.failNext("eth_sendTransaction", new Error("The message port closed before a response was received."));
      await payTheFee(pays);
      await screen.findByTestId("shop-remove-unknown");
      cleanup();
      // The same address, signed in by email.
      relayOk = true;
      const { host } = emailAccount(wallet);
      const routes = onBook(wallet);
      orders[BOOKS[0]!] = { id, seller: wallet.address };
      const row = jacket(wallet);
      Object.assign(row.order!, { id, tradeId: null, expiresAt: Number(IN_SECONDS * 1000n) });
      const listed: FakeRoute[] = id === ORDER_ID ? routes : [nfts(row), { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [{ ...row.order, marketplaceAddress: BOOKS[0] }], total: 1 } }) }];
      const [asked, signed] = [relayed.length, wallet.signed.length];
      mountShop({ path: page, who: "web2", wallet, host, routes: listed });
      if (id === ORDER_ID) fireEvent.click(await within(await screen.findByTestId("shop-remove-blocked")).findByRole("button", { name: "Try again" }));
      await remove();
      const warned = await screen.findByTestId("shop-remove-warned");
      expect(within(warned).getByRole("alert").textContent).toBe(says);
      expect(screen.getByTestId("shop-remove")).not.toHaveTextContent(/wallet|network fee/i);
      expect([relayed.length, wallet.signed.length]).toEqual([asked, signed]);
      fireEvent.click(within(warned).getByRole("button", { name: "Try again" }));
      expect(await screen.findByTestId("shop-remove-done")).not.toHaveTextContent(/wallet|network fee/i);
      expect([relayed.length, wallet.signed.length, wallet.sent.length]).toEqual([asked + 1, signed + 1, 0]);
    });

    it("should take down one whose book holds its date in milliseconds, as some clients wrote it", async () => {
      const { wallet, host } = emailAccount();
      mountShop({ path: page, who: "web2", wallet, host, routes: onBook(wallet, BOOKS[0], { expiry: BigInt(LISTED_UNTIL) }) });
      await remove();
      expect(await screen.findByTestId("shop-remove-done")).toBeInTheDocument();
    });

    it.each<[string, (wallet: FakeWallet) => Partial<Held> | undefined]>([
      ["nothing", () => undefined],
      ["another order", () => ({ id: OTHER_ID })],
      ["it at another price", () => ({ price: 2n * 10n ** 18n })],
      ["it until another date", () => ({ expiry: IN_SECONDS + 1n })],
      ["it from another seller", () => ({ seller: BOOK.creator })],
      ["it past its date", () => ({ expiry: 1_600_000_000n })],
    ])("should cancel nothing when its book holds %s", async (_, over) => {
      const { wallet, host } = emailAccount();
      const routes = onBook(wallet);
      const change = over(wallet);
      orders[BOOKS[0]!] = change && { id: ORDER_ID, seller: wallet.address, ...change };
      mountShop({ path: page, who: "web2", wallet, host, routes });
      expect(await screen.findByTestId("shop-remove-blocked")).toHaveTextContent(ISNT_IT);
      expect([relayed.length, wallet.signed.length]).toEqual([0, 0]);
    });

    it("should cancel nothing while its book can't be read, and go on once it can", async () => {
      const { wallet, host } = emailAccount();
      const routes = onBook(wallet);
      const order = orders[BOOKS[0]!];
      orders[BOOKS[0]!] = new Error("offline");
      mountShop({ path: page, who: "web2", wallet, host, routes });
      const blocked = await screen.findByTestId("shop-remove-blocked");
      expect(blocked).toHaveTextContent("We couldn't verify your active listings.");
      expect(wallet.signed).toHaveLength(0);
      orders[BOOKS[0]!] = order;
      fireEvent.click(within(blocked).getByRole("button", { name: "Try again" }));
      await screen.findByTestId("shop-remove-confirm");
      await remove();
      expect(await screen.findByTestId("shop-remove-done")).toBeInTheDocument();
    });

    it("should sign nothing when another order takes its place after the press", async () => {
      const { wallet, host } = emailAccount();
      mountShop({ path: page, who: "web2", wallet, host, routes: onBook(wallet) });
      await screen.findByTestId("shop-remove-confirm");
      await waitFor(() => expect(dialog().getByRole("button", { name: "Remove listing" })).toBeEnabled());
      orders[BOOKS[0]!] = { id: OTHER_ID, seller: wallet.address };
      await remove();
      expect(await dialog().findByRole("alert")).toHaveTextContent("This listing isn't the one shown here. Open it again to see how it is now.");
      expect([relayed.length, wallet.signed.length]).toEqual([0, 0]);
    });

    it("should sign nothing when another order takes its place right before it signs", async () => {
      const { wallet, host } = emailAccount();
      mountShop({ path: page, who: "web2", wallet, host, routes: onBook(wallet) });
      onNonce = () => void (orders[BOOKS[0]!] = { id: OTHER_ID, seller: wallet.address });
      await remove();
      expect(await dialog().findByRole("alert")).toBeInTheDocument();
      expect([relayed.length, wallet.signed.length]).toEqual([0, 0]);
    });

    it("should say that another listing came down when the network removed another order, and read the item again", async () => {
      const { wallet, host } = emailAccount();
      const [item, list] = onBook(wallet);
      const token = nftReads(() => (item!.reply({} as never) as { body: { data: ReturnType<typeof nftRow>[] } }).body.data[0]!);
      const { client } = mountShop({ path: page, who: "web2", wallet, host, routes: [token, list!] });
      const myItems = ["my-assets", wallet.address, "wearables"];
      client.setQueryData(myItems, []);
      onRelay = () => void (orders[BOOKS[0]!] = { id: OTHER_ID, seller: wallet.address });
      await remove();
      const before = token.reads;
      const alert = await dialog().findByRole("alert");
      expect(client.getQueryState(myItems)?.isInvalidated).toBe(true);
      expect(alert).toHaveTextContent("Another listing of Neon Jacket was removed instead of this one. Check My items to see if it's still for sale.");
      expect(screen.queryByTestId("shop-remove-done")).toBeNull();
      expect(dialog().queryByRole("button", { name: "Try again" })).toBeNull();
      expect(dialog().getByText("Close")).toBeInTheDocument();
      await waitFor(() => expect(token.reads).toBeGreaterThan(before));
    });

    it("should offer no fee to pay when the relay sends nothing", async () => {
      relayOk = false;
      const { wallet, host } = emailAccount();
      mountShop({ path: page, who: "web2", wallet, host, routes: onBook(wallet) });
      await remove();
      expect(await dialog().findByRole("alert")).toHaveTextContent("Removing it with no network fee isn't available right now.");
      expect(wallet.sent).toHaveLength(0);
    });

    it("should let it try again at the same turn after a lost answer, and speak of no fee", async () => {
      const { wallet, host } = emailAccount();
      const routes = onBook(wallet);
      onRelay = () => { throw new TypeError("Failed to fetch"); };
      mountShop({ path: page, who: "web2", wallet, host, routes });
      await remove();
      expect(await screen.findByTestId("shop-remove-unknown")).toHaveTextContent("We couldn't tell whether the listing of Neon Jacket was taken down.");
      cleanup();
      onRelay = () => undefined;
      mountShop({ path: page, who: "web2", wallet, host, routes });
      const hold = await screen.findByTestId("shop-remove-blocked");
      const retry = await within(hold).findByRole("button", { name: "Try again" });
      expect(hold).toHaveTextContent("If the item is still for sale, you can try again.");
      expect(hold).not.toHaveTextContent(/network fee/);
      fireEvent.click(retry);
      await waitFor(() => expect(dialog().getByRole("button", { name: "Remove listing" })).toBeEnabled());
      await remove();
      expect(await screen.findByTestId("shop-remove-done")).toBeInTheDocument();
      expect(wallet.signed.map((typed) => String((typed as { message: { nonce: unknown } }).message.nonce))).toEqual(["7", "7"]);
    });

    it("should sign nothing on another try while the network answers with an earlier turn", async () => {
      const { wallet, host } = emailAccount();
      const routes = onBook(wallet);
      onRelay = () => { throw new TypeError("Failed to fetch"); };
      mountShop({ path: page, who: "web2", wallet, host, routes });
      await remove();
      await screen.findByTestId("shop-remove-unknown");
      cleanup();
      turn = 6n;
      mountShop({ path: page, who: "web2", wallet, host, routes });
      fireEvent.click(await within(await screen.findByTestId("shop-remove-blocked")).findByRole("button", { name: "Try again" }));
      await waitFor(() => expect(dialog().getByRole("button", { name: "Remove listing" })).toBeEnabled());
      await remove();
      await waitFor(() => expect(screen.queryByTestId("shop-remove-confirm")).toBeNull());
      expect([relayed.length, wallet.signed.length]).toEqual([1, 1]);
    });

    it.each([
      ["it", ORDER_ID, "This listing was removed."],
      ["another order", OTHER_ID, "This listing is no longer active."],
    ] as const)("should follow a removal the network confirms late, when what came down is %s", async (_, id, text) => {
      const { wallet, host } = emailAccount();
      const routes = onBook(wallet);
      network = "late";
      onRelay = () => void (orders[BOOKS[0]!] = { id, seller: wallet.address });
      mountShop({ path: page, who: "web2", wallet, host, routes });
      await remove();
      await screen.findByTestId("shop-remove-pending");
      cleanup();
      network = "confirms";
      // Advance the receipt poll after reopening the blocked dialog. Keep the normal clock for both outcomes.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        mountShop({ path: page, who: "web2", wallet, host, routes });
        await vi.waitFor(() => expect(screen.getByTestId("shop-remove-blocked")).toBeInTheDocument());
        await act(() => vi.advanceTimersByTimeAsync(5_000));
      } finally {
        vi.useRealTimers();
      }
      await waitFor(() => expect(screen.getByTestId("shop-remove")).toHaveTextContent(text));
      expect(relayedCalls()).toEqual(["cancelOrder"]);
    }, 20_000);

    it("should remove only the one chosen when it has an order on each book", async () => {
      const { wallet, host } = emailAccount();
      const [token] = onBook(wallet);
      orders[BOOKS[1]!] = { id: OTHER_ID, seller: wallet.address, price: 2n * 10n ** 18n };
      const row = { ...jacket(wallet).order!, id: ORDER_ID, tradeId: null, expiresAt: Number(IN_SECONDS * 1000n) };
      const rows = [{ ...row, marketplaceAddress: BOOKS[0] }, { ...row, id: OTHER_ID, price: MANA(2), marketplaceAddress: BOOKS[1] }];
      mountShop({ path: page, who: "web2", wallet, host, routes: [token!, { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: rows, total: 2 } }) }] });
      const confirm = within(await screen.findByTestId("shop-remove-confirm"));
      fireEvent.click(confirm.getAllByRole("radio")[1]!);
      await waitFor(() => expect(dialog().getByRole("button", { name: "Remove listing" })).toBeEnabled());
      await remove();
      expect(await screen.findByTestId("shop-remove-done")).toBeInTheDocument();
      expect([relayedCalls(), relayedTo]).toEqual([["cancelOrder"], [BOOKS[1]]]);
    });
  });
});
