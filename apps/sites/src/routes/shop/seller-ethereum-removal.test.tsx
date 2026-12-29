// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { keccak256, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import { resetApprovalQueueForTests } from "@web-core/approvalQueue";
import { deployedOffChainMarketplaces, ERC20_ABI, ERC721_ABI, LEGACY_MARKETPLACE, LEGACY_MARKETPLACE_ABI, latestOffChainMarketplace, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { landNetwork } from "@shop/land/contracts";
import { CHAIN } from "@shop/model/chain";
import { reviewAttempt } from "@shop/model/review";
import { BOOK } from "@shop/payment/fixtures";

import { setThirdwebSession } from "@/data/lib/auth/thirdweb";
import { MANA, nftRow } from "@/features/shop/market/fixtures";
import type { EthereumPurchase } from "@/features/shop/market/ethereum/venue";
import { createManaListing, resetPendingPermissionsForTests, type Trade } from "@/features/shop/market/lib/trades";
import { createDollarListing, fakeChain, fakeWallet, type FakeRoute, type FakeWallet } from "@/features/shop/market/testing";
import * as manageCache from "@/features/shop/seller/lib/manage-cache";
import { clearPendingManaOrder, writePendingManaOrder } from "@/features/shop/mana/pendingManaOrder";
import { createFakeLocks } from "@dcl/one-ui/apps/shop/checkout/fakes";
import { mountShop, testIdentity } from "./market-test-harness";

// The store is tested over a chain in market/ethereum/actions.test.ts. Here: what the page hands it, and what it shows of it.
const s = vi.hoisted(() => ({ view: {} as Record<string, unknown>, seen: [] as unknown[] }));
vi.mock("@/features/shop/market/ethereum/useEthereumPurchase", async (original) => ({
  ...(await original<object>()),
  useEthereumPurchase: (purchase: unknown) => (s.seen.push(purchase), purchase ? s.view : { ...s.view, review: null, send: null, done: null, funds: "checking" }),
}));
vi.mock("@/data/lib/shop/land-chain", () => ({ landChainId: () => 1 }));
vi.mock("@/features/shop/discovery/pages/Overview", () => ({ default: () => <p>the overview</p> }));

const FLAG = "dapps-shop-ethereum-by-email";
const MARKET = latestOffChainMarketplace(CHAIN.ETHEREUM).address;
const OLDER = LEGACY_MARKETPLACE[CHAIN.ETHEREUM]!.address;
const ORDER = `0x${"7A".repeat(32)}`;
const LISTED_UNTIL = Date.UTC(2099, 0, 15, 12);
const ID = "105312";
const PAGE = `/shop/token/${BOOK.land}/${ID}/cancel`;
const ETH = { likelyFee: 10n ** 14n, maxFee: 2n * 10n ** 14n, balance: 10n ** 18n };
let did: { refresh: ReturnType<typeof vi.fn>; confirm: ReturnType<typeof vi.fn>; confirmFee: ReturnType<typeof vi.fn> };
let restoreChain: (() => void) | null = null;
/** What the older marketplace holds for the parcel: id, seller, contract, price and end in seconds. */
let kept: unknown[];

const show = (over: Record<string, unknown> = {}) => {
  s.view = { funds: { mana: { needed: 0n, balance: 0n }, eth: ETH }, review: { fee: { likely: ETH.likelyFee, max: ETH.maxFee }, steps: ["buy"] }, usd: {}, send: null, done: null, tryAgain: null, txUrl: null, mustStayOpen: false, busy: false, historyBlocked: false, ...did, ...over };
};
/** What the store was last given to send. */
const handed = () => s.seen.filter(Boolean).at(-1) as (Extract<EthereumPurchase, { kind: "action" }> & { action: { name: "unlist" } }) | undefined;

beforeEach(() => {
  resetPendingPermissionsForTests();
  resetApprovalQueueForTests();
  did = { refresh: vi.fn(async () => false), confirm: vi.fn(async () => true), confirmFee: vi.fn(async () => true) };
  s.seen = [];
  show();
  restoreChain = fakeChain({
    contracts: {
      ...Object.fromEntries(deployedOffChainMarketplaces(CHAIN.ETHEREUM).map((m) => [m.address, { abi: MARKETPLACE_ABI, answer: () => 0n }])),
      [BOOK.land]: { abi: ERC721_ABI, answer: () => true },
      [OLDER]: { abi: LEGACY_MARKETPLACE_ABI, answer: () => kept },
      [manaToken(CHAIN.ETHEREUM).address]: { abi: ERC20_ABI, answer: () => 0n },
    },
  });
  primeRemoteFlags({ [FLAG]: true });
});
afterEach(() => {
  restoreChain?.();
  primeRemoteFlags(null);
  setThirdwebSession(null);
  Reflect.deleteProperty(navigator, "locks");
  localStorage.clear();
});

const nfts = (row: ReturnType<typeof nftRow>): FakeRoute => ({ method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [row], total: 1 } }) });
const parcel = (wallet: FakeWallet) => {
  const row = nftRow({ tokenId: ID, name: "Parcel 12,-4", category: "parcel", owner: wallet.address, onSale: { price: MANA(5), tradeId: "old-1" } });
  row.order!.expiresAt = LISTED_UNTIL;
  return row;
};
const book = (...orders: object[]): FakeRoute => ({ method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: orders, total: orders.length } }) });
const rowOf = (wallet: FakeWallet, over: object = {}) => ({ ...parcel(wallet).order!, marketplaceAddress: MARKET, ...over });
/** The parcel's listing at 5 MANA, signed by `wallet`: another salt, so another signature, each time. */
async function signedListing(wallet: FakeWallet, over: Partial<Trade> = {}): Promise<Trade> {
  const made = await createManaListing({ review: reviewAttempt(), provider: Object.assign(wallet, { chainId: 1 }), nft: { contractAddress: BOOK.land, tokenId: ID, chainId: CHAIN.ETHEREUM }, priceWei: 5n * 10n ** 18n, expiresAtMs: LISTED_UNTIL });
  wallet.signed.length = 0;
  return { ...made, id: "old-1", contract: MARKET, ...over } as Trade;
}
/** The parcel's older listing at 5 MANA, as the marketplace holds it, and its row. */
const older = (wallet: FakeWallet, over: object = {}) => {
  kept = [ORDER.toLowerCase(), wallet.address, BOOK.land, 5n * 10n ** 18n, BigInt(LISTED_UNTIL / 1000)];
  return rowOf(wallet, { id: ORDER, tradeId: null, marketplaceAddress: OLDER, ...over });
};
/** The parcel, on sale with that listing alone. */
const parcelOfOlder = (wallet: FakeWallet) => {
  const row = parcel(wallet);
  return { ...row, order: { ...row.order!, id: ORDER, tradeId: null, marketplaceAddress: OLDER } } as unknown as ReturnType<typeof nftRow>;
};
const reads = (...answers: Trade[]): FakeRoute => {
  let n = 0;
  return { method: "GET", path: /^\/v1\/trades\/old-1$/, reply: () => ({ body: { ok: true, data: answers[Math.min(n++, answers.length - 1)] } }) };
};
/** The parcel's listing at 12.50 dollars, signed by `wallet`. */
async function signedInDollars(wallet: FakeWallet, over: Partial<Trade> = {}): Promise<Trade> {
  const made = await createDollarListing({ review: reviewAttempt(), provider: Object.assign(wallet, { chainId: 1 }), nft: { contractAddress: BOOK.land, tokenId: ID, chainId: CHAIN.ETHEREUM }, usdCents: 1250, expiresAtMs: LISTED_UNTIL });
  wallet.signed.length = 0;
  return { ...made, id: "old-1", contract: MARKET, ...over } as Trade;
}
const IN_DOLLARS = { price: (125n * 10n ** 17n).toString() };
const RATE = "This price is set in dollars. The buyer pays that value in MANA.";
function account() {
  const wallet = fakeWallet({ chainId: 1 });
  setThirdwebSession({ token: "example-session-1", address: wallet.address });
  return wallet;
}
const mount = (wallet: FakeWallet, routes: FakeRoute[], path = PAGE) => mountShop({ path, who: "web2", wallet, host: { provider: () => wallet }, routes });
const confirm = async () => within(await screen.findByTestId("shop-remove-confirm"));
const blocked = () => screen.findByTestId("shop-remove-blocked");

