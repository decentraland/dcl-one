// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { decodeFunctionData, toFunctionSelector, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import { resetApprovalQueueForTests } from "@web-core/approvalQueue";
import { CHAIN } from "@shop/model/chain";
import { reviewAttempt } from "@shop/model/review";
import { BOOK } from "@shop/payment/fixtures";
import { COLLECTION_V2_ABI, ERC20_ABI, ERC721_ABI, LEGACY_MARKETPLACE, latestOffChainMarketplace, MARKETPLACE_ABI, manaToken } from "@shop/market/lib/contracts";

import { managedShopProvider } from "@/data/lib/auth/shop-wallet";
import { setThirdwebSession } from "@/data/lib/auth/thirdweb";
import { MANA, nftRow } from "@/features/shop/market/fixtures";
import { createManaListing, resetPendingPermissionsForTests } from "@/features/shop/market/lib/trades";
import { fakeChain, fakeWallet, type FakeRoute, type FakeWallet } from "@/features/shop/market/testing";
import { webShopResale } from "@/features/shop/seller/lib/resaleAuthority";
import { mountShop, type Mounted } from "./market-test-harness";

const factory = vi.hoisted(() => ({ isDecentralandCollection: vi.fn(async (..._: unknown[]) => true) }));
vi.mock("@/data/lib/creators/chain/collectionFactories", () => ({ isDecentralandCollection: factory.isDecentralandCollection, trustedRpc: () => async () => "0x" }));

const FLAG = "dapps-shop-email-trading";
const MARKET = latestOffChainMarketplace(CHAIN.POLYGON).address;
const ERC721_APPROVAL = toFunctionSelector("setApprovalForAll(address,bool)");
const COLLECTION_META_TX = toFunctionSelector("executeMetaTransaction(address,bytes,bytes32,bytes32,uint8)");
const originalFetch = globalThis.fetch;
let restoreChain: (() => void) | null = null;
let relayOk = true;
let relayed: Hex[] = [];
/** Runs as the relay is handed a call, before it answers. */
let onRelay: (call: Hex) => void = () => undefined;
/** Whether the Marketplace may already move the collection's items. */
let approved = true;

/** What each call handed to the relay asks for: the collection's approval, or the Marketplace's cancellation. */
const relayedCalls = () =>
  relayed.map((call) => {
    const abi = call.startsWith(COLLECTION_META_TX) ? COLLECTION_V2_ABI : MARKETPLACE_ABI;
    const inner = decodeFunctionData({ abi, data: call }).args![1] as Hex;
    return inner.startsWith(ERC721_APPROVAL) ? "setApprovalForAll" : decodeFunctionData({ abi: MARKETPLACE_ABI, data: inner }).functionName;
  });

beforeEach(() => {
  resetPendingPermissionsForTests();
  resetApprovalQueueForTests();
  relayOk = true;
  relayed = [];
  onRelay = () => undefined;
  approved = true;
  factory.isDecentralandCollection.mockResolvedValue(true);
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/transactions")) {
      const call = (JSON.parse(String(init?.body)) as { transactionData: { params: [string, Hex] } }).transactionData.params[1];
      relayed.push(call);
      onRelay(call);
      return relayOk
        ? new Response(JSON.stringify({ ok: true, txHash: `0x${"e".repeat(64)}` }))
        : new Response(JSON.stringify({ ok: false, message: "relay down", error: "relay_disabled", not_sent: true }), { status: 503 });
    }
    throw new Error(`unexpected fetch ${String(url)}`);
  }) as typeof fetch;
  restoreChain = fakeChain({
    contracts: {
      [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
      [BOOK.collection]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "isApprovedForAll" ? approved : 0n) },
      [manaToken(CHAIN.POLYGON).address]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: () => 0n },
    },
  });
  primeRemoteFlags({ [FLAG]: true });
});

afterEach(() => {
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
  const sign = (typed: unknown, from: string) => wallet.request({ method: "eth_signTypedData_v4", params: [from, JSON.stringify(typed, (_k, v) => (typeof v === "bigint" ? v.toString() : v))] }) as Promise<string>;
  const provider = managedShopProvider(wallet.address, sign, async () => undefined, undefined, undefined, webShopResale);
  return { wallet, host: { provider: () => provider } };
}

const nfts = (row: ReturnType<typeof nftRow>): FakeRoute => ({ method: "GET", path: /^\/v1\/nfts$/, reply: () => ({ body: { data: [row], total: 1 } }) });
const book = (row?: ReturnType<typeof nftRow>): FakeRoute => ({
  method: "GET",
  path: /^\/v1\/orders$/,
  reply: () => ({ body: { data: row?.order ? [{ ...row.order, marketplaceAddress: MARKET }] : [], total: row?.order ? 1 : 0 } }),
});
const jacket = (wallet: FakeWallet, onSale = true) =>
  nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address, ...(onSale ? { onSale: { price: MANA(1), tradeId: "old-1" } } : {}) });
