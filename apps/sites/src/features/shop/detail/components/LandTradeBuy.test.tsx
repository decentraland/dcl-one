// @vitest-environment jsdom
import "../../test-setup";
import { focusManager, onlineManager, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { useLocation } from "react-router";
import { beforeEach, describe, expect, it, onTestFinished, vi, type MockInstance } from "vitest";
import { reportPurchaseCompleted } from "../../market/lib/funnelEvents";

import { SHOP_QUERY_KEYS } from "@shop/checkout/lib/after-purchase";
import { createDemo, demoIdentity, DemoShell } from "../../checkout/demo";
import { ReportedTokenError } from "../../market/lib/reported";
import { ALLOWANCE_CLEARED, APPROVAL_CONFIRMED, APPROVAL_DROPPED, APPROVAL_REVERTED, APPROVAL_STILL_PENDING, RELOAD_IF_CANCELLED, SALE_DROPPED, SALE_STILL_PENDING, SellerPermissionOffError, SellerPermissionUnreadError, TxPendingError, TxRevertedError } from "../../market/lib/tx";
import { TRADE_ASSET, type Trade } from "../../market/lib/trades";
import { buyTradeWithMana, type OrderPhase } from "../../market/purchase/executeOrder";
import type { ManaWei } from "@shop/model/money";
import { landNetwork } from "@shop/land/contracts";
import { myLandKey } from "@shop/land/my-land";
import { latestOffChainMarketplace, manaToken } from "@shop/market/lib/contracts";
import { readEstateAsShown } from "@shop/land/estate";
import { evmAddress } from "@shop/model/address";
import { tokenAsset } from "@shop/model/asset";
import { READ_TIMEOUT_MS } from "@web-core/bounded";
import { BOOK } from "@shop/payment/fixtures";
import { lookAtPurchase } from "../../market/purchase/lookAtPurchase";
import { tradeSellerPermission } from "../../market/purchase/sellerPermission";
import LandTradeBuy from "./LandTradeBuy";
import { readEthereumFee, readEthereumHeld } from "../../market/ethereum/purchase";
import { learnNonce, resetSentForTests } from "@shop/market/lib/sent";
import { ReviewEndedError } from "@shop/model/review";

// The wallet's side of the trade is not under test here: it settles at once with one transaction.
vi.mock("../../market/purchase/executeOrder", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../market/purchase/executeOrder")>()),
  buyTradeWithMana: vi.fn(async () => `0x${"e".repeat(64)}`),
}));

/** What the chain says of the seller's permission: given, unless a test says otherwise. */
vi.mock("../../market/purchase/sellerPermission", async (original) => ({ ...(await original<typeof import("../../market/purchase/sellerPermission")>()), tradeSellerPermission: vi.fn() }));

/** What the network says of a purchase still confirming: nothing yet, unless a test says so. */
const readProfile = vi.hoisted(() => vi.fn());
vi.mock("@/data/lib/catalyst/initial-profile", async (original) => ({ ...(await original<object>()), readProfile }));
vi.mock("../../market/purchase/lookAtPurchase", () => ({ lookAtPurchase: vi.fn() }));
vi.mock("../../market/lib/funnelEvents", async (original) => ({ ...(await original<typeof import("../../market/lib/funnelEvents")>()), reportPurchaseCompleted: vi.fn(async () => {}), reportPurchaseStopped: vi.fn(async () => {}) }));
vi.mock("@shop/land/estate", async (original) => ({ ...(await original<typeof import("@shop/land/estate")>()), readEstateAsShown: vi.fn() }));
/** The network fee and the wallet's ETH on Ethereum: not told unless a test says otherwise, so Buy never waits on them. */
vi.mock("../../market/ethereum/purchase", async (original) => ({ ...(await original<typeof import("../../market/ethereum/purchase")>()), readEthereumFee: vi.fn(), readEthereumHeld: vi.fn(async () => null) }));
// ETH/USD as the fee row shows it: none unless a test sets it (no feed is read).
const ethUsd = vi.hoisted(() => ({ rate: null as { rate: bigint; decimals: number } | null }));
vi.mock("../../market/ethereum/usd", async (original) => ({ ...(await original<typeof import("../../market/ethereum/usd")>()), useEthUsd: () => ethUsd.rate }));
beforeEach(() => {
  vi.mocked(tradeSellerPermission).mockReset().mockResolvedValue("on");
  vi.mocked(readEthereumFee).mockReset().mockResolvedValue(null);
});

/** The page's query client, as the dialog's own page holds it. */
let pageQueries: QueryClient | null = null;
function QueryProbe() {
  pageQueries = useQueryClient();
  return null;
}

/** The selector of ERC-20's `balanceOf`. */
const BALANCE_OF = "0x70a08231";
const PRICE = 10n ** 18n;

/** A web3 buyer whose wallet holds `mana` on Polygon, enough for the price unless a test says otherwise. */
function buyerDemo(scenario: Partial<Parameters<typeof createDemo>[0]> = {}, mana = 10n ** 21n) {
  const demo = createDemo({ session: "web3", ...scenario });
  demo.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, mana);
  return demo;
}
/** The LAND on sale, as its page keys it (contract in lowercase). */
const LAND = { contractAddress: `0x${"ab".repeat(20)}`, tokenId: "77" };
/** What a listing gives: that one token. */
const sells = (token: { contractAddress: string; tokenId: string }) => [{ assetType: TRADE_ASSET.ERC721, ...token, extra: "" }];
/** A LAND listing priced in MANA on Polygon: only what the dialog reads of it. */
const trade = {
  id: "trade-1",
  type: "public_nft_order",
  contract: `0x${"4".repeat(40)}`,
  chainId: 137,
  sent: sells(LAND),
  received: [{ assetType: TRADE_ASSET.ERC20, contractAddress: manaToken(137).address, amount: PRICE.toString(), extra: "", beneficiary: BOOK.reseller }],
} as unknown as Trade;
const contract = LAND.contractAddress;
const buyer = BOOK.buyer.toLowerCase();
const SALE = `0x${"d".repeat(64)}`;

/** What the page holds when Buy is pressed: what a purchase of this LAND makes stale, and what it does not. */
const stale = {
  balance: [SHOP_QUERY_KEYS.manaBalance, buyer, 137],
  owned: ["owned-token", contract, LAND.tokenId, buyer],
  myLand: [...myLandKey(buyer, "owned")],
};
const untouched = {
  otherParcel: ["owned-token", contract, "78", buyer],
  otherToken: ["owned-token", `0x${"6".repeat(40)}`, "9", buyer],
};
/** The wallet's node knows what it sent, unless a test says otherwise. */
const known = (hash: string) => learnNonce(async () => ({ hash, from: BOOK.buyer, nonce: "0x7" }), hash);

/** It, saved in a cart before the cart stopped selling tokens. */
const SAVED = { asset: tokenAsset(137, evmAddress(LAND.contractAddress), LAND.tokenId), listing: { tradeId: "trade-1" }, display: { name: "Parcel 1,2" } };

/** The page's hook for a sale still confirming. */
let onPending = vi.fn();

/** Opens the dialog over a page holding those queries, and presses Buy. */
async function buy(land?: typeof LAND, listed = trade, { saved = false, openedBy, onClose = () => {} }: { saved?: boolean; openedBy?: string; onClose?: () => void } = {}) {
  onPending = vi.fn();
  const demo = buyerDemo();
  if (saved) demo.cart.add(SAVED);
  const page = (shown: typeof demo) => (
    <DemoShell demo={shown} path="/shop/lands">
      <QueryProbe />
      <LandTradeBuy name="Parcel 1,2" tradeId="trade-1" quoted={PRICE as ManaWei} onClose={onClose} openedBy={openedBy} loadTrade={async () => listed} land={land} onPending={onPending} watchMs={5} />
    </DemoShell>
  );
  const { rerender } = render(page(demo));
  act(() => {
    for (const key of [...Object.values(stale), ...Object.values(untouched)]) pageQueries!.setQueryData(key, key === stale.balance ? 10n ** 21n : null);
  });
  invalidations = vi.spyOn(pageQueries!, "invalidateQueries");
  // Enabled once the listing and the wallet's network are read.
  expect(screen.getByRole("dialog", { name: "Buy Item — Parcel 1,2" }).tagName).toBe("DIALOG");
  // Enabled while it still reads the balance or the seller's permission too, and a press then does nothing.
  await vi.waitFor(() => {
    expect(screen.getByTestId("order-buy")).toBeEnabled();
    expect(screen.getByTestId("order-buy")).not.toHaveAttribute("aria-busy", "true");
  });
  await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
  /** Another account signs in with the dialog open. */
  const signIn = (account: string) => rerender(page({ ...demo, host: { ...demo.host, identity: demoIdentity(account) } }));
  return { ...demo, signIn };
}

/** The page's invalidations since Buy's dialog opened over those queries. */
let invalidations: MockInstance<QueryClient["invalidateQueries"]> | null = null;
/**
 * Whether the page was told to read each key again: an invalidation whose key is a prefix of it, or that picks it. Asked, not read off the
 * cache: the dialog's own MANA balance reads the balance query, and reads it again at once, so it is never left invalidated.
 */
const invalidated = (keys: Record<string, unknown[]>) =>
  Object.fromEntries(
    Object.entries(keys).map(([name, key]) => [
      name,
      invalidations!.mock.calls.some(([filters]) => {
        const { queryKey = [], predicate = () => true } = (filters ?? {}) as { queryKey?: readonly unknown[]; predicate?: (query: { queryKey: unknown[] }) => boolean };
        return queryKey.every((part, i) => part === key[i]) && predicate({ queryKey: key });
      }),
    ]),
  );
