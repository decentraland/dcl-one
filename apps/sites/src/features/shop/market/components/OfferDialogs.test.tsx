// @vitest-environment jsdom
// How accepting an offer and cancelling one of one's own end, each with what can be done next.
import "../../test-setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { decodeFunctionData, type Hex } from "viem";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ShopWalletHost } from "@dcl/one-ui/apps/shop/session";
import { ShopWalletProvider } from "@dcl/one-ui/apps/shop/wallet-account";
import { setShopClient } from "@shop/api/document-client";
import { toMyAsset, type Bid } from "@shop/market/lib/api";
import { COLLECTION_V2_ABI, ERC20_ABI, ERC721_ABI, LEGACY_BID, latestOffChainMarketplace, manaToken, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { CHAIN } from "@shop/model/chain";
import { reviewAttempt } from "@shop/model/review";
import { BOOK } from "@shop/payment/fixtures";
import { LEGACY_BID_ROW, MANA, nftRow, RECEIVED_BIDS } from "../fixtures";
import { createBidTrade, type Trade } from "../lib/trades";
import { resetCancelledOffersForTests } from "../store/cancelledOffers";
import { fakeChain, fakeShop, fakeWallet, noWait } from "../testing";
import { AcceptOfferDialog } from "./AcceptOfferDialog";
import { CancelOfferDialog } from "./CancelOfferDialog";

const MARKET = latestOffChainMarketplace(CHAIN.POLYGON).address;
const all = { has: () => true } as unknown as Set<string>;
const refused = () => new Response(JSON.stringify({ ok: false, message: "no", error: "quota_reached", not_sent: true }), { status: 429 });
const took = () => new Response(JSON.stringify({ ok: true, txHash: `0x${"e".repeat(64)}` }));
const LOST: [string, () => Response | Promise<Response>][] = [
  ["no answer", () => Promise.reject(new TypeError("Failed to fetch"))],
  ["a refusal that may have landed", () => new Response(JSON.stringify({ ok: false, error: "relay_unknown", message: "User rejected the request." }), { status: 409 })],
];

let restoreChain: (() => void) | null = null;
let relay: () => Response | Promise<Response>;
let posts = 0;
let approved = true;
const originalFetch = globalThis.fetch;

function setChain(over: Partial<Parameters<typeof fakeChain>[0]> = {}) {
  restoreChain?.();
  restoreChain = fakeChain({
    contracts: {
      [MARKET]: { abi: MARKETPLACE_ABI, answer: () => 0n },
      [BOOK.collection]: { abi: [...ERC721_ABI, ...COLLECTION_V2_ABI], answer: (fn) => (fn === "isApprovedForAll" ? approved : 0n) },
      [manaToken(CHAIN.POLYGON).address]: { abi: [...ERC20_ABI, ...COLLECTION_V2_ABI], answer: () => 0n },
    },
    ...over,
  });
}

beforeEach(() => {
  [relay, posts, approved] = [took, 0, true];
  // The profiles of the dialog are asked through fetch too.
  globalThis.fetch = (async (url: string) => {
    if (!String(url).endsWith("/transactions")) return new Response("{}", { status: 404 });
    posts++;
    return relay();
  }) as typeof fetch;
  setChain();
});
afterEach(() => {
  restoreChain?.();
  restoreChain = null;
  globalThis.fetch = originalFetch;
  setShopClient(null);
  resetCancelledOffersForTests();
});

const bidderWallet = () => fakeWallet({ key: `0x${"7".repeat(64)}` });
/** A signed offer of `bidder`'s for token 105312, and its trade as the server has it (`over`). */
async function signedOffer(bidder: ReturnType<typeof fakeWallet>, over: Partial<Trade> | null = {}): Promise<Bid> {
  const trade = await createBidTrade({ provider: bidder, review: reviewAttempt(), asset: { contractAddress: BOOK.collection, chainId: CHAIN.POLYGON, tokenId: "105312" }, priceWei: 8n * 10n ** 18n, expiresAtMs: Date.now() + 86_400_000 });
  bidder.signed.length = 0;
  const stored = { ...trade, id: "t-1", contract: MARKET, ...over };
  setShopClient(fakeShop([{ method: "GET", path: /^\/v1\/trades\/t-1$/, reply: () => (over === null ? { status: 404, body: { ok: false, message: "not found" } } : { body: { ok: true, data: stored } }) }], { signer: bidder.address }).client);
  return { ...RECEIVED_BIDS[0]!, id: "b-1", tradeId: "t-1", tradeContractAddress: MARKET, bidder: bidder.address, price: MANA(8), contractAddress: BOOK.collection, tokenId: "105312", chainId: CHAIN.POLYGON, expiresAt: Date.now() + 86_400_000, fingerprint: "0x" };
}

function mount(wallet: ReturnType<typeof fakeWallet>, dialog: React.ReactNode, walletKind: "web3" | "managed" = "web3") {
  const host = (signer: string): ShopWalletHost => ({
    identity: { signer, ephemeral: { address: "0x0000000000000000000000000000000000000001", privateKey: `0x${"11".repeat(32)}` }, expiration: new Date(Date.now() + 3_600_000).toISOString(), authChain: [] },
    walletKind,
    provider: () => wallet,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = (signer: string) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ShopWalletProvider host={host(signer)}>{dialog}</ShopWalletProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const { rerender } = render(page(wallet.address));
  return { signInAs: (signer: string) => rerender(page(signer)) };
}
const buttons = () => within(screen.getByRole("dialog")).getAllByRole("button").map((button) => button.textContent || button.getAttribute("aria-label"));

describe("AcceptOfferDialog", () => {
  async function review(over: Partial<Trade> | null = {}, wallet = fakeWallet()) {
    const bid = await signedOffer(bidderWallet(), over);
    const row = nftRow({ tokenId: "105312", itemId: "7", name: "Neon Jacket", owner: wallet.address });
    const [onAccepted, onClose] = [vi.fn(), vi.fn()];
    const page = mount(wallet, <AcceptOfferDialog token={{ ...toMyAsset(row), owner: wallet.address }} bid={bid} onAccepted={onAccepted} onClose={onClose} wait={noWait} />);
    return { wallet, onAccepted, onClose, ...page };
  }
  const accept = async () => fireEvent.click(await screen.findByRole("button", { name: "Accept 8 MANA" }));

  it("should ask the wallet once the price and the address were seen, and say that it's done", async () => {
    const { wallet, onAccepted } = await review();
    expect(await screen.findByTestId("shop-accept-price")).toHaveTextContent("8 MANA");
    expect(screen.getByTestId("shop-accept-bidder")).toHaveTextContent(bidderWallet().address);
    await accept();
    expect(await screen.findByTestId("shop-accept-done")).toHaveTextContent("Neon Jacket is on its way to");
    expect(decodeFunctionData({ abi: MARKETPLACE_ABI, data: wallet.sent[0]!.data as Hex }).functionName).toBe("accept");
    expect([wallet.sent.length, onAccepted.mock.calls.length]).toEqual([1, 1]);
  });

  it.each<[string, Error, string]>([
    ["the owner declines", Object.assign(new Error("User rejected the request."), { code: 4001 }), "The offer wasn't accepted. You cancelled the request in your wallet."],
    ["there is no POL for the fee", Object.assign(new Error("insufficient funds for gas * price + value"), { code: -32000 }), "The offer wasn't accepted. You don't have enough POL for the network fee."],
  ])("should offer another try when %s", async (_when, error, says) => {
    const { wallet, onAccepted } = await review();
    wallet.failNext("eth_sendTransaction", error);
    await accept();
    expect(await screen.findByRole("alert")).toHaveTextContent(says);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await accept();
    expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
    expect(onAccepted).toHaveBeenCalledOnce();
  });

  it.each<[string, Error]>([
    ["is lost", new Error("The message port closed before a response was received.")],
    ["is that it disconnected", Object.assign(new Error("Disconnected"), { code: 4900 })],
  ])("should never offer to send it again when the wallet's answer %s, whoever signs in meanwhile", async (_what, error) => {
    const { wallet, onAccepted, signInAs } = await review();
    wallet.failNext("eth_sendTransaction", error);
    await accept();
    expect(await screen.findByTestId("shop-accept-unknown")).toHaveTextContent("We couldn't tell whether the offer for Neon Jacket was accepted.");
    signInAs(BOOK.reseller);
    signInAs(wallet.address);
    expect(screen.getByTestId("shop-accept-unknown")).toBeInTheDocument();
    expect(buttons()).toEqual(["Close", "Close"]);
    expect(onAccepted).not.toHaveBeenCalled();
  });

  it("should say where to check when the network rejects it: the item may have moved from another tab", async () => {
    setChain({ reverted: all });
    const { onAccepted } = await review();
    await accept();
    expect(await screen.findByRole("alert")).toHaveTextContent("Check that Neon Jacket is still in your items before you try again.");
    expect(onAccepted).not.toHaveBeenCalled();
  });

  it("should show the transaction of one that is still confirming, and not send it again", async () => {
    setChain({ pending: all });
    const { wallet } = await review();
    await accept();
    const pending = await screen.findByTestId("shop-accept-pending");
    expect(pending).toHaveTextContent("You accepted the offer for Neon Jacket, and Polygon hasn't confirmed it yet.");
    expect(within(pending).getByRole("link", { name: /View transaction/ })).toBeInTheDocument();
    expect(buttons()).toEqual(["Close", "Close"]);
    expect(wallet.sent).toHaveLength(1);
  });

  describe("when its marketplace has no permission yet", () => {
    beforeEach(() => void (approved = false));

    it("should ask for it first, with no fee, and then accept", async () => {
      const { wallet } = await review();
      await accept();
      expect(await screen.findByTestId("shop-accept-done")).toBeInTheDocument();
      expect([posts, wallet.sent.length]).toEqual([1, 1]);
    });

    it.each(LOST)("should stop after %s from the relay, with nothing accepted", async (_what, answer) => {
      relay = answer;
      const { wallet } = await review();
      await accept();
      expect(await screen.findByTestId("shop-accept-unknown")).toHaveTextContent("We couldn't tell whether the Marketplace's permission went out, so the offer wasn't accepted.");
      expect(buttons()).toEqual(["Close", "Close"]);
      expect([posts, wallet.sent.length]).toEqual([1, 0]);
    });

    it("should read a decline of the acceptance as one, after the permission went through", async () => {
      const { wallet } = await review();
      wallet.failNext("eth_sendTransaction", Object.assign(new Error("User rejected the request."), { code: 4001 }));
      await accept();
      expect(await screen.findByRole("alert")).toHaveTextContent("You cancelled the request in your wallet.");
      expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
    });
  });

  it.each<[string, Partial<Trade> | null, string]>([
    ["is gone", null, "This offer isn't open any more, so nothing was sent."],
    ["is another one", { id: "t-2" }, "This offer isn't the one you confirmed, so nothing was sent."],
    ["is on another chain", { chainId: CHAIN.ETHEREUM, contract: latestOffChainMarketplace(CHAIN.ETHEREUM).address }, "This offer isn't the one you confirmed, so nothing was sent."],
  ])("should send nothing, and offer no retry, when the offer %s", async (_what, over, says) => {
    const { wallet } = await review(over);
    await accept();
    expect(await screen.findByRole("alert")).toHaveTextContent(says);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect([posts, wallet.sent.length, wallet.signed.length]).toEqual([0, 0, 0]);
  });

  it("should ask for the offer's network, and for the account that opened it", async () => {
    const wallet = fakeWallet({ chainId: CHAIN.ETHEREUM });
    const { signInAs } = await review({}, wallet);
    expect(await screen.findByTestId("shop-accept-blocked")).toHaveTextContent("Your wallet is on Ethereum. Accepting an offer runs on Polygon.");
    signInAs(BOOK.reseller);
    expect(screen.getByTestId("shop-accept-blocked")).toHaveTextContent("Open the offer again.");
    expect(buttons()).toEqual(["Close", "Close"]);
  });
});

describe("CancelOfferDialog", () => {
  const asset = { name: "Neon Jacket", category: "wearable", image: "", rarity: "epic", issuedId: "12" };
  async function review({ over = {}, managed = false, row }: { over?: Partial<Trade> | null; managed?: boolean; row?: (wallet: ReturnType<typeof fakeWallet>) => Bid } = {}) {
    const wallet = fakeWallet();
    const bid = row ? row(wallet) : await signedOffer(wallet, over);
    const onClose = vi.fn();
    mount(wallet, <CancelOfferDialog bid={bid} asset={asset} managed={managed} onClose={onClose} wait={noWait} />, managed ? "managed" : "web3");
    return { wallet, onClose };
  }
  const cancel = async () => fireEvent.click(await screen.findByRole("button", { name: "Cancel the offer" }));

  it("should cancel a signed offer on Polygon with no fee, once it was asked for", async () => {
    const { wallet, onClose } = await review();
    expect(await screen.findByTestId("shop-cancel-offer-confirm")).toHaveTextContent("Nobody can accept your offer for Neon Jacket once it's cancelled.");
    expect(screen.getByTestId("shop-cancel-offer-confirm")).not.toHaveTextContent(/network fee/);
    await cancel();
    fireEvent.click(within(await screen.findByTestId("shop-cancel-offer-done")).getByRole("button", { name: "Done" }));
    expect([posts, wallet.sent.length, onClose.mock.calls.length]).toEqual([1, 0, 1]);
  });

  it("should ask before the wallet pays, once the relay says that it sent nothing", async () => {
    relay = refused;
    const { wallet } = await review();
    await cancel();
    const pays = await screen.findByTestId("shop-cancel-offer-pays");
    expect(pays).toHaveTextContent("at no cost");
    expect(wallet.sent).toHaveLength(0);
    fireEvent.click(within(pays).getByRole("button", { name: "Pay the fee and cancel" }));
    expect(await screen.findByTestId("shop-cancel-offer-done")).toBeInTheDocument();
    expect(decodeFunctionData({ abi: MARKETPLACE_ABI, data: wallet.sent[0]!.data as Hex }).functionName).toBe("cancelSignature");
  });

  it("should never ask an email account to pay", async () => {
    relay = refused;
    const { wallet } = await review({ managed: true });
    await cancel();
    expect(await screen.findByRole("alert")).toHaveTextContent("Your offer wasn't cancelled.");
    expect(screen.queryByRole("button", { name: /fee/ })).toBeNull();
    expect(wallet.sent).toHaveLength(0);
  });

  it.each(LOST)("should offer nothing more than to close after %s from the relay", async (_what, answer) => {
    relay = answer;
    const { wallet } = await review();
    await cancel();
    expect(await screen.findByTestId("shop-cancel-offer-unknown")).toBeInTheDocument();
    expect(buttons()).toEqual(["Close", "Close"]);
    expect(wallet.sent).toHaveLength(0);
  });

  it("should not offer to pay for one that the network rejected", async () => {
    setChain({ reverted: all });
    await review();
    await cancel();
    expect(await screen.findByRole("alert")).toHaveTextContent("The network rejected it. Your offer may have been accepted or cancelled already.");
    expect(screen.queryByRole("button", { name: /fee|again/i })).toBeNull();
  });

  it.each<[string, Partial<Trade> | null]>([
    ["is gone", null],
    ["is another one", { id: "t-2" }],
    ["is a listing", { type: "public_nft_order" }],
    ["is somebody else's", { signer: BOOK.reseller }],
    ["is on another chain", { chainId: CHAIN.ETHEREUM, contract: latestOffChainMarketplace(CHAIN.ETHEREUM).address }],
    ["is for another token", { received: [{ assetType: 3, contractAddress: BOOK.collection, tokenId: "999", extra: "", beneficiary: BOOK.reseller }] }],
  ])("should cancel nothing when what the server has %s", async (_what, over) => {
    const { wallet } = await review({ over });
    await cancel();
    expect(await screen.findByRole("alert")).toHaveTextContent("nothing was sent");
    expect([posts, wallet.sent.length, wallet.signed.length]).toEqual([0, 0, 0]);
  });

  it("should say what a legacy offer costs, and send it to the Bid contract alone", async () => {
    const mine = (wallet: ReturnType<typeof fakeWallet>) => ({ ...LEGACY_BID_ROW, bidder: wallet.address });
    const { wallet } = await review({ row: mine });
    expect(await screen.findByTestId("shop-cancel-offer-confirm")).toHaveTextContent("Your wallet pays the network fee on Polygon.");
    await cancel();
    expect(await screen.findByTestId("shop-cancel-offer-done")).toBeInTheDocument();
    expect(wallet.sent.map((tx) => tx.to.toLowerCase())).toEqual([LEGACY_BID[CHAIN.POLYGON]!.address.toLowerCase()]);
  });

  it("should send nothing for a legacy offer that names another contract", async () => {
    const { wallet } = await review({ row: (w) => ({ ...LEGACY_BID_ROW, bidder: w.address, bidAddress: BOOK.creator }) });
    await cancel();
    expect(await screen.findByRole("alert")).toHaveTextContent("nothing was sent");
    expect(wallet.sent).toHaveLength(0);
  });
});