// Refresh the listings that changed while removal was pending. Other queries have their own retry timers.
async function rereadListings({ client, shop, wallet }: ReturnType<typeof mountShop>) {
  const orderReads = () => shop.requests.filter((request) => request.url.pathname.endsWith("/v1/orders")).length;
  const before = orderReads();
  await act(() => client.invalidateQueries({ queryKey: ["private", wallet.address.toLowerCase(), "shop", "seller-listings"] }));
  expect(orderReads()).toBeGreaterThan(before);
}

describe("when an email account takes its listing on Ethereum down from its own address", () => {
  it("should show the fee and the free way out, and send only the trade it signed, once confirmed", async () => {
    const wallet = account();
    const trade = await signedListing(wallet);
    mount(wallet, [nfts(parcel(wallet)), book(rowOf(wallet)), reads(trade)]);
    const dialog = await confirm();
    expect(dialog.getByTestId("shop-remove-fee")).toHaveTextContent("Network feeabout 0.0001 ETH · up to 0.0002 ETH");
    expect(dialog.getByTestId("shop-remove-expires")).toHaveTextContent(/the listing ends by itself on .*2099, at no cost\./);
    expect(handed()).toMatchObject({ kind: "action", chainId: 1, item: { name: "Parcel 12,-4" }, action: { name: "unlist", args: { marketplace: MARKET.toLowerCase(), token: { contract: BOOK.land.toLowerCase(), tokenId: BigInt(ID) } } } });
    expect(keccak256(handed()!.action.args.trade.signature as Hex)).toBe(keccak256(trade.signature as Hex));
    expect(did.confirm).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole("button", { name: "Remove listing" }));
    expect(did.confirm).toHaveBeenCalledOnce();
    expect([wallet.signed.length, wallet.sent.length]).toEqual([0, 0]);
  });

  it.each([
    ["another price", { price: MANA(4) }],
    ["another date", { expiresAt: LISTED_UNTIL - 1000 }],
  ])("should hand nothing over when its list shows %s than was signed", async (_, over) => {
    const wallet = account();
    mount(wallet, [nfts(parcel(wallet)), book(rowOf(wallet, over)), reads(await signedListing(wallet))]);
    expect(await blocked()).toHaveTextContent("We couldn't match the listing of Parcel 12,-4 to the one shown here, so nothing was sent. Open it again to see how it is now.");
    expect(handed()).toBeUndefined();
  });

  it("should take down a listing priced in dollars, at the price it was signed for", async () => {
    const wallet = account();
    const trade = await signedInDollars(wallet);
    // The Shop's token still names 5 MANA.
    mount(wallet, [nfts(parcel(wallet)), book(rowOf(wallet, IN_DOLLARS)), reads(trade)]);
    const dialog = await confirm();
    expect(dialog.getByText("$12.50")).toBeInTheDocument();
    expect(dialog.queryByText("5")).toBeNull();
    expect(dialog.queryByText("12.5")).toBeNull();
    expect(dialog.getByTestId("shop-remove-in-usd")).toHaveTextContent(RATE);
    expect(dialog.getByTestId("shop-remove-in-usd").querySelector("[data-network]")).toHaveAttribute("data-network", "ethereum");
    fireEvent.click(dialog.getByRole("button", { name: "Remove listing" }));
    expect(did.confirm).toHaveBeenCalledOnce();
    expect(handed()!.action.args.trade.signature).toBe(trade.signature);
  });

  it("should say how a listing in dollars is paid only while that one is chosen", async () => {
    const wallet = account();
    const [inMana, inDollars] = [await signedListing(wallet), await signedInDollars(wallet, { id: "old-2" })];
    const other: FakeRoute = { method: "GET", path: /^\/v1\/trades\/old-2$/, reply: () => ({ body: { ok: true, data: inDollars } }) };
    mount(wallet, [nfts(parcel(wallet)), book(rowOf(wallet), rowOf(wallet, { id: "order-2", tradeId: "old-2", ...IN_DOLLARS })), reads(inMana), other]);
    const dialog = await confirm();
    expect(await dialog.findByText("$12.50")).toBeInTheDocument();
    expect(dialog.queryByTestId("shop-remove-in-usd")).toBeNull();
    fireEvent.click(dialog.getAllByRole("radio")[1]!);
    expect(await dialog.findByTestId("shop-remove-in-usd")).toHaveTextContent(RATE);
    // Its row in the list, and the item's card.
    expect(dialog.getAllByText("$12.50")).toHaveLength(2);
    expect(handed()!.action.args.trade.signature).toBe(inDollars.signature);
    fireEvent.click(dialog.getAllByRole("radio")[0]!);
    await waitFor(() => expect(handed()!.action.args.trade.signature).toBe(inMana.signature));
    expect(dialog.queryByTestId("shop-remove-in-usd")).toBeNull();
  });

  it.each([
    ["was signed for another amount", async (wallet: FakeWallet) => reads(await signedInDollars(wallet)), "We couldn't match the listing of Parcel 12,-4"],
    ["can't be read", async (): Promise<FakeRoute> => ({ method: "GET", path: /^\/v1\/trades\/old-1$/, reply: () => ({ status: 503, body: { error: "down" } }) }), "We couldn't verify your active listings."],
  ])("should show no price and hand nothing over when the listing %s", async (_, trade, text) => {
    const wallet = account();
    mount(wallet, [nfts(parcel(wallet)), book(rowOf(wallet, { price: MANA(13) })), await trade(wallet)]);
    expect(await blocked()).toHaveTextContent(text);
    expect(within(await blocked()).getByText("Price unavailable")).toBeInTheDocument();
    expect(handed()).toBeUndefined();
  });

  it("should show no price when its list can't be read", async () => {
    const wallet = account();
    const list: FakeRoute = { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ status: 503, body: { error: "down" } }) };
    mount(wallet, [nfts(parcel(wallet)), list, reads(await signedListing(wallet))]);
    expect(await blocked()).toHaveTextContent("We couldn't verify your active listings.");
    expect(within(await blocked()).getByText("Price unavailable")).toBeInTheDocument();
    expect(handed()).toBeUndefined();
  });

  it("should hand nothing over for a trade somebody else signed", async () => {
    const wallet = account();
    const other = await signedListing(fakeWallet({ key: `0x${"22".repeat(32)}` }));
    mount(wallet, [nfts(parcel(wallet)), book(rowOf(wallet)), reads({ ...other, signer: wallet.address } as Trade)]);
    expect(await blocked()).toHaveTextContent("We couldn't match the listing");
    expect(handed()).toBeUndefined();
  });

  it("should not be confirmed under another sign-in than the one it was read with: it is read again", async () => {
    const wallet = account();
    mount(wallet, [nfts(parcel(wallet)), book(rowOf(wallet)), reads(await signedListing(wallet))]);
    const press = (await confirm()).getByRole("button", { name: "Remove listing" });
    setThirdwebSession({ token: "example-session-2", address: wallet.address });
    fireEvent.click(press);
    expect(did.confirm).not.toHaveBeenCalled();
    fireEvent.click((await confirm()).getByRole("button", { name: "Remove listing" }));
    expect(did.confirm).toHaveBeenCalledOnce();
  });

  it("should not go on without the ETH for its fee", async () => {
    show({ funds: { mana: { needed: 0n, balance: 0n }, eth: { ...ETH, balance: 0n } } });
    const wallet = account();
    mount(wallet, [nfts(parcel(wallet)), book(rowOf(wallet)), reads(await signedListing(wallet))]);
    const dialog = await confirm();
    expect(dialog.getByRole("button", { name: "Remove listing" })).toBeDisabled();
    expect(dialog.queryByTestId("shop-remove-fee")).toBeNull();
    expect(dialog.queryByText(/MANA on Ethereum/)).toBeNull();
  });

  it("should send only the listing chosen when it has several", async () => {
    const wallet = account();
    const [first, second] = [await signedListing(wallet), await signedListing(wallet, { id: "old-2" })];
    const other: FakeRoute = { method: "GET", path: /^\/v1\/trades\/old-2$/, reply: () => ({ body: { ok: true, data: second } }) };
    mount(wallet, [nfts(parcel(wallet)), book(rowOf(wallet), rowOf(wallet, { id: "order-2", tradeId: "old-2" })), reads(first), other]);
    const dialog = await confirm();
    expect(dialog.getByRole("note")).toHaveTextContent("Only the selected listing will be removed. Other listings will stay active.");
    expect(handed()).toBeUndefined();
    expect(dialog.getByRole("button", { name: "Remove listing" })).toBeDisabled();
    fireEvent.click(dialog.getAllByRole("radio")[1]!);
    await waitFor(() => expect(handed()).toBeDefined());
    expect(handed()!.action.args.trade.signature).toBe(second.signature);
    expect(second.signature).not.toBe(first.signature);
  });

  /** Two signed listings of the parcel, the second at 7 MANA; the Shop's token names the first. */
  async function two(wallet: FakeWallet) {
    const [first, made] = [await signedListing(wallet), await createManaListing({ review: reviewAttempt(), provider: Object.assign(wallet, { chainId: 1 }), nft: { contractAddress: BOOK.land, tokenId: ID, chainId: CHAIN.ETHEREUM }, priceWei: 7n * 10n ** 18n, expiresAtMs: LISTED_UNTIL })];
    const second = { ...made, id: "old-2", contract: MARKET } as Trade;
    const rows = [rowOf(wallet), rowOf(wallet, { id: "order-2", tradeId: "old-2", price: MANA(7) })];
    const trades: FakeRoute[] = [reads(first), { method: "GET", path: /^\/v1\/trades\/old-2$/, reply: () => ({ body: { ok: true, data: second } }) }];
    return { first, second, rows, trades };
  }

  it.each([
    ["failed", { kind: "failed", reason: "rejected", steps: [{ step: "unlist", state: "waiting" }] }],
    ["was lost", { kind: "unconfirmed" }],
  ])("should send the listing chosen now, not the one whose removal %s before", async (_, ended) => {
    const wallet = account();
    const { first, second, rows, trades } = await two(wallet);
    const view = mount(wallet, [nfts(parcel(wallet)), book(...rows), ...trades]);
    fireEvent.click((await confirm()).getAllByRole("radio")[0]!);
    await waitFor(() => expect(handed()?.action.args.trade.signature).toBe(first.signature));
    show({ send: ended, review: null });
    view.setHost({});
    await waitFor(() => expect(screen.queryByTestId("shop-remove-confirm")).toBeNull());
    // Reviewed again: nothing is under way.
    show();
    view.setHost({ provider: () => wallet });
    fireEvent.click((await confirm()).getAllByRole("radio")[1]!);
    await waitFor(() => expect(handed()!.action.args.trade.signature).toBe(second.signature));
    fireEvent.click((await confirm()).getByRole("button", { name: "Remove listing" }));
    expect(did.confirm).toHaveBeenCalledOnce();
    expect(handed()!.action.args.trade.signature).toBe(second.signature);
  });

  it("should show the price of the listing it removes while the Shop still names one already removed", async () => {
    const wallet = account();
    const { rows, trades } = await two(wallet);
    mount(wallet, [nfts(parcel(wallet)), book(rows[1]!), ...trades]);
    const dialog = await confirm();
    expect(dialog.getByText("7")).toBeInTheDocument();
    expect(dialog.queryByText("5")).toBeNull();
  });

  it.each([
    ["read the fee again when an order of ETH ends before it is sent", false],
    ["keep saying it was removed when an order of ETH ends after it", true],
  ])("should %s", async (_, removed) => {
    const wallet = account();
    writePendingManaOrder(wallet.address, { orderId: "e-1", network: "ethereum", startedAt: Date.now() - 1_000, hint: null }, "ETH");
    const view = mount(wallet, [nfts(parcel(wallet)), book(rowOf(wallet)), reads(await signedListing(wallet))]);
    await confirm();
    if (removed) {
      show({ done: { kind: "unlisted", steps: [] } });
      view.setHost({});
      await screen.findByTestId("shop-remove-done");
    }
    did.refresh.mockClear();
    act(() => clearPendingManaOrder(wallet.address, "e-1", "ETH"));
    expect(did.refresh).toHaveBeenCalledTimes(removed ? 0 : 1);
  });

  it("should not take the place of a wallet's removal under way when the account changes to this one", async () => {
    Object.defineProperty(navigator, "locks", { value: createFakeLocks(), configurable: true });
    const plain = fakeWallet({ chainId: 1, key: `0x${"7".repeat(64)}` });
    const trade = await signedListing(plain);
    let asked = false;
    const ask = plain.request.bind(plain);
    plain.request = async (request: { method: string; params?: unknown }) => {
      if (request.method === "eth_sendTransaction") await new Promise<void>(() => (asked = true));
      return ask(request as never);
    };
    const view = mountShop({ path: PAGE, who: "web3", wallet: plain, routes: [nfts(parcel(plain)), book(rowOf(plain)), reads(trade)] });
    fireEvent.click((await confirm()).getByRole("button", { name: "Remove listing" }));
    await waitFor(() => expect(asked).toBe(true));
    const { address } = account();
    view.setHost({ identity: testIdentity(address, 365 * 86_400_000), walletKind: "managed" });
    expect(screen.getByRole("progressbar")).toBeInTheDocument();
    expect(screen.queryByTestId("shop-remove-blocked")).toBeNull();
  });

  it("should not call the token off sale while another listing of it is live", async () => {
    const wallet = account();
    const { rows, trades } = await two(wallet);
    let listed = rows;
    const orders: FakeRoute = { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: listed, total: listed.length } }) };
    const patched = vi.spyOn(manageCache, "patchManageCaches");
    const view = mount(wallet, [nfts(parcel(wallet)), orders, ...trades]);
    fireEvent.click((await confirm()).getAllByRole("radio")[0]!);
    await waitFor(() => expect(handed()).toBeDefined());
    show({ send: { kind: "sending", steps: [{ step: "unlist", state: "waiting" }] }, mustStayOpen: true });
    view.setHost({});
    await screen.findByRole("dialog", { name: "Removing your listing" });
    // The list is read again meanwhile, and shows only the other one.
    listed = rows.slice(1);
    await rereadListings(view);
    show({ done: { kind: "unlisted", steps: [] } });
    view.setHost({ provider: () => wallet });
    await screen.findByTestId("shop-remove-done");
    expect(view.client.getQueryData(["cancelled-listings"])).toEqual(["old-1"]);
    expect(patched).not.toHaveBeenCalled();
    patched.mockRestore();
  });

  it("should say that somebody else's token isn't the account's to take off sale", async () => {
    const wallet = account();
    const row = parcel(wallet);
    row.nft.owner = BOOK.reseller;
    mount(wallet, [nfts(row), book(rowOf(wallet)), reads(await signedListing(wallet))]);
    expect(await blocked()).toHaveTextContent("You don't own Parcel 12,-4, so you can't remove its listing.");
    expect(handed()).toBeUndefined();
  });

  describe("and it is an older one", () => {
    const REMOVAL = { name: "removeOrder", args: { marketplace: OLDER.toLowerCase(), token: { contract: BOOK.land.toLowerCase(), tokenId: BigInt(ID) }, order: ORDER.toLowerCase() } };

    it("should show its price, the fee and the free way out, and send its removal once confirmed", async () => {
      const wallet = account();
      mount(wallet, [nfts(parcelOfOlder(wallet)), book(older(wallet))]);
      const dialog = await confirm();
      expect(dialog.getByText("5")).toBeInTheDocument();
      expect(dialog.getByTestId("shop-remove-fee")).toHaveTextContent("Network feeabout 0.0001 ETH · up to 0.0002 ETH");
      expect(dialog.getByTestId("shop-remove-expires")).toHaveTextContent(/the listing ends by itself on .*2099, at no cost\./);
      expect(handed()).toMatchObject({ kind: "action", chainId: 1, item: { name: "Parcel 12,-4" }, action: { ...REMOVAL, args: { ...REMOVAL.args, seller: wallet.address.toLowerCase() } } });
      fireEvent.click(dialog.getByRole("button", { name: "Remove listing" }));
      expect(did.confirm).toHaveBeenCalledOnce();
      expect([wallet.signed.length, wallet.sent.length]).toEqual([0, 0]);
    });

    it.each<[string, () => unknown]>([
      ["another price", () => (kept[3] = 4n * 10n ** 18n)],
      ["another listing", () => (kept[0] = `0x${"8b".repeat(32)}`)],
      ["somebody else's", () => (kept[1] = BOOK.reseller)],
    ])("should hand nothing over when the marketplace holds %s", async (_, change) => {
      const wallet = account();
      const row = older(wallet);
      change();
      mount(wallet, [nfts(parcelOfOlder(wallet)), book(row)]);
      expect(await blocked()).toHaveTextContent("We couldn't match the listing of Parcel 12,-4 to the one shown here, so nothing was sent.");
      expect(handed()).toBeUndefined();
    });

    it.each([
      ["say that it was removed, and take the token off sale", false],
      ["say that another one was removed instead, and leave this one as it was", true],
    ])("should %s", async (_, another) => {
      const wallet = account();
      const patched = vi.spyOn(manageCache, "patchManageCaches");
      const view = mount(wallet, [nfts(parcelOfOlder(wallet)), book(older(wallet))]);
      fireEvent.click((await confirm()).getByRole("button", { name: "Remove listing" }));
      show({ done: { kind: "unlisted", steps: [], ...(another ? { another: true } : {}) } });
      view.setHost({});
      if (another) {
        expect(await screen.findByTestId("shop-remove-another")).toHaveTextContent("Another listing of Parcel 12,-4 was removed instead of this one. Check My items to see if it's still for sale.");
        expect(screen.queryByText("Listing removed!")).toBeNull();
      } else expect(await screen.findByTestId("shop-remove-done")).toHaveTextContent("Nobody can buy Parcel 12,-4 from that listing anymore.");
      expect(view.client.getQueryData(["cancelled-listings"]) ?? []).toEqual(another ? [] : [ORDER]);
      expect(patched).toHaveBeenCalledTimes(another ? 0 : 1);
      patched.mockRestore();
    });

    // Opened again after a reload, with the marketplace already without it and the Shop still listing it.
    const sent = (wallet: FakeWallet, over: object) => {
      kept = [`0x${"00".repeat(32)}`, `0x${"00".repeat(20)}`, `0x${"00".repeat(20)}`, 0n, 0n];
      const record = { purchase: `1:action:removeOrder:${BOOK.land.toLowerCase()}:${ID}:${ORDER.toLowerCase()}`, step: "buy", attempt: "0f", hash: `0x${"cd".repeat(32)}`, nonce: 4, maxFee: "1", sentAt: Date.now(), ...over };
      localStorage.setItem(`dcl:shop:eth-sends:v1:${wallet.address.toLowerCase()}`, JSON.stringify([record]));
    };
    it.each<[string, object]>([
      ["still on its way", {}],
      ["mined", { outcome: "success", settledAt: Date.now(), block: "90", removed: ORDER.toLowerCase() }],
    ])("should follow the removal it sent before, %s, and send nothing again", async (_, over) => {
      const wallet = account();
      const row = older(wallet);
      sent(wallet, over);
      show({ review: null, funds: "checking", busy: true });
      const view = mount(wallet, [nfts(parcelOfOlder(wallet)), book(row)]);
      await waitFor(() => expect(handed()?.action).toMatchObject(REMOVAL));
      expect(screen.getByText("Checking active listings…")).toBeInTheDocument();
      expect(screen.queryByTestId("shop-remove-confirm")).toBeNull();
      show({ done: { kind: "unlisted", steps: [] } });
      view.setHost({});
      expect(await screen.findByTestId("shop-remove-done")).toHaveTextContent("Nobody can buy Parcel 12,-4 from that listing anymore.");
      expect(did.confirm).not.toHaveBeenCalled();
    });

    it("should offer to read again how the removal it sent before ended, when that read gets no answer", async () => {
      const wallet = account();
      const row = older(wallet);
      sent(wallet, { outcome: "success", settledAt: 1, block: "90" });
      show({ review: null });
      const view = mount(wallet, [nfts(parcelOfOlder(wallet)), book(row)]);
      expect(await blocked()).toHaveTextContent("We couldn't verify your active listings.");
      const reads = did.refresh.mock.calls.length;
      fireEvent.click(within(await blocked()).getByRole("button", { name: "Try again" }));
      expect(did.refresh).toHaveBeenCalledTimes(reads + 1);
      show({ review: null, funds: "checking", busy: true });
      view.setHost({});
      expect(await screen.findByText("Checking active listings…")).toBeInTheDocument();
      expect(screen.queryByTestId("shop-remove-blocked")).toBeNull();
    });

    it.each<[string, object]>([
      ["failed", { outcome: "reverted", settledAt: Date.now(), block: "90" }],
      ["was of another listing", { purchase: `1:action:removeOrder:${BOOK.land.toLowerCase()}:${ID}:0x${"8b".repeat(32)}` }],
    ])("should not follow a removal that %s", async (_, over) => {
      const wallet = account();
      const row = older(wallet);
      sent(wallet, over);
      mount(wallet, [nfts(parcelOfOlder(wallet)), book(row)]);
      expect(await blocked()).toHaveTextContent("We couldn't match the listing of Parcel 12,-4 to the one shown here, so nothing was sent.");
      expect(handed()).toBeUndefined();
    });

    it("should not offer to confirm it when the purchase reads the listing as still there", async () => {
      const wallet = account();
      const row = older(wallet);
      sent(wallet, {});
      mount(wallet, [nfts(parcelOfOlder(wallet)), book(row)]);
      await waitFor(() => expect(handed()?.action).toMatchObject(REMOVAL));
      expect(await blocked()).toHaveTextContent("We couldn't match the listing of Parcel 12,-4 to the one shown here, so nothing was sent.");
    });

    it("should send the one chosen when it also has a signed one", async () => {
      const wallet = account();
      const trade = await signedListing(wallet);
      mount(wallet, [nfts(parcel(wallet)), book(rowOf(wallet), older(wallet)), reads(trade)]);
      const dialog = await confirm();
      fireEvent.click(dialog.getAllByRole("radio")[1]!);
      await waitFor(() => expect(handed()?.action).toMatchObject(REMOVAL));
      fireEvent.click(dialog.getAllByRole("radio")[0]!);
      await waitFor(() => expect(handed()?.action).toMatchObject({ name: "unlist" }));
    });
  });

  it.each([
    ["it signed", false],
    ["of an older kind", true],
  ])("should take down a NAME's listing too, one %s", async (_, isOlder) => {
    const wallet = account();
    const contract = landNetwork(CHAIN.ETHEREUM).nameRegistrar;
    const row = nftRow({ tokenId: ID, name: "pepin", category: "ens", contract, owner: wallet.address, onSale: { price: MANA(5), tradeId: "old-1" } });
    row.order!.expiresAt = LISTED_UNTIL;
    if (isOlder) Object.assign(row.order!, { id: ORDER, tradeId: null, marketplaceAddress: OLDER });
    kept = [ORDER.toLowerCase(), wallet.address, contract, 5n * 10n ** 18n, BigInt(LISTED_UNTIL / 1000)];
    const signed = await createManaListing({ review: reviewAttempt(), provider: Object.assign(wallet, { chainId: 1 }), nft: { contractAddress: contract, tokenId: ID, chainId: CHAIN.ETHEREUM }, priceWei: 5n * 10n ** 18n, expiresAtMs: LISTED_UNTIL });
    wallet.signed.length = 0;
    mount(wallet, [nfts(row), book({ ...row.order!, ...(isOlder ? {} : { marketplaceAddress: MARKET }) }), reads({ ...signed, id: "old-1", contract: MARKET } as Trade)], `/shop/token/${contract}/${ID}/cancel`);
    const dialog = await confirm();
    expect(dialog.getByText("5")).toBeInTheDocument();
    expect(handed()).toMatchObject({ kind: "action", chainId: 1, action: { name: isOlder ? "removeOrder" : "unlist", args: { token: { contract: contract.toLowerCase(), tokenId: BigInt(ID) } } } });
    fireEvent.click(dialog.getByRole("button", { name: "Remove listing" }));
    expect(did.confirm).toHaveBeenCalledOnce();
    expect([wallet.signed.length, wallet.sent.length]).toEqual([0, 0]);
  });

  it("should say it isn't available once the switch goes off, in the dialog it had open", async () => {
    const wallet = account();
    const view = mount(wallet, [nfts(parcel(wallet)), book(rowOf(wallet)), reads(await signedListing(wallet))]);
    await confirm();
    act(() => primeRemoteFlags({ [FLAG]: false }));
    expect(await blocked()).toHaveTextContent("Removing listings from this account isn't available right now.");
    expect(view.router.state.location.pathname).toBe(PAGE);
  });

  it("should send it to the overview when the switch was never on", async () => {
    primeRemoteFlags({ [FLAG]: false });
    const wallet = account();
    const view = mount(wallet, [nfts(parcel(wallet)), book(rowOf(wallet))]);
    expect(await screen.findByText("the overview")).toBeInTheDocument();
    expect(view.router.state.location.pathname).toBe("/shop/overview");
  });

  it("should keep showing the removal it sent once the switch goes off", async () => {
    const wallet = account();
    const view = mount(wallet, [nfts(parcel(wallet)), book(rowOf(wallet)), reads(await signedListing(wallet))]);
    await confirm();
    show({ send: { kind: "sending", steps: [{ step: "unlist", state: "waiting" }] }, mustStayOpen: true });
    act(() => primeRemoteFlags({ [FLAG]: false }));
    view.setHost({});
    expect(await screen.findByRole("dialog", { name: "Removing your listing" })).toBeInTheDocument();
  });

  it("should keep to the removal it sent while its list no longer shows it, and end with it removed", async () => {
    const wallet = account();
    let listed = true;
    const orders: FakeRoute = { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: listed ? [rowOf(wallet)] : [], total: listed ? 1 : 0 } }) };
    const view = mount(wallet, [nfts(parcel(wallet)), orders, reads(await signedListing(wallet))]);
    await confirm();
    const sent = handed();
    show({ send: { kind: "sending", steps: [{ step: "unlist", state: "waiting" }] }, mustStayOpen: true });
    view.setHost({});
    expect(await screen.findByRole("dialog", { name: "Removing your listing" })).toBeInTheDocument();
    listed = false;
    await rereadListings(view);
    expect(screen.getByRole("dialog", { name: "Removing your listing" })).toBeInTheDocument();
    expect(handed()).toBe(sent);
    show({ done: { kind: "unlisted", steps: [] }, txUrl: "https://example.com/tx" });
    view.setHost({});
    const done = await screen.findByTestId("shop-remove-done");
    expect(done).toHaveTextContent("Nobody can buy Parcel 12,-4 from that listing anymore. It can still show in the Shop for a few minutes.");
    expect(view.client.getQueryData(["cancelled-listings"])).toEqual(["old-1"]);
  });
});