const all = (keys: Record<string, unknown[]>, value: boolean) => Object.fromEntries(Object.keys(keys).map((name) => [name, value]));

/** The sale went out (its hash reached `onSubmitted`) and then its wait ran out. */
const saleStillConfirming = async (opts: { onSubmitted?: (hash: string) => void }) => {
  opts.onSubmitted?.(SALE);
  throw new TxPendingError(SALE, "The purchase");
};

describe("LandTradeBuy", () => {
  beforeEach(async () => {
    resetSentForTests();
    await known(SALE);
    await known(`0x${"a".repeat(64)}`);
    vi.mocked(buyTradeWithMana).mockClear();
    vi.mocked(lookAtPurchase).mockReset().mockResolvedValue("waiting");
  });

  describe("while it is still confirming, keeps checking and moves on by itself", () => {
    const APPROVAL = `0x${"a".repeat(64)}`;
    const approvalStillConfirming = async () => {
      throw new TxPendingError(APPROVAL, "The MANA approval");
    };
    const buyerOf = expect.stringMatching(new RegExp(BOOK.buyer, "i"));

    it("a sale that confirms is a purchase completed", async () => {
      vi.mocked(buyTradeWithMana).mockImplementationOnce(saleStillConfirming);
      await buy(LAND);
      expect(within(await screen.findByTestId("order-pending")).getByRole("progressbar", { name: "Checking with the network" })).toBeInTheDocument();
      // Confirmed only now, so that the wait is still on screen above however slow the machine is.
      vi.mocked(lookAtPurchase).mockResolvedValue("confirmed");
      expect(await screen.findByTestId("order-complete")).toBeInTheDocument();
      expect(screen.queryByTestId("order-pending")).toBeNull();
      expect(lookAtPurchase).toHaveBeenCalledWith({ kind: "pending", txHash: SALE }, { chainId: 137, buyer: buyerOf, price: PRICE, token: LAND, spender: null });
      // It was sent once, for the signed-in account: checking asks nothing of the wallet.
      expect(buyTradeWithMana).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ account: buyerOf }));
    });

    it("the token leaves the cart it was saved in once the sale is sent, so closing the dialog before it confirms leaves nothing behind", async () => {
      vi.mocked(buyTradeWithMana).mockImplementationOnce(saleStillConfirming);
      const { cart } = await buy(LAND, trade, { saved: true });
      expect(await screen.findByTestId("order-pending")).toBeInTheDocument();
      expect(cart.getSnapshot().lines).toEqual([]);
    });

    it.each([
      ["with only its approval sent", approvalStillConfirming, "still confirming"],
      ["declined in the wallet", async () => Promise.reject(new Error("User rejected the request.")), "went wrong"],
    ])("%s, the token stays in the cart", async (_, end, shown) => {
      vi.mocked(buyTradeWithMana).mockImplementationOnce(end);
      const { cart } = await buy(LAND, trade, { saved: true });
      await waitFor(() => expect(screen.getByRole("dialog")).toHaveTextContent(new RegExp(shown, "i")));
      expect(cart.getSnapshot().lines).toHaveLength(1);
    });

    it("follows a sale that went out, unseen by another account that signs in, and shows it to its buyer again", async () => {
      vi.mocked(buyTradeWithMana).mockImplementationOnce(saleStillConfirming);
      const onClose = vi.fn();
      const { signIn } = await buy(LAND, trade, { openedBy: `web3:known:${BOOK.buyer.toLowerCase()}`, onClose });
      expect(await screen.findByTestId("order-pending")).toBeInTheDocument();
      signIn(BOOK.reseller);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
      signIn(BOOK.buyer);
      expect(screen.getByTestId("order-pending")).toBeInTheDocument();
      signIn(BOOK.reseller);
      vi.mocked(lookAtPurchase).mockResolvedValue("confirmed");
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("asks the wallet nothing more once another account signs in before the sale is sent", async () => {
      let live = () => true;
      vi.mocked(buyTradeWithMana).mockImplementationOnce(async (opts) => {
        live = opts.review.live;
        return new Promise<never>(() => {});
      });
      const { signIn } = await buy(LAND, trade, { openedBy: `web3:known:${BOOK.buyer.toLowerCase()}` });
      expect(live()).toBe(true);
      signIn(BOOK.reseller);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(live()).toBe(false);
    });

    it.each(["before the sale is sent", "while it confirms"])("another account that signs in %s keeps its own cart", async (when) => {
      let send = () => {};
      const asked = new Promise<void>((resolve) => (send = resolve));
      vi.mocked(buyTradeWithMana).mockImplementationOnce(async (opts) => {
        if (when === "before the sale is sent") await asked;
        return saleStillConfirming(opts);
      });
      const { cart, signIn } = await buy(LAND, trade);
      signIn(BOOK.reseller);
      expect(cart.getSnapshot().account).toBe(BOOK.reseller.toLowerCase());
      act(() => void cart.add(SAVED));
      await act(async () => send());
      expect(await screen.findByTestId("order-pending")).toBeInTheDocument();
      vi.mocked(lookAtPurchase).mockResolvedValue("confirmed");
      expect(await screen.findByTestId("order-complete")).toBeInTheDocument();
      expect(cart.getSnapshot().lines).toHaveLength(1);
    });

    it("is told what the trade sells, and which marketplace takes the MANA, when the page names no LAND", async () => {
      const sold = { assetType: TRADE_ASSET.ERC721, contractAddress: BOOK.collection, tokenId: "42", extra: "" } as const;
      const contract = latestOffChainMarketplace(137).address;
      vi.mocked(buyTradeWithMana).mockImplementationOnce(saleStillConfirming);
      await buy(undefined, { ...trade, contract, sent: [sold] });
      await vi.waitFor(() => expect(lookAtPurchase).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ token: sold, spender: contract })));
    });

    it.each([
      ["an approval", false, APPROVAL_CONFIRMED],
      ["a clearing, with the approval still to come,", true, ALLOWANCE_CLEARED],
    ])("%s that confirms goes back to the review, where Buy is the buyer's to press again", async (_what, clears, note) => {
      vi.mocked(lookAtPurchase).mockResolvedValue("confirmed");
      vi.mocked(buyTradeWithMana).mockRejectedValueOnce(new TxPendingError(APPROVAL, "The MANA approval", clears));
      await buy(LAND);
      expect((await screen.findAllByText(note)).length).toBeGreaterThan(0);
      expect(lookAtPurchase).toHaveBeenCalledWith({ kind: "approval-pending", txHash: APPROVAL, clears, allows: null }, expect.objectContaining({ buyer: buyerOf, price: PRICE }));
      expect(buyTradeWithMana).toHaveBeenCalledOnce();
      await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
      expect(buyTradeWithMana).toHaveBeenCalledTimes(2);
      expect(await screen.findByTestId("order-complete")).toBeInTheDocument();
    });

    it.each([
      ["a sale", true, "reverted", /The purchase failed on-chain/],
      ["an approval", false, "reverted", APPROVAL_REVERTED],
      ["a sale", true, "dropped", SALE_DROPPED],
      ["an approval", false, "dropped", APPROVAL_DROPPED],
    ] as const)("%s (%s) that ends %s says that nothing was bought, and can be tried again", async (_what, sale, end, says) => {
      vi.mocked(lookAtPurchase).mockResolvedValue(end);
      vi.mocked(buyTradeWithMana).mockImplementationOnce(sale ? saleStillConfirming : approvalStillConfirming);
      await buy(LAND);
      expect(await screen.findByText(says)).toBeInTheDocument();
      expect(screen.queryByTestId("order-complete")).toBeNull();
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
      expect(await screen.findByTestId("order-buy")).toBeEnabled();
      expect(buyTradeWithMana).toHaveBeenCalledOnce();
    });

    it("keeps looking for the buyer who sent it once the wallet moves to another account", async () => {
      vi.mocked(buyTradeWithMana).mockImplementationOnce(saleStillConfirming);
      const demo = await buy(LAND);
      await screen.findByTestId("order-pending");
      await act(async () => demo.wallet.emit("accountsChanged", [`0x${"9".repeat(40)}`]));
      vi.mocked(lookAtPurchase).mockClear().mockResolvedValue("confirmed");
      expect(await screen.findByTestId("order-complete")).toBeInTheDocument();
      expect(lookAtPurchase).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ buyer: buyerOf }));
    });

    it("one whose nonce nobody told says to reload if it was cancelled", async () => {
      resetSentForTests();
      vi.mocked(buyTradeWithMana).mockImplementationOnce(saleStillConfirming);
      await buy(LAND);
      expect(await within(await screen.findByTestId("order-pending")).findByText(SALE_STILL_PENDING + RELOAD_IF_CANCELLED)).toBeInTheDocument();
    });
  });

  it("asks for nothing more once the listing is gone: neither Buy after its approval, nor the new price", async () => {
    const loadTrade = async () => trade;
    vi.mocked(lookAtPurchase).mockResolvedValue("confirmed");
    vi.mocked(buyTradeWithMana).mockRejectedValueOnce(new TxPendingError(`0x${"a".repeat(64)}`, "The MANA approval"));
    const demo = buyerDemo();
    const page = (gone: boolean) => (
      <DemoShell demo={demo} path="/shop/lands">
        <LandTradeBuy name="Parcel 1,2" tradeId="trade-1" quoted={(PRICE * 2n) as ManaWei} onClose={() => {}} loadTrade={loadTrade} watchMs={5} gone={gone} />
      </DemoShell>
    );
    const { rerender } = render(page(false));
    fireEvent.click(within(await screen.findByTestId("order-price-moved")).getByRole("checkbox"));
    await vi.waitFor(() => {
      expect(screen.getByTestId("order-buy")).toBeEnabled();
      expect(screen.getByTestId("order-buy")).not.toHaveAttribute("aria-busy", "true");
    });
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    // Drawn, and read out.
    await vi.waitFor(() => expect(screen.getByTestId("land-trade-buy-status")).toHaveTextContent(APPROVAL_CONFIRMED));
    rerender(page(true));
    expect(screen.getByTestId("seller-permission")).toHaveTextContent("This listing is no longer available.");
    expect(screen.queryAllByText(APPROVAL_CONFIRMED)).toEqual([]);
    expect(screen.queryByTestId("order-price-moved")).toBeNull();
    expect(screen.queryByTestId("order-buy")).toBeNull();
  });

  it("Buy is offered only once the loaded trade is the one the dialog shows, never on an earlier order's", async () => {
    const demo = buyerDemo();
    const trade2 = { ...trade, id: "trade-2" } as unknown as Trade;
    let answerTrade2 = (_: Trade): void => {};
    const loadTrade = (id: string) => (id === "trade-1" ? Promise.resolve(trade) : new Promise<Trade>((r) => (answerTrade2 = r)));
    const dialog = (tradeId: string) => (
      <DemoShell demo={demo} path="/shop/lands">
        <LandTradeBuy name="Parcel 1,2" tradeId={tradeId} quoted={PRICE as ManaWei} onClose={() => {}} loadTrade={loadTrade} />
      </DemoShell>
    );
    const view = render(dialog("trade-1"));
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    view.rerender(dialog("trade-2"));
    expect(screen.getByTestId("order-buy")).toBeDisabled();
    await act(async () => answerTrade2(trade2));
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
  });

  it("a trade replaced while the wallet handles Buy revokes that press: the sale it held isn't sent, and its failure offers no Try again", async () => {
    // The executor holds at the wallet, then sends only if the press's token is still live (as its primitives do).
    let release = (): void => {};
    const sent: string[] = [];
    let token: { live(): boolean } | null = null;
    vi.mocked(buyTradeWithMana).mockImplementationOnce(async (opts) => {
      token = opts.review;
      await new Promise<void>((r) => (release = r));
      if (!opts.review.live()) throw new ReviewEndedError();
      sent.push(opts.trade.id);
      return `0x${"e".repeat(64)}`;
    });
    const demo = buyerDemo();
    const closed = vi.fn();
    const loadTrade = (id: string) => (id === "trade-1" ? Promise.resolve(trade) : new Promise<Trade>(() => {}));
    const dialog = (tradeId: string, changed: boolean) => (
      <DemoShell demo={demo} path="/shop/lands">
        <QueryProbe />
        <LandTradeBuy name="Parcel 1,2" tradeId={tradeId} quoted={PRICE as ManaWei} onClose={closed} loadTrade={loadTrade} changed={changed} />
      </DemoShell>
    );
    const view = render(dialog("trade-1", false));
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    expect(token!.live()).toBe(true);
    // The page now shows another trade for this LAND: the open dialog is told.
    view.rerender(dialog("trade-2", true));
    expect(token!.live()).toBe(false);
    await act(async () => release());
    expect(sent).toEqual([]);
    // The revoked press ends on its failure. Its review could only say the listing changed, with Buy off: no Try again,
    // and Close closes it.
    expect(screen.getByText(/This purchase changed or was closed before this step, so nothing more was sent\./)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    await act(async () => fireEvent.click(within(screen.getByTestId("buy-error").parentElement!).getByRole("button", { name: "Close" })));
    expect(closed).toHaveBeenCalledOnce();
  });


  it("a bought LAND trade has the page read its MANA balance again", async () => {
    await buy();
    await vi.waitFor(() => expect(invalidated({ balance: stale.balance })).toEqual({ balance: true }));
  });

  // Only the page's TanStack keys: the LAND page's own re-read (its useShopQuery reads) is LandBranch.buy.test's.
  it("a bought LAND trade marks that LAND's query keys stale, and no other parcel's or token's", async () => {
    await buy(LAND);
    await vi.waitFor(() => expect(invalidated(stale)).toEqual(all(stale, true)));
    expect(invalidated(untouched)).toEqual(all(untouched, false));
    expect(onPending).not.toHaveBeenCalled();
  });

  it("a sale still confirming reads the balance and that LAND again too, and tells the page", async () => {
    vi.mocked(buyTradeWithMana).mockImplementationOnce(saleStillConfirming);
    await buy(LAND);
    await within(await screen.findByTestId("order-pending")).findByText(/Your purchase was sent, and the network hasn't confirmed it yet/);
    expect(invalidated(stale)).toEqual(all(stale, true));
    expect(invalidated(untouched)).toEqual(all(untouched, false));
    expect(onPending).toHaveBeenCalledExactlyOnceWith(SALE);
  });

  it("an approval still confirming sent no sale: it says so, offers no second Buy and reads nothing again", async () => {
    // The MANA approval's wait ran out: the sale was never sent, so onSubmitted never ran.
    vi.mocked(buyTradeWithMana).mockRejectedValueOnce(new TxPendingError(`0x${"a".repeat(64)}`, "The MANA approval"));
    await buy(LAND);
    await within(await screen.findByTestId("order-pending")).findByText(APPROVAL_STILL_PENDING);
    // The approval to watch, on the listing's chain.
    const tx = screen.getByRole("link", { name: "View transaction" });
    expect(tx.getAttribute("href")).toBe(`https://polygonscan.com/tx/0x${"a".repeat(64)}`);
    // Too long to share a phone's row with Close: the two stack there (CheckoutDialog.browser.test.ts measures it).
    expect(tx.parentElement).toHaveAttribute("data-stack");
    expect(screen.queryByText(/Your purchase was sent/)).toBeNull();
    // No second Buy while the approval confirms: it would send a second approval.
    expect(screen.queryByTestId("order-buy")).toBeNull();
    expect(invalidated(stale)).toEqual(all(stale, false));
    expect(onPending).not.toHaveBeenCalled();
  });

  it("a sale sent and then lost track of reads the balance and that LAND again", async () => {
    vi.mocked(buyTradeWithMana).mockImplementationOnce(async (opts) => {
      opts.onSubmitted?.(SALE);
      throw new Error("the receipt read failed");
    });
    await buy(LAND);
    await within(await screen.findByTestId("order-pending")).findByText(/Your purchase was sent, and the network hasn't confirmed it yet/);
    expect(invalidated(stale)).toEqual(all(stale, true));
    expect(onPending).toHaveBeenCalledExactlyOnceWith(SALE);
  });

  it("an approval that reverted sent no sale: it says so, and reads nothing again", async () => {
    vi.mocked(buyTradeWithMana).mockRejectedValueOnce(new TxRevertedError(`0x${"a".repeat(64)}`));
    await buy(LAND);
    await screen.findByText(APPROVAL_REVERTED);
    expect(screen.queryByText(/listing may have been sold/)).toBeNull();
    expect(invalidated(stale)).toEqual(all(stale, false));
    expect(onPending).not.toHaveBeenCalled();
  });

  it("a declined LAND trade spent nothing and reads nothing again", async () => {
    vi.mocked(buyTradeWithMana).mockRejectedValueOnce(new Error("User rejected the request."));
    await buy(LAND);
    await screen.findByText(/Nothing was bought/);
    expect(invalidated(stale)).toEqual(all(stale, false));
    expect(onPending).not.toHaveBeenCalled();
  });
});

/** A wallet request the test holds open, and settles when it chooses. */
function held<T>() {
  let settle!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return { promise, settle };
}

/** The wallet of the dialog last opened. */
let asked: ReturnType<typeof createDemo>["wallet"] | null = null;
/** Nothing was asked of the wallet: no purchase started, and no transaction or signature. */
function asksNothing() {
  expect(buyTradeWithMana).not.toHaveBeenCalled();
  expect(asked!.sent).toEqual([]);
}

/** Where the page is: what My items navigates to. */
let here = "";
function LocationProbe() {
  const location = useLocation();
  here = location.pathname + location.search;
  return null;
}

/**
 * The dialog over a LAND page that has a control of its own, which Tab must never reach while the dialog is open.
 * `quoted` is the price the page showed; `walletChainId` the network the wallet is on; `mana`
 * its balance, or what each read of it waits for.
 */
function open({ quoted = PRICE, walletChainId, category = "parcel", mana, listed = trade, watchMs }: { quoted?: bigint; walletChainId?: number; category?: string; mana?: bigint | (() => Promise<void>); listed?: Trade; watchMs?: number } = {}) {
  const demo = buyerDemo({ ...(walletChainId ? { walletChainId } : {}) }, typeof mana === "function" ? undefined : mana);
  asked = demo.wallet;
  if (typeof mana === "function") {
    const call = demo.chain.call.bind(demo.chain);
    demo.chain.call = async (on, to, data) => {
      if (data.startsWith(BALANCE_OF)) await mana();
      return call(on, to, data);
    };
  } else if (mana !== undefined) demo.chain.manaBalances.set(`${listed.chainId}:${BOOK.buyer.toLowerCase()}`, mana);
  render(
    <DemoShell demo={demo} path="/shop/lands" routes={{ "/shop/my-items": <LocationProbe /> }}>
      <QueryProbe />
      <button type="button">Page action</button>
      <LandTradeBuy name="Parcel 1,2" display={{ name: "Parcel 1,2", category }} tradeId="trade-1" quoted={quoted as ManaWei} onClose={() => {}} loadTrade={async () => listed} watchMs={watchMs} />
    </DemoShell>,
  );
  return screen.getByRole("dialog", { name: "Buy Item — Parcel 1,2" });
}

/** Tab and Shift+Tab, three of each, never leave the dialog: the page's own control behind it is never reached. */
async function tabsStayInside(user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement) {
  for (const shift of [false, false, false, true, true, true]) {
    await user.tab({ shift });
    expect(dialog.contains(document.activeElement)).toBe(true);
  }
  expect(screen.getByRole("button", { name: "Page action" })).not.toHaveFocus();
}

/** Presses `button` from the keyboard: focused, then Enter. */
async function press(user: ReturnType<typeof userEvent.setup>, button: HTMLElement) {
  act(() => button.focus());
  await user.keyboard("{Enter}");
}

describe("LandTradeBuy from the keyboard and to a screen reader", () => {
  it("Buy pressed from the keyboard keeps the focus in the dialog while the wallet asks, and after the purchase", async () => {
    const user = userEvent.setup();
    const wallet = held<string>();
    vi.mocked(buyTradeWithMana).mockImplementationOnce(async () => wallet.promise);
    const dialog = open();
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    await press(user, screen.getByTestId("order-buy"));
    // Buy and Close are gone while the wallet asks: the focus they held is the dialog's.
    await screen.findByText("Checking your MANA authorization…", { selector: "div" });
    expect(document.activeElement).toBe(dialog);
    await tabsStayInside(user, dialog);

    await act(async () => wallet.settle(`0x${"e".repeat(64)}`));
    await screen.findByTestId("order-complete");
    expect(dialog.contains(document.activeElement)).toBe(true);
    await tabsStayInside(user, dialog);
  });

  it("Try again pressed from the keyboard brings the review back with the focus still in the dialog", async () => {
    const user = userEvent.setup();
    vi.mocked(buyTradeWithMana).mockRejectedValueOnce(new Error("User rejected the request."));
    const dialog = open();
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    await press(user, screen.getByTestId("order-buy"));
    // The failure is announced as an alert.
    expect(await screen.findByRole("alert")).toHaveTextContent(/Nothing was bought/);
    await press(user, screen.getByRole("button", { name: "Try again" }));
    await screen.findByTestId("order-buy");
    expect(dialog.contains(document.activeElement)).toBe(true);
    await tabsStayInside(user, dialog);
  });

  it("the network switch pressed from the keyboard keeps the focus in the dialog while the wallet asks", async () => {
    const user = userEvent.setup();
    const dialog = open({ walletChainId: 1 });
    const change = await screen.findByTestId("order-switch");
    // Too long to share a phone's row with Cancel: the two stack there.
    expect(change.parentElement).toHaveAttribute("data-stack");
    await press(user, change);
    await tabsStayInside(user, dialog);
  });

  it("each step is announced as it comes when the MANA is already authorized, then the purchase done", async () => {
    let step!: (step: OrderPhase) => void;
    const wallet = held<string>();
    vi.mocked(buyTradeWithMana).mockImplementationOnce(async (opts) => {
      step = opts.onPhase!;
      return wallet.promise;
    });
    open();
    const status = screen.getByTestId("land-trade-buy-status");
    expect(status).toHaveAttribute("role", "status");
    expect(status).toHaveTextContent(/^$/);
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    await vi.waitFor(() => expect(status).toHaveTextContent("Checking your MANA authorization…"));
    act(() => step("confirming"));
    await vi.waitFor(() => expect(status).toHaveTextContent("Confirm the purchase in your wallet…"));
    vi.mocked(reportPurchaseCompleted).mockClear();
    await act(async () => wallet.settle(`0x${"e".repeat(64)}`));
    await vi.waitFor(() => expect(status).toHaveTextContent("Purchase complete. Parcel 1,2 is yours. You can find it in My Items."));
    // Reported once, as a sale in MANA with its transaction.
    expect(vi.mocked(reportPurchaseCompleted).mock.calls).toEqual([[{ checkoutId: expect.any(String), lines: [expect.objectContaining({ itemId: null, priceCredits: null, priceMana: expect.any(Number) })], paymentType: "mana", transactionHash: `0x${"e".repeat(64)}` }]]);
    // The same region the whole time: a screen reader keeps reading the one it was given.
    expect(status.isConnected).toBe(true);
  });

  it("shows both steps once the MANA has to be authorized, and goes from Authorize to Buy by itself", async () => {
    let step!: (step: OrderPhase) => void;
    const wallet = held<string>();
    vi.mocked(buyTradeWithMana).mockClear();
    vi.mocked(buyTradeWithMana).mockImplementationOnce(async (opts) => {
      step = opts.onPhase!;
      return wallet.promise;
    });
    const dialog = open();
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    expect(screen.queryByRole("group", { name: "Authorize MANA" })).toBeNull();

    act(() => step("approving"));
    const authorize = screen.getByRole("group", { name: "Authorize MANA" });
    // The same dialog, with the steps' own title and one button that waits: nothing in it can be pressed.
    expect(screen.getByRole("dialog", { name: "Complete your purchase — Parcel 1,2" })).toBe(dialog);
    expect(within(dialog).getAllByRole("button")).toEqual([within(dialog).getByRole("button", { name: /Authorize/ })]);
    expect(within(dialog).getByRole("button", { name: /Authorize/ })).toHaveAttribute("aria-disabled", "true");
    expect(authorize).toHaveFocus();
    expect(dialog).toHaveTextContent(/MANA balance:/);
    const ASKS = "Authorize 1 MANA in your wallet, then wait for Polygon to confirm it. The purchase comes next.";
    const says = within(authorize).getByRole("status");
    expect(says).toHaveTextContent(ASKS);
    // The contract authorized is the one that sells it.
    expect(within(authorize).getByRole("link", { name: /Decentraland Marketplace/ })).toHaveAttribute("href", `https://polygonscan.com/address/${trade.contract}`);
    await vi.waitFor(() => expect(screen.getByTestId("land-trade-buy-status")).toHaveTextContent(ASKS));

    act(() => step("confirming"));
    const buying = screen.getByRole("group", { name: "Buy Parcel 1,2" });
    expect(buying).toHaveTextContent("MANA authorized. Now confirm the purchase in your wallet: Parcel 1,2 for 1 MANA.");
    expect(within(dialog).getByRole("button", { name: /Buy/ })).toHaveAttribute("aria-disabled", "true");
    // The steps' own message reads out the ones after the first, so the dialog's region doesn't say them again.
    expect(within(buying).getByRole("status")).toBe(says);
    expect(says).toHaveTextContent(/^Confirm the purchase in your wallet… Waiting for your wallet…$/);
    expect(screen.getByTestId("land-trade-buy-status")).toHaveTextContent(ASKS);

    act(() => step("pending"));
    expect(says).toHaveTextContent(/^Waiting for the transaction to confirm…$/);
    expect(buying).toHaveTextContent("MANA authorized. Your purchase was sent: Parcel 1,2 for 1 MANA.");
    await act(async () => wallet.settle(`0x${"e".repeat(64)}`));
    expect(await screen.findByTestId("order-complete")).toBeInTheDocument();
    expect(buyTradeWithMana).toHaveBeenCalledOnce();
  });

  it("an approval still confirming and a sale still confirming are announced apart", async () => {
    vi.mocked(buyTradeWithMana).mockRejectedValueOnce(new TxPendingError(`0x${"a".repeat(64)}`, "The MANA approval"));
    await buy();
    await vi.waitFor(() => expect(screen.getByTestId("land-trade-buy-status")).toHaveTextContent(APPROVAL_STILL_PENDING));
    cleanup();

    vi.mocked(buyTradeWithMana).mockImplementationOnce(saleStillConfirming);
    await buy();
    await vi.waitFor(() => expect(screen.getByTestId("land-trade-buy-status")).toHaveTextContent(SALE_STILL_PENDING));
    expect(APPROVAL_STILL_PENDING).not.toBe(SALE_STILL_PENDING);
  });

  it("a price that moved since the review is an alert", async () => {
    open({ quoted: PRICE * 2n });
    expect(await screen.findByTestId("order-price-moved")).toHaveAttribute("role", "alert");
  });

  it("too little MANA says what the wallet holds, in place of how it is paid, and keeps Buy off", async () => {
    const dialog = open({ mana: PRICE / 2n });
    expect(await screen.findByTestId("mana-short")).toHaveTextContent(/^You have 0\.5 MANA on Polygon, which doesn't cover this price\.$/);
    expect(screen.getByTestId("mana-short").querySelector("[data-network='polygon']")).toBeTruthy();
    expect(dialog).not.toHaveTextContent("Paid with");
    expect(screen.getByTestId("order-buy")).toBeDisabled();
  });

  it.each([
    [1, "Ethereum", "ethereum"],
    [137, "Polygon", "polygon"],
  ])("says how it is paid, and that its price moved, with its own network's mark (chain %i)", async (chainId, network, mark) => {
    const listed = { ...trade, chainId, received: [{ ...trade.received[0]!, contractAddress: manaToken(chainId as 1 | 137).address }] } as Trade;
    const dialog = open({ listed, walletChainId: chainId, quoted: PRICE * 2n, mana: PRICE });
    const moved = await within(dialog).findByTestId("order-price-moved");
    expect(dialog).toHaveTextContent(`Paid with MANA from your wallet on ${network}.`);
    const marks = (part: Element) => [...part.querySelectorAll("[data-network]")].map((shown) => shown.getAttribute("data-network"));
    expect(marks(within(dialog).getByText(/^Paid with/))).toEqual([mark]);
    expect(marks(moved)).toEqual([mark, mark]);
  });

  it("Buy waits while the MANA balance is read, and asks the wallet for nothing", async () => {
    vi.mocked(buyTradeWithMana).mockClear();
    let answer!: () => void;
    const dialog = open({ mana: () => new Promise<void>((resolve) => (answer = resolve)) });
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toHaveAttribute("aria-busy", "true"));
    expect(screen.getByTestId("order-buy")).toBeDisabled();
    await vi.waitFor(() => expect(screen.getByTestId("land-trade-buy-status")).toHaveTextContent("Checking your MANA balance…"));
    expect(dialog).toHaveTextContent("Paid with MANA from your wallet on Polygon.");
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    asksNothing();

    await act(async () => answer());
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    expect(screen.getByTestId("order-buy")).not.toHaveAttribute("aria-busy", "true");
    expect(screen.getByTestId("land-trade-buy-status")).toBeEmptyDOMElement();
    asksNothing();
  });

  it("a MANA balance that can't be read keeps Buy off and asks the wallet for nothing, until Try again reads it", async () => {
    vi.mocked(buyTradeWithMana).mockClear();
    let busy = true;
    let refuse!: () => void;
    let reads = 0;
    const dialog = open({
      mana: () => {
        reads++;
        if (!busy) return Promise.resolve();
        // The second read, the first Try again's, waits for the test to refuse it.
        return new Promise<void>((_, reject) => {
          refuse = () => reject(new Error("The network is busy."));
          if (reads === 1) refuse();
        });
      },
    });
    const unread = await screen.findByTestId("mana-unread");
    expect(unread).toHaveAttribute("role", "alert");
    expect(unread).toHaveAttribute("data-tone", "warning");
    expect(unread).toHaveTextContent("We couldn't read your MANA balance, so this purchase can't start yet.");
    // Never told as too little, nor as how it is paid.
    expect(screen.queryByTestId("mana-short")).toBeNull();
    expect(dialog).not.toHaveTextContent("Paid with");
    expect(screen.getByTestId("order-buy")).toBeDisabled();
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    asksNothing();

    // Reading again: the notice goes and Buy waits, until it is still unread: the same, again.
    await act(async () => fireEvent.click(within(unread).getByRole("button", { name: "Try again" })));
    await vi.waitFor(() => expect(screen.queryByTestId("mana-unread")).toBeNull());
    expect(screen.getByTestId("order-buy")).toHaveAttribute("aria-busy", "true");
    await act(async () => refuse());
    expect(await screen.findByTestId("mana-unread")).toBeInTheDocument();
    expect(screen.getByTestId("order-buy")).toBeDisabled();
    busy = false;
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    expect(screen.queryByTestId("mana-unread")).toBeNull();
    expect(dialog).toHaveTextContent("Paid with MANA from your wallet on Polygon.");
    // The lost button's focus came back to the dialog.
    expect(dialog.contains(document.activeElement)).toBe(true);
    asksNothing();
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    expect(buyTradeWithMana).toHaveBeenCalledOnce();
  });

  it("a MANA balance the network never answers ends as one that can't be read, not in a Buy that waits for good", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    onTestFinished(() => void vi.useRealTimers());
    let stuck = true;
    open({ mana: () => (stuck ? new Promise<void>(() => {}) : Promise.resolve()) });
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toHaveAttribute("aria-busy", "true"));
    await act(async () => void (await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS)));
    const unread = await screen.findByTestId("mana-unread");
    expect(screen.getByTestId("order-buy")).toBeDisabled();
    asksNothing();
    stuck = false;
    await act(async () => fireEvent.click(within(unread).getByRole("button", { name: "Try again" })));
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
  });

  it("reads no MANA balance before the listing says which network it is paid on", async () => {
    const demo = buyerDemo();
    const reads: number[] = [];
    const call = demo.chain.call.bind(demo.chain);
    demo.chain.call = async (on, to, data) => {
      if (data.startsWith(BALANCE_OF)) reads.push(on);
      return call(on, to, data);
    };
    const listing = held<Trade>();
    render(
      <DemoShell demo={demo} path="/shop/lands">
        <LandTradeBuy name="Parcel 1,2" tradeId="trade-1" quoted={PRICE as ManaWei} onClose={() => {}} loadTrade={() => listing.promise} />
      </DemoShell>,
    );
    await act(async () => {});
    expect(reads).toEqual([]);
    await act(async () => listing.settle(trade));
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    expect(new Set(reads)).toEqual(new Set([137]));
  });

  it("an old balance that covers the price waits for its new read before Buy can start", async () => {
    vi.mocked(buyTradeWithMana).mockClear();
    let answer = () => Promise.resolve();
    const dialog = open({ mana: () => answer() });
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    const again = held<void>();
    answer = () => again.promise;
    // As a balance read more than half a minute ago is when the dialog opens: still shown, and being read again.
    act(() => void pageQueries!.setQueryData(stale.balance, PRICE * 2n, { updatedAt: Date.now() - 31_000 }));
    act(() => void pageQueries!.refetchQueries({ queryKey: stale.balance }));
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toHaveAttribute("aria-busy", "true"));
    expect(screen.getByTestId("order-buy")).toBeDisabled();
    await vi.waitFor(() => expect(screen.getByTestId("land-trade-buy-status")).toHaveTextContent("Checking your MANA balance…"));
    expect(dialog).toHaveTextContent("Paid with MANA from your wallet on Polygon.");
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    asksNothing();
    await act(async () => again.settle());
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    expect(buyTradeWithMana).toHaveBeenCalledOnce();
  });

  it("only an old balance being read again holds Buy", async () => {
    let answer = () => Promise.resolve();
    open({ mana: () => answer() });
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    // Old, with nothing reading it: the dialog has been open for a while.
    act(() => void pageQueries!.setQueryData(stale.balance, PRICE * 2n, { updatedAt: Date.now() - 31_000 }));
    await vi.waitFor(() => expect(screen.getByTestId("land-trade-buy-balance")).toHaveTextContent(/\b2\b/));
    expect(screen.getByTestId("order-buy")).toBeEnabled();
    // Fresh, and read again all the same.
    const again = held<void>();
    answer = () => again.promise;
    act(() => void pageQueries!.setQueryData(stale.balance, PRICE * 3n));
    await vi.waitFor(() => expect(screen.getByTestId("land-trade-buy-balance")).toHaveTextContent(/\b3\b/));
    act(() => void pageQueries!.refetchQueries({ queryKey: stale.balance }));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(pageQueries!.isFetching({ queryKey: stale.balance })).toBe(1);
    expect(screen.getByTestId("order-buy")).toBeEnabled();
    await act(async () => again.settle());
  });

  it("an old balance that falls short keeps saying so while it is read again", async () => {
    let answer = () => Promise.resolve();
    open({ mana: () => answer() });
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    const again = held<void>();
    answer = () => again.promise;
    act(() => void pageQueries!.setQueryData(stale.balance, PRICE / 2n, { updatedAt: Date.now() - 31_000 }));
    act(() => void pageQueries!.refetchQueries({ queryKey: stale.balance }));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(pageQueries!.isFetching({ queryKey: stale.balance })).toBe(1);
    expect(screen.getByTestId("mana-short")).toHaveTextContent("You have 0.5 MANA on Polygon");
    expect(screen.getByTestId("order-buy")).toBeDisabled();
    expect(screen.getByTestId("order-buy")).not.toHaveAttribute("aria-busy", "true");
    await act(async () => again.settle());
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
  });

  it("offline, says at once that the balance can't be read, and reads it once back online", async () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    onTestFinished(() => {
      online.mockRestore();
      onlineManager.setOnline(true);
    });
    onlineManager.setOnline(false);
    open({ mana: PRICE });
    expect(await screen.findByTestId("mana-unread")).toHaveTextContent("We couldn't read your MANA balance, so this purchase can't start yet.");
    expect(screen.getByTestId("order-buy")).toBeDisabled();
    expect(screen.getByTestId("order-buy")).not.toHaveAttribute("aria-busy", "true");
    asksNothing();
    online.mockReturnValue(true);
    act(() => void window.dispatchEvent(new Event("online")));
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    expect(screen.queryByTestId("mana-unread")).toBeNull();
  });

  it("a balance read before, then failing to be read again, stops covering the price", async () => {
    vi.mocked(buyTradeWithMana).mockClear();
    let answer = () => Promise.resolve();
    const dialog = open({ mana: () => answer() });
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    const head = () => within(dialog).getByTestId("land-trade-buy-balance");
    expect(head()).not.toHaveTextContent("—");
    answer = () => Promise.reject(new Error("The network is busy."));
    await act(async () => pageQueries!.invalidateQueries({ queryKey: [SHOP_QUERY_KEYS.manaBalance] }));
    const unread = await screen.findByTestId("mana-unread");
    // An amount read before says nothing of what the wallet holds now.
    expect(head()).toHaveTextContent("—");
    expect(screen.getByTestId("order-buy")).toBeDisabled();
    asksNothing();
    // Reading it again: Buy waits, with no notice of the read before.
    const again = held<void>();
    answer = () => again.promise;
    await act(async () => fireEvent.click(within(unread).getByRole("button", { name: "Try again" })));
    await vi.waitFor(() => expect(screen.queryByTestId("mana-unread")).toBeNull());
    expect(screen.getByTestId("order-buy")).toHaveAttribute("aria-busy", "true");
    await act(async () => again.settle());
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
  });

  it("just enough MANA buys it", async () => {
    const dialog = open({ mana: PRICE });
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    expect(dialog).toHaveTextContent("Paid with MANA from your wallet on Polygon.");
    expect(screen.queryByTestId("mana-short")).toBeNull();
  });

  it("keeps My items where it is while the buyer's profile loads, and once there is none", async () => {
    const NAMES = "0x2a187453064356c898cae034eaed119e1663acb8";
    const onClose = vi.fn();
    let read = (_profile: null) => {};
    readProfile.mockReturnValue(new Promise((resolve) => (read = resolve)));
    render(
      <DemoShell demo={buyerDemo()} path="/shop/names">
        <LandTradeBuy name="Nacho" tradeId="trade-1" quoted={PRICE as ManaWei} onClose={onClose} loadTrade={async () => ({ ...trade, sent: sells({ contractAddress: NAMES, tokenId: "77" }) })} land={{ contractAddress: NAMES, tokenId: "77" }} />
      </DemoShell>,
    );
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    const items = await screen.findByRole("button", { name: "My items" });
    const row = () => within(items.parentElement!).getAllByRole("button");
    const main = screen.getByRole("button", { name: "Assign to avatar" });
    expect(row()).toEqual([items, main]);
    main.focus();
    fireEvent.click(main);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId("order-complete")).toBeInTheDocument();
    await act(async () => read(null));
    expect(await screen.findByRole("button", { name: "Continue shopping" })).toBe(main);
    expect(main).toHaveFocus();
    expect(row()).toEqual([items, main]);
    expect(items).toHaveTextContent("My items");
    fireEvent.click(main);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("offers a bought NAME to the avatar, and nothing else", async () => {
    readProfile.mockResolvedValue({ id: "p1", metadata: { avatars: [{ name: "Ada#1234", hasClaimedName: false }] } });
    const page = (token: string) => (
      <DemoShell demo={buyerDemo()} path="/shop/names">
        <LandTradeBuy name="Nacho" tradeId="trade-1" quoted={PRICE as ManaWei} onClose={() => {}} loadTrade={async () => ({ ...trade, sent: sells({ contractAddress: token, tokenId: "77" }) })} land={{ contractAddress: token, tokenId: "77" }} />
      </DemoShell>
    );
    const buys = async (token: string) => {
      render(page(token));
      await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
      await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
      await screen.findByTestId("order-complete");
    };
    await buys("0x2a187453064356c898cae034eaed119e1663acb8");
    await vi.waitFor(() => expect(screen.getByRole("button", { name: "Assign to avatar" })).not.toHaveAttribute("aria-disabled", "true"));
    expect(readProfile.mock.lastCall?.[0]).toBe(BOOK.buyer.toLowerCase());
    expect(screen.getByRole("button", { name: "My items" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Assign to avatar" }));
    expect(await screen.findByText(/will change/)).toHaveTextContent("from Ada#1234 to Nacho.");
    cleanup();
    readProfile.mockClear();
    await buys(LAND.contractAddress);
    expect(screen.getByRole("button", { name: "Go to my items" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Assign to avatar" })).toBeNull();
    expect(readProfile).not.toHaveBeenCalled();
  });

  it("My items after a LAND bought on a trade opens the LAND shelf, a parcel's or an Estate's", async () => {
    for (const category of ["parcel", "estate"]) {
      here = "";
      open({ category });
      await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
      await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
      await screen.findByTestId("order-complete");
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Go to my items" })));
      expect(here).toBe("/shop/my-items?section=land");
      cleanup();
    }
  });
});

/** A page whose Buy opens the dialog, which closes itself: the opener a closed dialog hands the focus back to. */
function Page({ changed = false, reported = false }: { changed?: boolean; reported?: boolean }) {
  const [opened, setOpened] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpened(true)}>
        Open
      </button>
      {opened ? (
        <LandTradeBuy name="Parcel 1,2" tradeId="trade-1" quoted={PRICE as ManaWei} loadTrade={async () => trade} changed={changed} reported={reported} onClose={() => setOpened(false)} />
      ) : null}
    </>
  );
}

/** Opens the dialog from the page's own button, as a buyer does, and waits for its Buy. */
async function openFromPage(user: ReturnType<typeof userEvent.setup>) {
  const demo = buyerDemo();
  const page = (now: { changed?: boolean; reported?: boolean }) => (
    <DemoShell demo={demo} path="/shop/lands">
      <QueryProbe />
      <Page {...now} />
    </DemoShell>
  );
  const view = render(page({}));
  const opener = screen.getByRole("button", { name: "Open" });
  await user.click(opener);
  await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
  return { opener, change: () => view.rerender(page({ changed: true })), report: () => view.rerender(page({ reported: true })) };
}

/** Closes the open dialog by its X or by Escape. */
async function closeBy(user: ReturnType<typeof userEvent.setup>, way: "X" | "Escape") {
  // The header's X, before a screen's own Close.
  if (way === "X") await user.click(within(screen.getByRole("dialog")).getAllByRole("button", { name: "Close" })[0]!);
  else await user.keyboard("{Escape}");
}

describe("LandTradeBuy on Ethereum, with the wallet's ETH for the network fee", () => {
  const onEthereum = { ...trade, chainId: 1, received: [{ ...trade.received[0]!, contractAddress: manaToken(1).address }] } as Trade;
  /** About 0.002 ETH, up to 0.006, against `balance`. */
  const fee = (balance: bigint | null) => ({ likelyFee: 2n * 10n ** 15n, maxFee: 6n * 10n ** 15n, balance });
  const openOnEthereum = () => open({ listed: onEthereum, walletChainId: 1, mana: PRICE, watchMs: 5 });

  it("keeps Buy off and says why when the ETH doesn't cover the fee it is likely to cost, and asks the wallet for nothing", async () => {
    vi.mocked(buyTradeWithMana).mockClear();
    vi.mocked(readEthereumFee).mockResolvedValue(fee(10n ** 14n));
    const dialog = openOnEthereum();
    const short = await within(dialog).findByTestId("wallet-fee-short");
    expect(short).toHaveTextContent("You don't have enough ETH for the network fee");
    expect(short).toHaveTextContent("Add ETH to your wallet on Ethereum. You can buy once it arrives.");
    expect(dialog).toHaveTextContent("ETH for the network fee");
    expect(dialog).toHaveTextContent("About 0.002 ETH · you have 0.0001");
    // The most a node could take is the email account's figure: a wallet picks its own.
    expect(dialog).not.toHaveTextContent("up to");
    expect(dialog).not.toHaveTextContent("Paid with MANA");
    expect(screen.getByTestId("order-buy")).toBeDisabled();
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    asksNothing();
    expect(readEthereumFee).toHaveBeenCalledWith(expect.objectContaining({ kind: "trade", trade: expect.objectContaining({ id: "trade-1", chainId: 1 }), manaQuote: null }), BOOK.buyer.toLowerCase(), 1, expect.any(Function));
  });

  it("shows that fee in USD too once ETH/USD is known", async () => {
    ethUsd.rate = { rate: 340_012_345_678n, decimals: 8 };
    onTestFinished(() => void (ethUsd.rate = null));
    vi.mocked(readEthereumFee).mockResolvedValue(fee(10n ** 14n));
    const dialog = openOnEthereum();
    await within(dialog).findByTestId("wallet-fee-short");
    expect(dialog).toHaveTextContent("About 0.002 ETH (≈ $6.81) · you have 0.0001");
  });

  it("lets Buy go once the ETH covers that fee, below the most a node could take", async () => {
    vi.mocked(readEthereumFee).mockResolvedValue(fee(3n * 10n ** 15n));
    const dialog = openOnEthereum();
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    expect(within(dialog).queryByTestId("wallet-fee-short")).toBeNull();
    expect(dialog).toHaveTextContent("Paid with MANA from your wallet on Ethereum. Your wallet also pays the network fee.");
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    expect(await screen.findByTestId("order-complete")).toBeInTheDocument();
  });

  it("says, once bought, that it is in My Items", async () => {
    vi.mocked(readEthereumFee).mockResolvedValue(fee(3n * 10n ** 15n));
    openOnEthereum();
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    expect(await screen.findByTestId("order-complete")).toHaveTextContent("Your purchase was successful! Parcel 1,2 is yours. You can find it in My Items.");
    expect(screen.getByTestId("land-trade-buy-status")).toHaveTextContent("Purchase complete. Parcel 1,2 is yours. You can find it in My Items.");
  });

  it.each([
    ["a fee that couldn't be worked out", null],
    ["an ETH balance that couldn't be read", fee(null)],
  ])("never holds Buy for %s, and says nothing of it", async (_what, told) => {
    vi.mocked(readEthereumFee).mockResolvedValue(told);
    const dialog = openOnEthereum();
    await vi.waitFor(() => expect(readEthereumFee).toHaveBeenCalled());
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    expect(screen.getByTestId("order-buy")).not.toHaveAttribute("aria-busy", "true");
    expect(within(dialog).queryByTestId("wallet-fee-short")).toBeNull();
    expect(dialog).toHaveTextContent("Paid with MANA from your wallet on Ethereum.");
  });

  it("reads nothing for a listing it won't buy", async () => {
    vi.mocked(readEthereumFee).mockClear();
    open({ listed: { ...onEthereum, received: [{ ...onEthereum.received[0]!, contractAddress: `0x${"5e".repeat(20)}` }] } as Trade, walletChainId: 1, mana: PRICE, watchMs: 5 });
    expect(await screen.findByText("This listing is not priced in MANA and cannot be bought here.")).toBeInTheDocument();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(readEthereumFee).not.toHaveBeenCalled();
  });

  it("Buy waits while the fee is read, says so to a screen reader, and asks the wallet for nothing", async () => {
    vi.mocked(buyTradeWithMana).mockClear();
    const answers: ((told: ReturnType<typeof fee>) => void)[] = [];
    vi.mocked(readEthereumFee).mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    openOnEthereum();
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toHaveAttribute("aria-busy", "true"));
    await vi.waitFor(() => expect(screen.getByTestId("land-trade-buy-status")).toHaveTextContent("Checking the network fee…"));
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    asksNothing();
    await act(async () => answers.forEach((answer) => answer(fee(10n ** 17n))));
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).not.toHaveAttribute("aria-busy", "true"));
    expect(screen.getByTestId("order-buy")).toBeEnabled();
    expect(screen.getByTestId("land-trade-buy-status")).toBeEmptyDOMElement();
  });

  it("reads them again when the page comes back into view, and lets Buy go once the ETH arrived", async () => {
    vi.mocked(readEthereumFee).mockResolvedValue(fee(0n));
    const dialog = openOnEthereum();
    await within(dialog).findByTestId("wallet-fee-short");
    vi.mocked(readEthereumFee).mockResolvedValue(fee(10n ** 16n));
    try {
      act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    } finally {
      focusManager.setFocused(undefined);
    }
    expect(within(dialog).queryByTestId("wallet-fee-short")).toBeNull();
  });

  it("keeps a shortfall it knew, and Buy off, when a reading again can't tell the ETH, until the ETH read alone covers the last fee", async () => {
    vi.mocked(readEthereumFee).mockResolvedValue(fee(0n));
    const dialog = openOnEthereum();
    await within(dialog).findByTestId("wallet-fee-short");
    const readAgain = async (told: ReturnType<typeof fee> | null, times: number) => {
      vi.mocked(readEthereumFee).mockResolvedValue(told);
      act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await vi.waitFor(() => expect(readEthereumFee).toHaveBeenCalledTimes(times));
      await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    };
    try {
      // A node that doesn't answer in time, then an ETH balance that can't be read.
      await readAgain(null, 2);
      expect(within(dialog).getByTestId("wallet-fee-short")).toBeInTheDocument();
      expect(screen.getByTestId("order-buy")).toBeDisabled();
      await readAgain(fee(null), 3);
      expect(within(dialog).getByTestId("wallet-fee-short")).toBeInTheDocument();
      expect(screen.getByTestId("order-buy")).toBeDisabled();
      // The fee still can't be told (the listing may be gone), but the ETH read alone now covers the last one.
      vi.mocked(readEthereumHeld).mockResolvedValueOnce(10n ** 16n);
      await readAgain(null, 4);
      await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
      expect(within(dialog).queryByTestId("wallet-fee-short")).toBeNull();
    } finally {
      focusManager.setFocused(undefined);
    }
  });

  it("reads the fee again once a purchase fails, which may have paid for an approval, so Try again, or the dialog opened again, holds Buy if the ETH left no longer covers it", async () => {
    vi.mocked(readEthereumFee).mockResolvedValue(fee(10n ** 16n));
    vi.mocked(buyTradeWithMana).mockClear().mockRejectedValueOnce(new Error("User rejected the request."));
    const dialog = openOnEthereum();
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    vi.mocked(readEthereumFee).mockResolvedValue(fee(10n ** 15n));
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    const again = await screen.findByRole("button", { name: "Try again" });
    // Read on the failure itself, before Try again: Close and opening the dialog again find no reading from before.
    await vi.waitFor(() => expect(readEthereumFee).toHaveBeenCalledTimes(2));
    await act(async () => fireEvent.click(again));
    await within(dialog).findByTestId("wallet-fee-short");
    expect(readEthereumFee).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("order-buy")).toBeDisabled();
  });

  it("reads no fee for an Estate whose parcels changed since the page showed them", async () => {
    vi.mocked(readEthereumFee).mockClear();
    vi.mocked(readEstateAsShown).mockReset().mockResolvedValue({ fingerprint: `0x${"cd".repeat(32)}`, asShown: false });
    const estate = landNetwork(1).estate;
    const demo = buyerDemo({ walletChainId: 1 }, PRICE);
    demo.chain.manaBalances.set(`1:${BOOK.buyer.toLowerCase()}`, PRICE);
    render(
      <DemoShell demo={demo} path="/shop/lands">
        <LandTradeBuy name="Riverside" tradeId="trade-1" quoted={PRICE as ManaWei} onClose={() => {}} loadTrade={async () => ({ ...onEthereum, sent: sells({ contractAddress: estate, tokenId: "7" }) }) as unknown as Trade} land={{ contractAddress: estate, tokenId: "7" }} parcels={[{ x: 12, y: -4 }]} watchMs={5} />
      </DemoShell>,
    );
    expect(await screen.findByText(/This Estate's parcels changed, so it isn't the one this page shows/)).toBeInTheDocument();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(readEthereumFee).not.toHaveBeenCalled();
  });

  it("reads the fee again once an approval still confirming fails on chain, which still paid its fee", async () => {
    const approval = `0x${"a".repeat(64)}`;
    vi.mocked(readEthereumFee).mockResolvedValue(fee(10n ** 16n));
    vi.mocked(lookAtPurchase).mockResolvedValue("reverted");
    vi.mocked(buyTradeWithMana).mockClear().mockRejectedValueOnce(new TxPendingError(approval, "The MANA approval", false));
    openOnEthereum();
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    await screen.findByRole("button", { name: "Try again" });
    await vi.waitFor(() => expect(readEthereumFee).toHaveBeenCalledTimes(2));
  });

  it("reads the fee again once the approval lands, and holds Buy if the ETH left no longer covers it", async () => {
    const approval = `0x${"a".repeat(64)}`;
    vi.mocked(readEthereumFee).mockResolvedValue(fee(10n ** 16n));
    vi.mocked(lookAtPurchase).mockResolvedValue("confirmed");
    vi.mocked(buyTradeWithMana).mockClear().mockRejectedValueOnce(new TxPendingError(approval, "The MANA approval", false));
    const dialog = openOnEthereum();
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    vi.mocked(readEthereumFee).mockResolvedValue(fee(10n ** 15n));
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    expect((await screen.findAllByText(APPROVAL_CONFIRMED)).length).toBeGreaterThan(0);
    await within(dialog).findByTestId("wallet-fee-short");
    expect(readEthereumFee).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("order-buy")).toBeDisabled();
  });

  it("says once that the MANA falls short, and keeps the ETH row under it, when both fall short", async () => {
    vi.mocked(buyTradeWithMana).mockClear();
    vi.mocked(readEthereumFee).mockResolvedValue(fee(10n ** 14n));
    const dialog = open({ listed: onEthereum, walletChainId: 1, mana: PRICE / 2n, watchMs: 5 });
    expect(await within(dialog).findByTestId("mana-short")).toBeInTheDocument();
    await vi.waitFor(() => expect(dialog).toHaveTextContent("About 0.002 ETH · you have 0.0001"));
    expect(dialog).toHaveTextContent("ETH for the network fee");
    expect(within(dialog).queryByTestId("wallet-fee-short")).toBeNull();
    expect(dialog).not.toHaveTextContent("You don't have enough ETH");
    expect(dialog).not.toHaveTextContent("Paid with MANA");
    expect(screen.getByTestId("order-buy")).toBeDisabled();
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    asksNothing();
  });

  it("reads nothing for a trade on Polygon", async () => {
    open();
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    expect(readEthereumFee).not.toHaveBeenCalled();
  });
});