/** The jacket's listing at 1 MANA, signed by `wallet` for itself. */
const oldTrade = async (wallet: FakeWallet, over: object = {}): Promise<FakeRoute> => {
  const old = await createManaListing({ review: reviewAttempt(), provider: wallet, nft: { contractAddress: BOOK.collection, tokenId: "105312", chainId: CHAIN.POLYGON }, priceWei: 10n ** 18n, expiresAtMs: Date.now() + 86_400_000 });
  wallet.signed.length = 0;
  return { method: "GET", path: /^\/v1\/trades\/old-1$/, reply: () => ({ body: { ok: true, data: { ...old, id: "old-1", contract: MARKET, ...over } } }) };
};
const publish = (posted: unknown[] = []): FakeRoute => ({ method: "POST", path: /^\/v1\/trades$/, reply: ({ body }) => (posted.push(body), { status: 201, body: { ok: true, data: { ...(body as object), id: "list-1", contract: MARKET } } }) });
const signatures = (wallet: FakeWallet) => wallet.signed.map((data) => (data as { primaryType: string }).primaryType);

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

    it("should show what the permission covers, then grant it and list the item, with no fee and no wallet prompt", async () => {
      const { wallet, host } = emailAccount();
      const posted: unknown[] = [];
      mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet, false)), book(), publish(posted)] });
      const confirm = await review("3");
      await waitFor(() => expect(within(confirm).getByTestId("shop-sell-approval")).toHaveTextContent("Selling first lets it transfer all your items in this collection, and that permission stays on after the sale."));
      expect(confirm).not.toHaveTextContent(/your wallet/i);
      press(confirm);
      expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
      expect(relayedCalls()).toEqual(["setApprovalForAll"]);
      expect(signatures(wallet)).toEqual(["MetaTransaction", "Trade"]);
      expect([wallet.sent.length, posted.length]).toEqual([0, 1]);
    });

    it("should ask for nothing it didn't show, and grant it once another press follows what it now shows", async () => {
      // Read as held when the dialog opened, gone by the press.
      approved = true;
      const { wallet, host } = emailAccount();
      mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet, false)), book(), publish()] });
      const confirm = await review("3");
      await waitFor(() => expect(within(confirm).queryByTestId("shop-sell-approval")).toBeNull());
      approved = false;
      press(confirm);
      expect(await screen.findByTestId("shop-sell-approval-needed")).toHaveTextContent("The Marketplace needs your permission first. Review it and sell again.");
      expect(screen.getByTestId("shop-sell-approval")).toHaveTextContent("Selling first lets it transfer all your items");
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
    expect(await dialog().findByText("Buyers pay a resale in MANA, and it goes to your account.")).toBeInTheDocument();
    const confirm = await review("3");
    expect(within(confirm).getByTestId("shop-sell-warning")).toHaveTextContent("The current listing is taken down first, and then the new one is listed.");
    press(confirm);
    expect(await screen.findByTestId("shop-sell-done")).toBeInTheDocument();
    expect(relayedCalls()).toEqual(["cancelSignature"]);
    expect(signatures(wallet)).toEqual(["MetaTransaction", "Trade"]);
    expect(posted).toHaveLength(1);
  });

  it("should offer no fee to pay when the relay sends nothing of the cancellation, and leave the listing on sale", async () => {
    const { wallet, host } = emailAccount();
    const posted: unknown[] = [];
    relayOk = false;
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet), publish(posted)] });
    press(await review("3"));
    expect(await dialog().findByRole("alert")).toHaveTextContent("Taking the current listing down with no network fee isn't available right now. Neon Jacket is still for sale at its current price.");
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
    press(await review("3"));
    expect(await dialog().findByRole("alert")).toHaveTextContent("The step with no network fee isn't available right now. Neon Jacket is still for sale at its current price.");
    expect(dialog().getByText("We couldn't change its price.")).toBeInTheDocument();
    expect([relayedCalls(), posted.length]).toEqual([["setApprovalForAll"], 0]);
  });

  it("should take nothing down and list nothing when its listing isn't signed by it, or pays someone else", async () => {
    const { wallet, host } = emailAccount();
    const someone = fakeWallet({ key: `0x${"22".repeat(32)}` });
    const forged = await oldTrade(someone, { signer: wallet.address });
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), forged, publish()] });
    press(await review("3"));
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
    expect(await dialog().findByRole("alert")).toHaveTextContent("Selling from this account isn't available right now. Neon Jacket is still for sale at its current price.");
    expect(dialog().getByText("We couldn't change its price.")).toBeInTheDocument();
    expect(relayedCalls()).toEqual(["setApprovalForAll"]);
    expect([signatures(wallet), posted.length]).toEqual([["MetaTransaction"], 0]);
    // The dialog stays on what happened, and starts nothing new.
    expect(dialog().queryByRole("button", { name: "Try again" })).toBeNull();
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
        "We couldn't tell whether the Marketplace's permission went through, so the price of Neon Jacket wasn't changed. It's still for sale at its current price. Wait a few minutes before you try again.",
      );
      expect(relayedCalls()).toEqual(["setApprovalForAll"]);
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

  it("should block an older kind of listing, which the relay doesn't take down", async () => {
    const { wallet, host } = emailAccount();
    const row = jacket(wallet);
    row.order!.tradeId = null;
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(row), book(row)] });
    expect(await screen.findByTestId("shop-sell-blocked")).toHaveTextContent("Neon Jacket is on sale with an older kind of listing, so its price can't be changed from this account.");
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

  it("should be a web3 wallet's for anything but a Polygon collection's wearable or emote", async () => {
    const { wallet, host } = emailAccount();
    const land = nftRow({ tokenId: "105312", name: "Parcel", category: "parcel", owner: wallet.address });
    mountShop({ path: `/shop/token/${BOOK.land}/105312/sell`, who: "web2", wallet, host, routes: [nfts(land), book()] });
    expect(await screen.findByTestId("shop-sell-blocked")).toHaveTextContent("Listing an item needs a web3 wallet.");
  });
});