describe("LandTradeBuy as it closes", () => {
  it.each(["X", "Escape"] as const)("closed by its %s on the review, it hands the focus back to the button that opened it", async (way) => {
    const user = userEvent.setup();
    const { opener } = await openFromPage(user);
    await closeBy(user, way);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener).toHaveFocus();
  });

  it("closed by Cancel on its failure, it hands the focus back to the button that opened it", async () => {
    const user = userEvent.setup();
    vi.mocked(buyTradeWithMana).mockRejectedValueOnce(new Error("User rejected the request."));
    const { opener } = await openFromPage(user);
    await user.click(screen.getByTestId("order-buy"));
    await screen.findByRole("alert");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener).toHaveFocus();
  });

  it.each([
    ["pending", "X"],
    ["pending", "Escape"],
    ["failure", "X"],
    ["failure", "Escape"],
  ] as const)("on its %s screen, its %s closes it", async (screenName, way) => {
    const user = userEvent.setup();
    if (screenName === "pending") vi.mocked(buyTradeWithMana).mockImplementationOnce(saleStillConfirming);
    else vi.mocked(buyTradeWithMana).mockRejectedValueOnce(new Error("User rejected the request."));
    const { opener } = await openFromPage(user);
    await user.click(screen.getByTestId("order-buy"));
    await screen.findByTestId(screenName === "pending" ? "order-pending" : "buy-error");
    await closeBy(user, way);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener).toHaveFocus();
  });

  it("while the wallet asks, Escape closes nothing and has no X to press, and the one sale goes out once", async () => {
    const user = userEvent.setup();
    const wallet = held<string>();
    vi.mocked(buyTradeWithMana).mockClear();
    vi.mocked(buyTradeWithMana).mockImplementationOnce(async () => wallet.promise);
    await openFromPage(user);
    await user.click(screen.getByTestId("order-buy"));
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog", { name: "Buy Item — Parcel 1,2" })).toBeTruthy();
    expect(within(screen.getByRole("dialog")).queryByRole("button", { name: "Close" })).toBeNull();
    await act(async () => wallet.settle(`0x${"e".repeat(64)}`));
    await screen.findByTestId("order-complete");
    expect(buyTradeWithMana).toHaveBeenCalledTimes(1);
  });
});

describe("LandTradeBuy on a trade that changes", () => {
  it.each([
    ["before the approval", "This purchase changed or was closed before this step, so nothing more was sent."],
    ["after the approval went out", "Your MANA authorization went out, but this listing changed or its dialog closed first, so nothing was bought. Review it and buy again."],
  ])("changed while the wallet asks (%s), the press sends nothing more, says so, and offers Close alone", async (_when, message) => {
    const user = userEvent.setup();
    const wallet = held<void>();
    const sent: string[] = [];
    vi.mocked(buyTradeWithMana).mockImplementationOnce(async (opts) => {
      await wallet.promise;
      if (!opts.review.live()) throw new ReviewEndedError(message);
      sent.push(opts.trade.id);
      return `0x${"e".repeat(64)}`;
    });
    const { opener, change } = await openFromPage(user);
    await user.click(screen.getByTestId("order-buy"));
    change();
    await act(async () => wallet.settle());
    expect(sent).toEqual([]);
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    await user.click(within(screen.getByTestId("buy-error").parentElement!).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener).toHaveFocus();
  });

  it.each([
    ["before the approval", false, "This item was reported as stolen, so this can't be completed."],
    ["after the approval went out", true, "Your MANA authorization went out, but this item was then reported as stolen, so nothing was bought. You can turn that authorization off in Settings."],
  ])("reported while the wallet asks (%s), it says that and offers Close alone", async (_when, approvalSent, message) => {
    const user = userEvent.setup();
    const wallet = held<void>();
    vi.mocked(buyTradeWithMana).mockImplementationOnce(async (opts) => {
      await wallet.promise;
      if (!opts.review.live()) throw Object.assign(new ReviewEndedError(), { approvalSent });
      return `0x${"e".repeat(64)}`;
    });
    const { report } = await openFromPage(user);
    await user.click(screen.getByTestId("order-buy"));
    report();
    await act(async () => wallet.settle());
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it.each([
    ["before the approval", false, "This item was reported as stolen, so this can't be completed."],
    ["after the approval went out", true, "Your MANA authorization went out, but this item was then reported as stolen, so nothing was bought. You can turn that authorization off in Settings."],
  ])("found reported by the purchase itself (%s), it says that and offers Close alone", async (_when, approvalSent, message) => {
    const user = userEvent.setup();
    vi.mocked(buyTradeWithMana).mockRejectedValueOnce(new ReportedTokenError({ approvalSent }));
    await openFromPage(user);
    await user.click(screen.getByTestId("order-buy"));
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(within(screen.getByTestId("buy-error").parentElement!).getByRole("button", { name: "Close" })).toBeEnabled();
  });

  it.each(["User rejected the request.", "The network is busy."])("unchanged, a failed press offers Try again, whose review buys it with one more sale: %s", async (failure) => {
    const user = userEvent.setup();
    vi.mocked(buyTradeWithMana).mockClear();
    vi.mocked(buyTradeWithMana).mockRejectedValueOnce(new Error(failure));
    await openFromPage(user);
    await user.click(screen.getByTestId("order-buy"));
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    await user.click(screen.getByTestId("order-buy"));
    await screen.findByTestId("order-complete");
    expect(buyTradeWithMana).toHaveBeenCalledTimes(2);
  });
});

describe("LandTradeBuy on a trade that isn't this LAND for one MANA price", () => {
  const [price] = trade.received;
  it.each([
    ["sells another token", { ...trade, sent: sells({ ...LAND, tokenId: "78" }) }, "This listing is for another item and cannot be bought here."],
    ["sells a second token too", { ...trade, sent: [...sells(LAND), ...sells({ ...LAND, tokenId: "78" })] }, "This listing is not priced in MANA and cannot be bought here."],
    ["receives a second price", { ...trade, received: [price, price] }, "This listing is not priced in MANA and cannot be bought here."],
    ["is priced in another token", { ...trade, received: [{ ...price, contractAddress: `0x${"5e".repeat(20)}` }] }, "This listing is not priced in MANA and cannot be bought here."],
  ])("says so and keeps Buy off when it %s", async (_what, listed, message) => {
    vi.mocked(buyTradeWithMana).mockClear();
    render(
      <DemoShell demo={buyerDemo()} path="/shop/lands">
        <LandTradeBuy name="Parcel 1,2" tradeId="trade-1" quoted={PRICE as ManaWei} onClose={() => {}} loadTrade={async () => listed as unknown as Trade} land={LAND} />
      </DemoShell>,
    );
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByTestId("order-buy")).toBeDisabled();
    fireEvent.click(screen.getByTestId("order-buy"));
    expect(buyTradeWithMana).not.toHaveBeenCalled();
  });
});

describe("LandTradeBuy of an Estate", () => {
  it.each([
    ["is still being read", () => new Promise<never>(() => {}), "Reading this Estate's parcels…"],
    ["can't be read", () => Promise.reject(new Error("down")), "We couldn't read this Estate's parcels to confirm what you are buying. Try again in a moment."],
  ])("doesn't sell it while it %s", async (_when, read, message) => {
    vi.mocked(readEstateAsShown).mockReset().mockImplementation(read);
    vi.mocked(buyTradeWithMana).mockClear();
    const parcels = [{ x: 12, y: -4 }];
    const estate = landNetwork(1).estate;
    render(
      <DemoShell demo={buyerDemo()} path="/shop/lands">
        <LandTradeBuy name="Riverside" tradeId="trade-1" quoted={PRICE as ManaWei} onClose={() => {}} loadTrade={async () => ({ ...trade, sent: sells({ contractAddress: estate, tokenId: "7" }) }) as unknown as Trade} land={{ contractAddress: estate, tokenId: "7" }} parcels={parcels} />
      </DemoShell>,
    );
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByTestId("order-buy")).toBeDisabled();
    expect(readEstateAsShown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chainId: 1 }), estate, "7", parcels, expect.anything());
    fireEvent.click(screen.getByTestId("order-buy"));
    expect(buyTradeWithMana).not.toHaveBeenCalled();
  });
});