describe("when an email account takes its listing down on the web Shop", () => {
  const page = `/shop/token/${BOOK.collection}/105312/cancel`;
  const dialog = () => within(screen.getByTestId("shop-remove"));
  const remove = async () => fireEvent.click(within(await screen.findByTestId("shop-remove-confirm")).getByRole("button", { name: "Remove listing" }));
  let m: Mounted;

  it("should cancel it through the relay, with no fee and no wallet prompt", async () => {
    const { wallet, host } = emailAccount();
    m = mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet)] });
    await remove();
    expect(await screen.findByTestId("shop-remove-done")).toBeInTheDocument();
    expect([relayedCalls(), signatures(wallet), wallet.sent.length]).toEqual([["cancelSignature"], ["MetaTransaction"], 0]);
    expect(m.router.state.location.pathname).toBe(page);
  });

  it("should offer no fee to pay when the relay sends nothing", async () => {
    const { wallet, host } = emailAccount();
    relayOk = false;
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet)] });
    await remove();
    expect(await dialog().findByRole("alert")).toHaveTextContent("Removing it with no network fee isn't available right now. Neon Jacket is still for sale.");
    expect(screen.queryByTestId("shop-remove-pays")).toBeNull();
    expect(wallet.sent).toHaveLength(0);
  });

  it("should send it to My items, not to a wallet's activity, when it can't tell whether the listing came down", async () => {
    const { wallet, host } = emailAccount();
    onRelay = () => {
      throw new TypeError("Failed to fetch");
    };
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(jacket(wallet)), book(jacket(wallet)), await oldTrade(wallet)] });
    await remove();
    const unknown = await screen.findByTestId("shop-remove-unknown");
    expect(unknown).toHaveTextContent("We couldn't tell whether the listing of Neon Jacket was taken down. Check My items before you try again.");
    expect(unknown).not.toHaveTextContent(/wallet/i);
    expect(screen.getByTestId("shop-remove")).toHaveTextContent("Check your listing");
    expect(within(unknown).getAllByRole("button").map((b) => b.textContent)).toEqual(["Close", "Go to my items"]);
  });

  it("should cancel nothing at another price than its list shows", async () => {
    const { wallet, host } = emailAccount();
    const row = jacket(wallet);
    const listed = { ...row, order: { ...row.order!, price: MANA(2) } };
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(row), book(listed as typeof row), await oldTrade(wallet)] });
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

  it("should block an older kind of listing, which the relay doesn't take down", async () => {
    const { wallet, host } = emailAccount();
    const row = jacket(wallet);
    row.order!.tradeId = null;
    // Its list names the older Marketplace the order is on.
    const older: FakeRoute = { method: "GET", path: /^\/v1\/orders$/, reply: () => ({ body: { data: [{ ...row.order, marketplaceAddress: LEGACY_MARKETPLACE[CHAIN.POLYGON]!.address }], total: 1 } }) };
    mountShop({ path: page, who: "web2", wallet, host, routes: [nfts(row), older] });
    expect(await screen.findByTestId("shop-remove-blocked")).toHaveTextContent("Neon Jacket is on sale with an older kind of listing, so it can't be removed from this account.");
  });
});