describe("LandTradeBuy while its seller lets no marketplace take it", () => {
  const shows = () => {
    open();
  };

  it.each([
    ["off", "The seller isn't selling this item right now."],
    ["moved", "This listing is no longer available. Refresh the page to see it as it is now."],
  ] as const)("offers no Buy, and says so (%s)", async (stop, text) => {
    vi.mocked(buyTradeWithMana).mockClear();
    vi.mocked(tradeSellerPermission).mockResolvedValue(stop);
    shows();
    expect(await screen.findByTestId("seller-permission")).toHaveTextContent(text);
    expect(screen.queryByTestId("order-buy")).toBeNull();
    expect(document.body).not.toHaveTextContent("Paid with");
    expect(screen.queryByTestId("order-check-again")).toBeNull();
    expect(buyTradeWithMana).not.toHaveBeenCalled();
  });

  it("shows the notice to no other account that signs in, nor again on its own", async () => {
    vi.mocked(tradeSellerPermission).mockResolvedValue("off");
    const demo = buyerDemo();
    const onClose = vi.fn();
    const page = (account?: string) => (
      <DemoShell demo={account ? { ...demo, host: { ...demo.host, identity: demoIdentity(account) } } : demo} path="/shop/lands">
        <LandTradeBuy name="Parcel 1,2" tradeId="trade-1" quoted={PRICE as ManaWei} loadTrade={async () => trade} openedBy={`web3:known:${BOOK.buyer.toLowerCase()}`} onClose={onClose} />
      </DemoShell>
    );
    const { rerender } = render(page());
    expect(await screen.findByTestId("seller-permission")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    rerender(page(BOOK.reseller));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByTestId("seller-permission")).toBeNull();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("offers to check again when it couldn't be read, and Buy once it could", async () => {
    vi.mocked(tradeSellerPermission).mockResolvedValueOnce("unread").mockRejectedValueOnce(new Error("offline"));
    shows();
    for (let asked = 1; asked < 3; asked++) {
      await waitFor(() => expect(tradeSellerPermission).toHaveBeenCalledTimes(asked));
      expect(await screen.findByTestId("seller-permission")).toHaveTextContent("We couldn't check this listing. Try again in a moment.");
      expect(screen.queryByTestId("order-buy")).toBeNull();
      fireEvent.click(screen.getByTestId("order-check-again"));
    }
    await waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    expect(screen.queryByTestId("seller-permission")).toBeNull();
  });

  it.each([
    ["off", new SellerPermissionOffError({ approvalSent: true }), false],
    ["unread", new SellerPermissionUnreadError({ approvalSent: true }), true],
  ] as const)("stopped once Buy is pressed (%s): only what can be read again is offered again", async (_stop, stopped, again) => {
    vi.mocked(tradeSellerPermission).mockResolvedValue("on");
    vi.mocked(buyTradeWithMana).mockRejectedValueOnce(stopped);
    shows();
    await waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    const error = await screen.findByTestId("buy-error");
    expect(error).toHaveTextContent(stopped.message);
    expect(screen.queryAllByRole("button", { name: "Try again" })).toHaveLength(again ? 1 : 0);
    expect(screen.queryAllByRole("button", { name: "Cancel" })).toHaveLength(again ? 1 : 0);
  });

  it("holds Buy while it is read", async () => {
    let answer!: (found: "on") => void;
    vi.mocked(tradeSellerPermission).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    shows();
    await waitFor(() => expect(screen.getByTestId("land-trade-buy-status")).toHaveTextContent("Checking the listing…"));
    expect(screen.getByTestId("order-buy")).toHaveAttribute("aria-busy", "true");
    vi.mocked(buyTradeWithMana).mockClear();
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    expect(buyTradeWithMana).not.toHaveBeenCalled();
    await act(async () => answer("on"));
    await waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
  });
});
