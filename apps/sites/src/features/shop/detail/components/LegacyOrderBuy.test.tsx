// @vitest-environment jsdom
import "../../test-setup";
import { focusManager, onlineManager, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { useLocation } from "react-router";
import { beforeEach, describe, expect, it, onTestFinished, vi, type MockInstance } from "vitest";
import { reportPurchaseCompleted, reportPurchaseStopped } from "../../market/lib/funnelEvents";

import { AttemptBusyError, AttemptEndedError } from "@shop/checkout/chain/attempts";
import { SHOP_QUERY_KEYS } from "@shop/checkout/lib/after-purchase";
import { createDemo, demoIdentity, DemoShell } from "../../checkout/demo";
import { payTheFee, readyToPay } from "../../market/components/payFee.testing";
import * as confirmedSales from "../../market/lib/confirmed-sales";
import { MetaTransactionError } from "../../market/lib/metaTx";
import { fakeChain } from "../../market/testing";
import { ReportedTokenError } from "../../market/lib/reported";
import { ALLOWANCE_CLEARED, APPROVAL_CONFIRMED, APPROVAL_DROPPED, APPROVAL_REVERTED, APPROVAL_STILL_PENDING, EarlierMayRunError, ListingEndedError, OutcomeUnknownError, RELOAD_IF_CANCELLED, SALE_DROPPED, SALE_STILL_PENDING, SellerPermissionOffError, SellerPermissionUnreadError, TxPendingError, TxRevertedError } from "../../market/lib/tx";
import { executeLegacyOrder, type OrderPhase } from "../../market/purchase/executeOrder";
import { LEGACY_MARKETPLACE } from "@shop/market/lib/contracts";
import type { ManaWei } from "@shop/model/money";
import { landNetwork } from "@shop/land/contracts";
import { readEstateAsShown, type EstateAsShown } from "@shop/land/estate";
import { tokenAsset } from "@shop/model/asset";
import { BOOK } from "@shop/payment/fixtures";
import { lookAtPurchase } from "../../market/purchase/lookAtPurchase";
import { orderSellerPermission } from "../../market/purchase/sellerPermission";
import LegacyOrderBuy from "./LegacyOrderBuy";
import { readEthereumFee } from "../../market/ethereum/purchase";
import { learnNonce, resetSentForTests } from "@shop/market/lib/sent";
import { ReviewEndedError } from "@shop/model/review";

// The wallet's side of the order is not under test here: it settles at once with one transaction.
vi.mock("../../market/purchase/executeOrder", () => ({
  executeLegacyOrder: vi.fn(async () => `0x${"f".repeat(64)}`),
}));

/** What the chain says of the seller's permission: given, unless a test says otherwise. */
vi.mock("../../market/purchase/sellerPermission", async (original) => ({ ...(await original<typeof import("../../market/purchase/sellerPermission")>()), orderSellerPermission: vi.fn() }));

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
  vi.mocked(orderSellerPermission).mockReset().mockResolvedValue("on");
  vi.mocked(readEthereumFee).mockReset().mockResolvedValue(null);
});

/** The page's query client, as the dialog's own page holds it. */
let pageQueries: QueryClient | null = null;
function QueryProbe() {
  pageQueries = useQueryClient();
  return null;
}

const balance = [SHOP_QUERY_KEYS.manaBalance, BOOK.buyer.toLowerCase(), 137];
/** The page's invalidations since the dialog opened. */
let invalidations: MockInstance<QueryClient["invalidateQueries"]> | null = null;
/**
 * Whether the page was told to read `key` again: an invalidation whose key is a prefix of it. Asked, not read off the
 * cache: the dialog's own balance reads the same query, and reads it again at once, so it is never left invalidated.
 */
const invalidated = (key: unknown[]) =>
  invalidations!.mock.calls.some(([filters]) => ((filters as { queryKey?: readonly unknown[] } | undefined)?.queryKey ?? []).every((part, i) => part === key[i]));
/** The selector of ERC-20's `balanceOf`. */
const BALANCE_OF = "0x70a08231";
/** The order's price. */
const PRICE = 10n ** 18n;

/** A web3 buyer whose wallet holds `mana` on Polygon, enough for the price unless a test says otherwise. */
function buyerDemo(scenario: Partial<Parameters<typeof createDemo>[0]> = {}, mana = 10n ** 21n) {
  const demo = createDemo({ session: "web3", ...scenario });
  demo.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, mana);
  return demo;
}
const SALE = `0x${"d".repeat(64)}`;

/** The wallet's node knows what it sent, unless a test says otherwise. */
const known = (hash: string) => learnNonce(async () => ({ hash, from: BOOK.buyer, nonce: "0x7" }), hash);

/** It, saved in a cart before the cart stopped selling tokens. */
const SAVED = { asset: tokenAsset(137, BOOK.collection, "42"), listing: { orderId: "order-1" }, display: { name: "Vintage Jacket" } };

/** The page's hook for a sale still confirming. */
let onPending = vi.fn();

/** Opens the dialog over a page holding a MANA balance, and presses Buy. */
async function buy({ saved = false, openedBy, onClose = () => {} }: { saved?: boolean; openedBy?: string; onClose?: () => void } = {}) {
  onPending = vi.fn();
  const demo = buyerDemo();
  if (saved) demo.cart.add(SAVED);
  const page = (shown: typeof demo) => (
    <DemoShell demo={shown} path={`/shop/token/${BOOK.collection}/42`}>
      <QueryProbe />
      <LegacyOrderBuy
        name="Vintage Jacket"
        contractAddress={BOOK.collection}
        tokenId="42"
        order={{ id: "order-1", marketplaceAddress: `0x${"1".repeat(40)}`, price: "1000000000000000000", chainId: 137 }}
        quoted={null}
        onClose={onClose}
        openedBy={openedBy}
        onPending={onPending}
        watchMs={5}
      />
    </DemoShell>
  );
  const { rerender } = render(page(demo));
  act(() => void pageQueries!.setQueryData(balance, 10n ** 21n));
  invalidations = vi.spyOn(pageQueries!, "invalidateQueries");
  expect(invalidated(balance)).toBe(false);

  // Enabled once the wallet's network is read.
  expect(screen.getByRole("dialog", { name: "Buy Item — Vintage Jacket" }).tagName).toBe("DIALOG");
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

/** The sale went out (its hash reached `onSubmitted`) and then its wait ran out. */
const saleStillConfirming = async (opts: { onSubmitted?: (hash: string) => void }) => {
  opts.onSubmitted?.(SALE);
  throw new TxPendingError(SALE, "The purchase");
};

describe("LegacyOrderBuy", () => {
  beforeEach(async () => {
    resetSentForTests();
    await known(SALE);
    await known(`0x${"a".repeat(64)}`);
    vi.mocked(executeLegacyOrder).mockClear();
    vi.mocked(lookAtPurchase).mockReset().mockResolvedValue("waiting");
  });

  describe("while it is still confirming, keeps checking and moves on by itself", () => {
    const APPROVAL = `0x${"a".repeat(64)}`;
    const approvalStillConfirming = async () => {
      throw new TxPendingError(APPROVAL, "The MANA approval");
    };
    const buyerOf = expect.stringMatching(new RegExp(BOOK.buyer, "i"));

    it("a sale that confirms is a purchase completed", async () => {
      vi.mocked(reportPurchaseCompleted).mockClear();
      vi.mocked(executeLegacyOrder).mockImplementationOnce(saleStillConfirming);
      await buy();
      expect(within(await screen.findByTestId("order-pending")).getByRole("progressbar", { name: "Checking with the network" })).toBeInTheDocument();
      // Confirmed only now, so that the wait is still on screen above however slow the machine is.
      vi.mocked(lookAtPurchase).mockResolvedValue("confirmed");
      expect(await screen.findByTestId("order-complete")).toBeInTheDocument();
      expect(screen.queryByTestId("order-pending")).toBeNull();
      // Reported once, as a sale in MANA at the order's price, with its transaction.
      expect(vi.mocked(reportPurchaseCompleted).mock.calls).toEqual([[{ checkoutId: expect.any(String), lines: [expect.objectContaining({ contract: BOOK.collection.toLowerCase(), tokenId: "42", itemId: null, priceCredits: null, priceMana: Number(PRICE / 10n ** 12n) / 1e6 })], paymentType: "mana", transactionHash: SALE }]]);
      expect(lookAtPurchase).toHaveBeenCalledWith({ kind: "pending", txHash: SALE }, { chainId: 137, buyer: buyerOf, price: PRICE, token: { contractAddress: BOOK.collection, tokenId: "42" }, spender: LEGACY_MARKETPLACE[137]!.address });
      // It was sent once: checking asks nothing of the wallet.
      expect(executeLegacyOrder).toHaveBeenCalledOnce();
      // What the dialog's own check found on chain is what the purchase is held to.
      expect(vi.mocked(executeLegacyOrder).mock.lastCall![0].found).toBe(vi.mocked(orderSellerPermission).mock.lastCall![0].found);
      expect(vi.mocked(executeLegacyOrder).mock.lastCall![0].found).toBeDefined();
    });

    it("the token leaves the cart it was saved in once the sale is sent, so closing the dialog before it confirms leaves nothing behind", async () => {
      vi.mocked(executeLegacyOrder).mockImplementationOnce(saleStillConfirming);
      const { cart } = await buy({ saved: true });
      expect(await screen.findByTestId("order-pending")).toBeInTheDocument();
      expect(cart.getSnapshot().lines).toEqual([]);
    });

    it.each([
      ["with only its approval sent", approvalStillConfirming, "still confirming"],
      ["declined in the wallet", async () => Promise.reject(new Error("User rejected the request.")), "went wrong"],
    ])("%s, the token stays in the cart", async (_, end, shown) => {
      vi.mocked(executeLegacyOrder).mockImplementationOnce(end);
      const { cart } = await buy({ saved: true });
      await waitFor(() => expect(screen.getByRole("dialog")).toHaveTextContent(new RegExp(shown, "i")));
      expect(cart.getSnapshot().lines).toHaveLength(1);
    });

    it("follows a sale that went out, unseen by another account that signs in, and shows it to its buyer again", async () => {
      vi.mocked(executeLegacyOrder).mockImplementationOnce(saleStillConfirming);
      const onClose = vi.fn();
      const { signIn } = await buy({ openedBy: `web3:known:${BOOK.buyer.toLowerCase()}`, onClose });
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
      vi.mocked(executeLegacyOrder).mockImplementationOnce(async (opts) => {
        live = opts.review.live;
        return new Promise<never>(() => {});
      });
      const { signIn } = await buy({ openedBy: `web3:known:${BOOK.buyer.toLowerCase()}` });
      expect(live()).toBe(true);
      signIn(BOOK.reseller);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(live()).toBe(false);
    });

    it.each(["before the sale is sent", "while it confirms"])("another account that signs in %s keeps its own cart", async (when) => {
      let send = () => {};
      const asked = new Promise<void>((resolve) => (send = resolve));
      vi.mocked(executeLegacyOrder).mockImplementationOnce(async (opts) => {
        if (when === "before the sale is sent") await asked;
        return saleStillConfirming(opts);
      });
      const { cart, signIn } = await buy();
      signIn(BOOK.reseller);
      expect(cart.getSnapshot().account).toBe(BOOK.reseller.toLowerCase());
      act(() => void cart.add(SAVED));
      await act(async () => send());
      expect(await screen.findByTestId("order-pending")).toBeInTheDocument();
      vi.mocked(lookAtPurchase).mockResolvedValue("confirmed");
      expect(await screen.findByTestId("order-complete")).toBeInTheDocument();
      expect(cart.getSnapshot().lines).toHaveLength(1);
    });

    it.each([
      ["an approval", false, APPROVAL_CONFIRMED],
      ["a clearing, with the approval still to come,", true, ALLOWANCE_CLEARED],
    ])("%s that confirms goes back to the review, where Buy is the buyer's to press again", async (_what, clears, note) => {
      vi.mocked(lookAtPurchase).mockResolvedValue("confirmed");
      vi.mocked(executeLegacyOrder).mockRejectedValueOnce(new TxPendingError(APPROVAL, "The MANA approval", clears));
      await buy();
      expect((await screen.findAllByText(note)).length).toBeGreaterThan(0);
      expect(lookAtPurchase).toHaveBeenCalledWith({ kind: "approval-pending", txHash: APPROVAL, clears, allows: null }, expect.objectContaining({ buyer: buyerOf, price: PRICE }));
      expect(executeLegacyOrder).toHaveBeenCalledOnce();
      await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
      expect(executeLegacyOrder).toHaveBeenCalledTimes(2);
      expect(await screen.findByTestId("order-complete")).toBeInTheDocument();
    });

    it.each([
      ["a sale", true, "reverted", /The purchase failed on-chain/],
      ["an approval", false, "reverted", APPROVAL_REVERTED],
      ["a sale", true, "dropped", SALE_DROPPED],
      ["an approval", false, "dropped", APPROVAL_DROPPED],
    ] as const)("%s (%s) that ends %s says that nothing was bought, and can be tried again", async (_what, sale, end, says) => {
      vi.mocked(lookAtPurchase).mockResolvedValue(end);
      vi.mocked(executeLegacyOrder).mockImplementationOnce(sale ? saleStillConfirming : approvalStillConfirming);
      await buy();
      expect(await screen.findByText(says)).toBeInTheDocument();
      expect(screen.queryByTestId("order-complete")).toBeNull();
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
      expect(await screen.findByTestId("order-buy")).toBeEnabled();
      expect(executeLegacyOrder).toHaveBeenCalledOnce();
    });

    it("keeps looking for the buyer who sent it once the wallet moves to another account", async () => {
      vi.mocked(executeLegacyOrder).mockImplementationOnce(saleStillConfirming);
      const demo = await buy();
      await screen.findByTestId("order-pending");
      await act(async () => demo.wallet.emit("accountsChanged", [`0x${"9".repeat(40)}`]));
      vi.mocked(lookAtPurchase).mockClear().mockResolvedValue("confirmed");
      expect(await screen.findByTestId("order-complete")).toBeInTheDocument();
      expect(lookAtPurchase).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ buyer: buyerOf }));
    });

    it("one whose nonce nobody told says to reload if it was cancelled", async () => {
      resetSentForTests();
      vi.mocked(executeLegacyOrder).mockImplementationOnce(saleStillConfirming);
      await buy();
      expect(await within(await screen.findByTestId("order-pending")).findByText(SALE_STILL_PENDING + RELOAD_IF_CANCELLED)).toBeInTheDocument();
    });
  });

  it("a bought order has the page read its MANA balance again", async () => {
    await buy();
    await vi.waitFor(() => expect(invalidated(balance)).toBe(true));
  });

  it("a sale still confirming has the page read its MANA balance again too", async () => {
    // The sale went out (its hash reached onSubmitted) and then its wait ran out.
    vi.mocked(executeLegacyOrder).mockImplementationOnce(async (opts) => {
      opts.onSubmitted?.(SALE);
      throw new TxPendingError(SALE, "The purchase");
    });
    await buy();
    await within(await screen.findByTestId("order-pending")).findByText(/Your purchase was sent, and the network hasn't confirmed it yet/);
    expect(invalidated(balance)).toBe(true);
    expect(onPending).toHaveBeenCalledExactlyOnceWith(SALE);
  });

  it("asks for nothing more once the listing is gone: neither Buy after its approval, nor the new price", async () => {
    vi.mocked(lookAtPurchase).mockResolvedValue("confirmed");
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(new TxPendingError(`0x${"a".repeat(64)}`, "The MANA approval"));
    const demo = buyerDemo();
    const page = (gone: boolean) => (
      <DemoShell demo={demo} path={`/shop/token/${BOOK.collection}/42`}>
        <LegacyOrderBuy name="Vintage Jacket" contractAddress={BOOK.collection} tokenId="42" order={ORDER} quoted={(BigInt(ORDER.price) * 2n) as ManaWei} onClose={() => {}} watchMs={5} gone={gone} />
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
    await vi.waitFor(() => expect(screen.getByTestId("legacy-order-buy-status")).toHaveTextContent(APPROVAL_CONFIRMED));
    rerender(page(true));
    expect(screen.getByTestId("seller-permission")).toHaveTextContent("This listing is no longer available.");
    expect(screen.queryAllByText(APPROVAL_CONFIRMED)).toEqual([]);
    expect(screen.queryByTestId("order-price-moved")).toBeNull();
    expect(screen.queryByTestId("order-buy")).toBeNull();
  });

  it("an approval still confirming sent no sale: it says so, offers no second Buy and reads nothing again", async () => {
    // The MANA approval's wait ran out: the sale was never sent, so onSubmitted never ran.
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(new TxPendingError(`0x${"a".repeat(64)}`, "The MANA approval"));
    await buy();
    await within(await screen.findByTestId("order-pending")).findByText(APPROVAL_STILL_PENDING);
    // The approval to watch, on the order's chain.
    const tx = screen.getByRole("link", { name: "View transaction" });
    expect(tx.getAttribute("href")).toBe(`https://polygonscan.com/tx/0x${"a".repeat(64)}`);
    // Too long to share a phone's row with Close: the two stack there (CheckoutDialog.browser.test.ts measures it).
    expect(tx.parentElement).toHaveAttribute("data-stack");
    expect(screen.queryByText(/Your purchase was sent/)).toBeNull();
    // No second Buy while the approval confirms: it would send a second approval.
    expect(screen.queryByTestId("order-buy")).toBeNull();
    expect(invalidated(balance)).toBe(false);
    expect(onPending).not.toHaveBeenCalled();
  });

  it("an approval that reverted sent no sale: it says so, and reads nothing again", async () => {
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(new TxRevertedError(`0x${"a".repeat(64)}`));
    await buy();
    await screen.findByText(APPROVAL_REVERTED);
    expect(screen.queryByText(/listing may have been sold/)).toBeNull();
    expect(invalidated(balance)).toBe(false);
    expect(onPending).not.toHaveBeenCalled();
  });

  it("a declined order spent nothing and reads nothing again", async () => {
    vi.mocked(reportPurchaseStopped).mockClear();
    vi.mocked(reportPurchaseCompleted).mockClear();
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(new Error("User rejected the request."));
    await buy();
    await screen.findByText(/Nothing was bought/);
    expect(reportPurchaseStopped).toHaveBeenCalledExactlyOnceWith(expect.any(Error), undefined, expect.any(String));
    expect(reportPurchaseCompleted).not.toHaveBeenCalled();
    expect(invalidated(balance)).toBe(false);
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

/** Where the page is: what My Items navigates to. */
let here = "";
function LocationProbe() {
  const location = useLocation();
  here = location.pathname + location.search;
  return null;
}

/** The wallet of the dialog last opened. */
let asked: ReturnType<typeof createDemo>["wallet"] | null = null;
/** Nothing was asked of the wallet: no purchase started, and no transaction or signature. */
function asksNothing() {
  expect(executeLegacyOrder).not.toHaveBeenCalled();
  expect(asked!.sent).toEqual([]);
}

const ORDER = { id: "order-1", marketplaceAddress: `0x${"1".repeat(40)}`, price: "1000000000000000000", chainId: 137 };

/**
 * The dialog over a page that has a control of its own, which Tab must never reach while the dialog is open. `display` is
 * what the dialog shows (a parcel's, say); `walletChainId` the network the wallet is on; `mana`
 * its balance, or what each read of it waits for.
 */
function open({ display, walletChainId, quoted = null, mana, chainId = ORDER.chainId }: { display?: { name: string; category?: string }; walletChainId?: number; quoted?: bigint | null; mana?: bigint | (() => Promise<void>); chainId?: number } = {}) {
  const demo = buyerDemo({ ...(walletChainId ? { walletChainId } : {}) }, typeof mana === "function" ? undefined : mana);
  asked = demo.wallet;
  const { chain } = demo;
  const call = chain.call.bind(chain);
  if (typeof mana === "function") {
    chain.call = async (on, to, data) => {
      if (data.startsWith(BALANCE_OF)) await mana();
      return call(on, to, data);
    };
  }
  render(
    <DemoShell demo={demo} path={`/shop/token/${BOOK.collection}/42`} routes={{ "/shop/my-items": <LocationProbe /> }}>
      <QueryProbe />
      <button type="button">Page action</button>
      <LegacyOrderBuy name="Vintage Jacket" display={display} contractAddress={BOOK.collection} tokenId="42" order={{ ...ORDER, chainId }} quoted={quoted as ManaWei | null} onClose={() => {}} watchMs={5} />
    </DemoShell>,
  );
  return screen.getByRole("dialog", { name: "Buy Item — Vintage Jacket" });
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

/** The relay's word that it sent nothing, and why. */
const refusal = (code: string, status = 503, notSent = true) => new MetaTransactionError("no", code, status, true, { error: code }, notSent, undefined, { chainId: 137, from: BOOK.buyer, to: LEGACY_MARKETPLACE[137]!.address, data: "0x12" });
/** Buy, once it can be pressed. */
const buyButton = async () => {
  const button = await screen.findByTestId("order-buy");
  await vi.waitFor(() => expect(button).toBeEnabled());
  return button;
};

describe("LegacyOrderBuy on Polygon, when the relay doesn't cover it", () => {
  beforeEach(() => {
    vi.mocked(executeLegacyOrder).mockClear();
    // The network the fee is read from.
    return fakeChain({});
  });
  const paid = () => vi.mocked(executeLegacyOrder).mock.calls.map(([opts]) => opts.paid);

  it("buys from a wallet on Ethereum with no switch, and says that there is no network fee", async () => {
    open({ walletChainId: 1 });
    expect(await screen.findByText(/There's no network fee\./)).toBeInTheDocument();
    expect(screen.queryByTestId("order-network")).toBeNull();
    await act(async () => fireEvent.click(await buyButton()));
    expect(await screen.findByTestId("order-complete")).toBeInTheDocument();
    expect([paid(), asked!.chainId]).toEqual([[undefined], 1]);
  });

  it.each([
    ["high_congestion", "Network fees on Polygon are very high right now, so we can't cover this one. Nothing was sent."],
    ["sale_price_too_low", "This is priced too low for us to cover the network fee. You can send it from your wallet and pay the fee."],
    ["relayer_unavailable", "Buying with no network fee isn't available right now, and nothing was sent."],
  ])("says why, for %s, and pays only once the buyer chooses to, on Polygon", async (code, why) => {
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(refusal(code));
    open({ walletChainId: 1 });
    await act(async () => fireEvent.click(await buyButton()));
    const pays = await screen.findByTestId("order-pays");
    expect(pays).toHaveTextContent(why);
    expect(screen.getByTestId("order-pays-fee")).toHaveTextContent("POL for the network fee");
    expect([paid(), asked!.chainId]).toEqual([[undefined], 1]);
    await payTheFee();
    expect(await screen.findByTestId("order-complete")).toBeInTheDocument();
    expect([paid(), asked!.chainId]).toEqual([[undefined, "sale"], 137]);
  });

  it("pays for the authorization alone when that is what the relay refused", async () => {
    vi.mocked(executeLegacyOrder).mockImplementationOnce(async (opts) => {
      opts.onStep?.("approval");
      throw refusal("high_congestion");
    });
    open();
    await act(async () => fireEvent.click(await buyButton()));
    expect(await screen.findByTestId("order-pays")).toHaveTextContent("This only authorizes the Marketplace. You buy Vintage Jacket in the next step.");
    await payTheFee();
    expect(await screen.findByTestId("order-complete")).toBeInTheDocument();
    expect(paid()).toEqual([undefined, "approval"]);
  });

  it("says that the authorization can't be completed when it would fail, and offers no fee to pay", async () => {
    vi.mocked(executeLegacyOrder).mockImplementationOnce(async (opts) => {
      opts.onStep?.("approval");
      throw refusal("invalid_transaction", 400);
    });
    open();
    await act(async () => fireEvent.click(await buyButton()));
    expect(await screen.findByRole("alert")).toHaveTextContent("It can't be completed right now. Nothing was bought.");
    expect(screen.queryByRole("button", { name: "Pay the fee yourself" })).toBeNull();
  });

  it("sends nothing when the wallet refuses to change network, and says there is no POL when there isn't", async () => {
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(refusal("high_congestion")).mockRejectedValueOnce(Object.assign(new Error("insufficient funds for gas * price + value"), { code: -32000 }));
    open({ walletChainId: 1 });
    await act(async () => fireEvent.click(await buyButton()));
    await screen.findByTestId("order-pays");
    const answer = asked!.request.bind(asked);
    asked!.request = async (request) => (request.method === "wallet_switchEthereumChain" ? Promise.reject(Object.assign(new Error("User rejected the request."), { code: 4001 })) : answer(request));
    await payTheFee();
    expect(await screen.findByTestId("order-pays-network")).toHaveTextContent("Your wallet didn't switch to Polygon, so nothing was sent.");
    expect(paid()).toEqual([undefined]);
    asked!.request = answer;
    await payTheFee();
    await vi.waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("You don't have enough POL for the network fee. Nothing was bought."));
  });

  it.each<[string, Error, string]>([
    ["a throttle", refusal("rate_limited", 429), "Too many fee-free requests."],
    ["a call that would fail", refusal("invalid_transaction", 400), "The purchase can't go through now: the listing may have been sold or removed. Nothing was bought."],
    ["a refusal that doesn't say that nothing was sent", refusal("relayer_unavailable", 503, false), "Buying with no network fee isn't available right now."],
  ])("offers no fee to pay after %s", async (_, error, says) => {
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(error);
    open();
    await act(async () => fireEvent.click(await buyButton()));
    expect(await screen.findByRole("alert")).toHaveTextContent(says);
    expect(screen.queryByRole("button", { name: "Pay the fee yourself" })).toBeNull();
  });

  it.each<[string, OrderPhase, boolean, string, string]>([
    ["the purchase, by the relay", "confirming", true, "Check My Items", "We couldn't tell whether you bought Vintage Jacket. Wait a few minutes and check My Items before you try again."],
    ["the purchase, by the wallet", "confirming", false, "Check your wallet", "We couldn't tell whether you bought Vintage Jacket. Check your wallet's activity and My Items before you try again."],
    ["the authorization, by the relay", "approving", true, "Authorization not confirmed", "We couldn't tell whether the authorization went out, so nothing was bought. Wait a few minutes before you try again."],
  ])("only closes when it can't tell how %s ended", async (_, phase, relayed, title, says) => {
    vi.mocked(executeLegacyOrder).mockImplementationOnce(async (opts) => {
      opts.onStep?.(phase === "approving" ? "approval" : "sale");
      throw new OutcomeUnknownError(undefined, relayed);
    });
    open();
    await act(async () => fireEvent.click(await buyButton()));
    expect(await screen.findByTestId("order-unknown")).toHaveTextContent(says);
    expect(screen.getByRole("dialog", { name: `${title} — Vintage Jacket` })).toBeInTheDocument();
    for (const name of ["Pay the fee yourself", "Try again", "Buy"]) expect(screen.queryByRole("button", { name })).toBeNull();
  });

  it("approves again over an approval that may still run only once the buyer is warned and chooses to", async () => {
    const exit = { call: "0x1", open: ["1"], revision: "r" };
    vi.mocked(executeLegacyOrder).mockImplementationOnce(async (opts) => {
      opts.onStep?.("approval");
      throw new EarlierMayRunError(undefined, false, undefined, exit);
    });
    open();
    await act(async () => fireEvent.click(await buyButton()));
    expect(await screen.findByTestId("order-warned")).toHaveTextContent("We couldn't confirm your last try. It may still go through, so wait a few minutes before you try again.");
    expect(executeLegacyOrder).toHaveBeenCalledTimes(1);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
    expect(await screen.findByTestId("order-complete")).toBeInTheDocument();
    expect(vi.mocked(executeLegacyOrder).mock.calls.map(([opts]) => opts.review.exit)).toEqual([undefined, exit]);
  });

  it.each<[string, { changed?: boolean; gone?: boolean; reported?: boolean }, string]>([
    ["isn't on sale any more", { gone: true }, "This listing is no longer available. Refresh the page to see it as it is now."],
    ["was reported, on sale or not", { gone: true, reported: true }, "This item was reported as stolen. It can't be bought, sold or rented here."],
    ["changed", { changed: true }, "This listing changed. Close and review it again."],
  ])("only closes, saying why, when the token %s under the warning of an earlier approval", async (_, now, why) => {
    vi.mocked(executeLegacyOrder).mockImplementationOnce(async (opts) => {
      opts.onStep?.("approval");
      throw new EarlierMayRunError(undefined, false, undefined, { call: "0x1", open: ["1"], revision: "r" });
    });
    const demo = buyerDemo();
    const page = (now: { changed?: boolean; gone?: boolean; reported?: boolean }) => (
      <DemoShell demo={demo} path={`/shop/token/${BOOK.collection}/42`}>
        <LegacyOrderBuy name="Vintage Jacket" contractAddress={BOOK.collection} tokenId="42" order={ORDER} quoted={null} onClose={() => {}} {...now} />
      </DemoShell>
    );
    const { rerender } = render(page({}));
    await act(async () => fireEvent.click(await buyButton()));
    await screen.findByTestId("order-warned");
    const asks = vi.spyOn(demo.wallet, "request");
    rerender(page(now));
    const warned = screen.getByTestId("order-warned");
    expect(warned).toHaveTextContent("We couldn't confirm your last try. It may still go through");
    expect(warned).toHaveTextContent(why);
    expect(within(warned).getAllByRole("button").map((button) => button.textContent)).toEqual(["Close"]);
    expect(executeLegacyOrder).toHaveBeenCalledTimes(1);
    expect(asks.mock.calls.filter(([{ method }]) => /^eth_sign|^eth_send/.test(method))).toEqual([]);
  });

  describe("when an earlier purchase of the same listing may still go through", () => {
    const exit = (call: string) => ({ call, open: ["1"], revision: "r" });
    const held = (step: "approval" | "sale", of: ReturnType<typeof exit>) => async (opts: Parameters<typeof executeLegacyOrder>[0]) => {
      opts.onStep?.(step);
      throw new EarlierMayRunError(undefined, false, async () => true, of);
    };
    const press = (name: string) => act(async () => fireEvent.click(screen.getByRole("button", { name })));
    const chosen = () => vi.mocked(executeLegacyOrder).mock.calls.map(([opts]) => [opts.paid, opts.review.exit?.call, opts.again?.call]);

    it("warns first, and buys once more only for whoever chooses to", async () => {
      vi.mocked(executeLegacyOrder).mockImplementationOnce(held("sale", exit("buy")));
      open();
      await act(async () => fireEvent.click(await buyButton()));
      expect(await screen.findByTestId("order-warned")).toHaveTextContent("We couldn't confirm your last try. It may still go through, so wait a few minutes before you try again. If it's pending in your wallet, cancel it there first.");
      expect(screen.getByRole("dialog", { name: "Check your last try — Vintage Jacket" })).toBeInTheDocument();
      expect(executeLegacyOrder).toHaveBeenCalledTimes(1);
      await press("Try again");
      expect(await screen.findByTestId("order-complete")).toBeInTheDocument();
      expect(chosen()).toEqual([[undefined, undefined, undefined], [undefined, undefined, "buy"]]);
    });

    it("offers the fee to pay once the relay sends nothing of the retry, says that it may be paid twice, and pays for that one", async () => {
      const refused = refusal("high_congestion");
      refused.call!.exit = exit("pay");
      vi.mocked(executeLegacyOrder).mockImplementationOnce(held("sale", exit("buy"))).mockImplementationOnce(async (opts) => {
        opts.onStep?.("sale");
        throw refused;
      });
      open();
      await act(async () => fireEvent.click(await buyButton()));
      await screen.findByTestId("order-warned");
      await press("Try again");
      const pay = await screen.findByRole("button", { name: "Pay the fee yourself" });
      expect(screen.getByRole("dialog")).toHaveTextContent("If your last try also goes through, you may pay the network fee twice.");
      await vi.waitFor(() => expect(pay).toBeEnabled());
      await act(async () => fireEvent.click(pay));
      await screen.findByTestId("order-complete");
      expect(chosen().at(-1)).toEqual(["sale", undefined, "pay"]);
    });

    it("keeps that choice while the approval before it is warned of too", async () => {
      vi.mocked(executeLegacyOrder).mockImplementationOnce(held("sale", exit("buy"))).mockImplementationOnce(held("approval", exit("allow")));
      open();
      await act(async () => fireEvent.click(await buyButton()));
      await screen.findByTestId("order-warned");
      await press("Try again");
      await screen.findByTestId("order-warned");
      await press("Try again");
      await screen.findByTestId("order-complete");
      expect(chosen().at(-1)).toEqual([undefined, "allow", "buy"]);
    });

    it("sends to My Items when the listing is gone, under the warning and after Try again", async () => {
      vi.mocked(executeLegacyOrder).mockImplementationOnce(held("sale", exit("buy"))).mockRejectedValueOnce(new ListingEndedError());
      open();
      await act(async () => fireEvent.click(await buyButton()));
      await screen.findByTestId("order-warned");
      await press("Try again");
      expect(await screen.findByText("This listing is no longer available. Check My Items to see if you bought it.")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      expect(executeLegacyOrder).toHaveBeenCalledTimes(2);
    });

    const MAY_BE_BOUGHT = "This listing is no longer available. Check My Items to see if you bought it.";
    /** Warned, and tried again: `then` is what becomes of that one. */
    const retried = async (then: (opts: Parameters<typeof executeLegacyOrder>[0]) => Promise<string>) => {
      vi.mocked(executeLegacyOrder).mockImplementationOnce(held("sale", exit("buy"))).mockImplementationOnce(then);
      open();
      await act(async () => fireEvent.click(await buyButton()));
      await screen.findByTestId("order-warned");
      const read = vi.spyOn(pageQueries!, "invalidateQueries");
      await press("Try again");
      return { read };
    };
    /** The relay sent nothing of the retry, whose fee its owner may pay. */
    const offered = async (opts: Parameters<typeof executeLegacyOrder>[0]): Promise<string> => {
      opts.onStep?.("sale");
      const refused = refusal("high_congestion");
      refused.call!.exit = exit("pay");
      throw refused;
    };
    const saysCheck = async (read: { mock: { calls: unknown[] } }) => {
      expect(await screen.findByText(MAY_BE_BOUGHT, undefined, { timeout: 4_500 })).toBeInTheDocument();
      expect(screen.getByRole("dialog")).not.toHaveTextContent("Nothing was bought");
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      expect(read.mock.calls.length).toBeGreaterThan(0);
    };

    it("sends to My Items when the relay says that the retry would fail", async () => {
      const { read } = await retried(async (opts) => {
        opts.onStep?.("sale");
        throw refusal("invalid_transaction", 400);
      });
      await saysCheck(read);
    });

    it("sends to My Items when the retry would fail while its fee is being chosen", async () => {
      onTestFinished(fakeChain({ fee: { fails: true } }));
      const { read } = await retried(offered);
      await saysCheck(read);
    });

    it.each(["fails on chain", "is still confirming, then fails on chain"])("sends to My Items when the retry whose fee was paid %s", async (how) => {
      vi.mocked(lookAtPurchase).mockReset().mockResolvedValue("reverted");
      const { read } = await retried(offered);
      const pay = await screen.findByRole("button", { name: "Pay the fee yourself" });
      await vi.waitFor(() => expect(pay).toBeEnabled());
      vi.mocked(executeLegacyOrder).mockImplementationOnce(async (opts) => {
        opts.onStep?.("sale");
        opts.onSubmitted?.(`0x${"5".repeat(64)}`);
        throw how === "fails on chain" ? new TxRevertedError(`0x${"5".repeat(64)}`) : new TxPendingError(`0x${"5".repeat(64)}`, "The purchase");
      });
      await act(async () => fireEvent.click(pay));
      await saysCheck(read);
    });

    it.each<[string, () => Error, string]>([
      ["the relay takes no more", () => refusal("rate_limited", 429), "Too many fee-free requests."],
      ["the relay doesn't answer that nothing was sent", () => refusal("relayer_unavailable", 503, false), "Buying with no network fee isn't available right now."],
      ["the wallet has no POL", () => Object.assign(new Error("insufficient funds for gas * price + value"), { code: -32000 }), "You don't have enough POL for the network fee."],
      ["the buyer says no in the wallet", () => Object.assign(new Error("User rejected the request."), { code: 4001 }), "The request was cancelled."],
      ["the authorization before it fails", () => new TxRevertedError(`0x${"6".repeat(64)}`), "Your MANA authorization failed on-chain"],
    ])("says only that nothing new was bought when %s, and sends to My Items once the listing is gone", async (_, error, why) => {
      await retried(async () => {
        throw error();
      });
      const says = await screen.findByText((text) => text.includes(why));
      expect(says).toHaveTextContent(/nothing new was bought/i);
      expect(screen.getByRole("dialog")).not.toHaveTextContent(/nothing was bought/i);
      vi.mocked(orderSellerPermission).mockResolvedValue("moved");
      await press("Try again");
      await waitFor(() => expect(screen.getByTestId("seller-permission")).toHaveTextContent(MAY_BE_BOUGHT));
      expect(screen.queryByTestId("order-buy")).toBeNull();
    });

    it("doesn't say that nothing was bought when the retry was replaced in the wallet", async () => {
      vi.mocked(lookAtPurchase).mockReset().mockResolvedValue("dropped");
      await retried(async (opts) => {
        opts.onStep?.("sale");
        opts.onSubmitted?.(`0x${"5".repeat(64)}`);
        throw new TxPendingError(`0x${"5".repeat(64)}`, "The purchase");
      });
      expect(await screen.findByTestId("order-unknown", undefined, { timeout: 4_500 })).toHaveTextContent("We couldn't tell whether you bought Vintage Jacket. Check your wallet's activity and My Items before you try again.");
    });
  });

  it("checks an earlier purchase again with nothing sent, and goes back to the review once it is over", async () => {
    const check = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true).mockRejectedValueOnce(new Error("no answer")).mockResolvedValueOnce(false);
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(new EarlierMayRunError(undefined, false, check));
    open();
    await act(async () => fireEvent.click(await buyButton()));
    const again = async () => act(async () => fireEvent.click(await screen.findByRole("button", { name: "Check again" })));
    await again();
    expect(screen.getByTestId("order-unknown")).toHaveTextContent("Your last try to buy Vintage Jacket may still go through");
    await again();
    expect(screen.getByTestId("order-unknown")).toBeInTheDocument();
    await again();
    expect(await buyButton()).toBeInTheDocument();
    expect(check).toHaveBeenCalledTimes(3);
    expect(executeLegacyOrder).toHaveBeenCalledTimes(1);
  });

  it.each([["the wallet", false], ["the relay", true]])("says the same whoever sent the earlier purchase, and names no wallet (%s)", async (_, relayed) => {
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(new EarlierMayRunError(undefined, relayed, async () => true));
    open();
    await act(async () => fireEvent.click(await buyButton()));
    expect(await screen.findByTestId("order-unknown")).toHaveTextContent("Your last try to buy Vintage Jacket may still go through, so you can't buy it again yet. Look in My Items, or check again later. Other listings aren't affected.");
    expect(screen.getByRole("dialog", { name: "Check your last try — Vintage Jacket" })).not.toHaveTextContent(/your wallet/i);
    expect(within(screen.getByTestId("order-unknown")).getAllByRole("button").map((button) => button.textContent)).toEqual(["Close", "Check again"]);
  });

  it("sends to My Items when the listing is gone once the earlier purchase is over", async () => {
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(new EarlierMayRunError(undefined, false, async () => false));
    open();
    await act(async () => fireEvent.click(await buyButton()));
    const again = await screen.findByRole("button", { name: "Check again" });
    vi.mocked(orderSellerPermission).mockResolvedValue("moved");
    await act(async () => fireEvent.click(again));
    await waitFor(() => expect(screen.getByTestId("seller-permission")).toHaveTextContent(/^This listing is no longer available\. Check My Items to see if you bought it\.$/));
    expect(screen.queryByTestId("order-buy")).toBeNull();
    expect(executeLegacyOrder).toHaveBeenCalledTimes(1);
  });

  it.each<[string, () => Error]>([
    ["the relay refused it, and its owner may pay", () => refusal("high_congestion")],
    ["the relay refused it for good", () => refusal("invalid_transaction", 400)],
    ["nobody can tell how it ended", () => new OutcomeUnknownError(undefined, true)],
    ["an earlier one has finished", () => new AttemptEndedError()],
    ["another one is open", () => new AttemptBusyError()],
  ])("no longer counts the token as being bought once %s", async (_, error) => {
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(error());
    const stopped = vi.spyOn(confirmedSales, "stopBuying");
    onTestFinished(() => stopped.mockRestore());
    open();
    await act(async () => fireEvent.click(await buyButton()));
    await waitFor(() => expect(stopped).toHaveBeenCalledTimes(1));
  });

  it("doesn't say that it failed when an earlier purchase has finished, or another one is open", async () => {
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(new AttemptBusyError()).mockRejectedValueOnce(new AttemptEndedError());
    open();
    await act(async () => fireEvent.click(await buyButton()));
    expect((await screen.findByRole("alert")).textContent!.trim()).toBe("Another request for this is still open, here or in another tab. Nothing new was sent.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await act(async () => fireEvent.click(await buyButton()));
    expect(await screen.findByTestId("order-unknown")).toHaveTextContent("We couldn't tell whether you bought Vintage Jacket. Wait a few minutes and check My Items");
  });
});

describe("LegacyOrderBuy from the keyboard and to a screen reader", () => {
  it("Buy pressed from the keyboard keeps the focus in the dialog while the wallet asks, and after the purchase", async () => {
    const user = userEvent.setup();
    const wallet = held<string>();
    vi.mocked(executeLegacyOrder).mockImplementationOnce(async () => wallet.promise);
    const dialog = open();
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    await press(user, screen.getByTestId("order-buy"));
    // Buy and Close are gone while the wallet asks: the focus they held is the dialog's.
    await screen.findByText("Checking your MANA authorization…", { selector: "div" });
    expect(document.activeElement).toBe(dialog);
    await tabsStayInside(user, dialog);

    await act(async () => wallet.settle(`0x${"f".repeat(64)}`));
    await screen.findByTestId("order-complete");
    expect(dialog.contains(document.activeElement)).toBe(true);
    await tabsStayInside(user, dialog);
  });

  it("Try again pressed from the keyboard brings the review back with the focus still in the dialog", async () => {
    const user = userEvent.setup();
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(new Error("User rejected the request."));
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

  it("the network switch of the fee it pays, pressed from the keyboard, keeps the focus in the dialog while the wallet asks", async () => {
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(refusal("high_congestion"));
    onTestFinished(fakeChain({}));
    const user = userEvent.setup();
    const dialog = open({ walletChainId: 1 });
    await act(async () => fireEvent.click(await buyButton()));
    const answer = asked!.request.bind(asked);
    asked!.request = async (request) => (request.method === "wallet_switchEthereumChain" ? new Promise(() => {}) : answer(request));
    await press(user, await readyToPay());
    await screen.findByRole("button", { name: "Switching to Polygon…" });
    await tabsStayInside(user, dialog);
  });

  it("each step is announced as it comes when the MANA is already authorized, then the purchase done", async () => {
    let step!: (step: OrderPhase) => void;
    const wallet = held<string>();
    vi.mocked(executeLegacyOrder).mockImplementationOnce(async (opts) => {
      step = opts.onPhase!;
      return wallet.promise;
    });
    open();
    const status = screen.getByTestId("legacy-order-buy-status");
    expect(status).toHaveAttribute("role", "status");
    expect(status).toHaveTextContent(/^$/);
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    await vi.waitFor(() => expect(status).toHaveTextContent("Checking your MANA authorization…"));
    act(() => step("confirming"));
    await vi.waitFor(() => expect(status).toHaveTextContent("Confirm the purchase in your wallet…"));
    await act(async () => wallet.settle(`0x${"f".repeat(64)}`));
    await vi.waitFor(() => expect(status).toHaveTextContent("Purchase complete. Vintage Jacket is yours. You can find it in My Items."));
    // The same region the whole time: a screen reader keeps reading the one it was given.
    expect(status.isConnected).toBe(true);
  });

  it("shows both steps once the MANA has to be authorized, and goes from Authorize to Buy by itself", async () => {
    let step!: (step: OrderPhase) => void;
    const wallet = held<string>();
    vi.mocked(executeLegacyOrder).mockClear();
    vi.mocked(executeLegacyOrder).mockImplementationOnce(async (opts) => {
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
    expect(screen.getByRole("dialog", { name: "Complete your purchase — Vintage Jacket" })).toBe(dialog);
    expect(within(dialog).getAllByRole("button")).toEqual([within(dialog).getByRole("button", { name: /Authorize/ })]);
    expect(within(dialog).getByRole("button", { name: /Authorize/ })).toHaveAttribute("aria-disabled", "true");
    expect(authorize).toHaveFocus();
    expect(dialog).toHaveTextContent(/MANA balance:/);
    const ASKS = "Authorize 1 MANA in your wallet, then wait for Polygon to confirm it. The purchase comes next.";
    const says = within(authorize).getByRole("status");
    expect(says).toHaveTextContent(ASKS);
    // The contract authorized is the one that sells it.
    expect(within(authorize).getByRole("link", { name: /Decentraland Marketplace/ })).toHaveAttribute("href", `https://polygonscan.com/address/${LEGACY_MARKETPLACE[137]!.address}`);
    await vi.waitFor(() => expect(screen.getByTestId("legacy-order-buy-status")).toHaveTextContent(ASKS));

    act(() => step("confirming"));
    const buying = screen.getByRole("group", { name: "Buy Vintage Jacket" });
    expect(buying).toHaveTextContent("MANA authorized. Now confirm the purchase in your wallet: Vintage Jacket for 1 MANA.");
    expect(within(dialog).getByRole("button", { name: /Buy/ })).toHaveAttribute("aria-disabled", "true");
    // The steps' own message reads out the ones after the first, so the dialog's region doesn't say them again.
    expect(within(buying).getByRole("status")).toBe(says);
    expect(says).toHaveTextContent(/^Confirm the purchase in your wallet… Waiting for your wallet…$/);
    expect(screen.getByTestId("legacy-order-buy-status")).toHaveTextContent(ASKS);

    act(() => step("pending"));
    expect(says).toHaveTextContent(/^Waiting for the transaction to confirm…$/);
    expect(buying).toHaveTextContent("MANA authorized. Your purchase was sent: Vintage Jacket for 1 MANA.");
    await act(async () => wallet.settle(`0x${"f".repeat(64)}`));
    expect(await screen.findByTestId("order-complete")).toBeInTheDocument();
    expect(executeLegacyOrder).toHaveBeenCalledOnce();
  });

  it("an approval still confirming and a sale still confirming are announced apart", async () => {
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(new TxPendingError(`0x${"a".repeat(64)}`, "The MANA approval"));
    await buy();
    await vi.waitFor(() => expect(screen.getByTestId("legacy-order-buy-status")).toHaveTextContent(APPROVAL_STILL_PENDING));
    cleanup();

    vi.mocked(executeLegacyOrder).mockImplementationOnce(async (opts) => {
      opts.onSubmitted?.(SALE);
      throw new TxPendingError(SALE, "The purchase");
    });
    await buy();
    await vi.waitFor(() => expect(screen.getByTestId("legacy-order-buy-status")).toHaveTextContent(SALE_STILL_PENDING));
    expect(APPROVAL_STILL_PENDING).not.toBe(SALE_STILL_PENDING);
  });

  it("a price that moved since the review is an alert", async () => {
    open({ quoted: 9n * 10n ** 17n });
    expect(await screen.findByTestId("order-price-moved")).toHaveAttribute("role", "alert");
  });

  it("too little MANA says what the wallet holds, in place of how it is paid, and keeps Buy off", async () => {
    const dialog = open({ mana: PRICE / 2n });
    expect(await screen.findByTestId("mana-short")).toHaveTextContent(/^You have 0\.5 MANA on Polygon, which doesn't cover this price\.$/);
    expect(screen.getByTestId("mana-short").querySelector("[data-network='polygon']")).toBeTruthy();
    expect(dialog).not.toHaveTextContent("Paid with");
    expect(screen.getByTestId("order-buy")).toBeDisabled();
  });

  it("Buy waits while the MANA balance is read, and asks the wallet for nothing", async () => {
    vi.mocked(executeLegacyOrder).mockClear();
    let answer!: () => void;
    const dialog = open({ mana: () => new Promise<void>((resolve) => (answer = resolve)) });
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toHaveAttribute("aria-busy", "true"));
    expect(screen.getByTestId("order-buy")).toBeDisabled();
    await vi.waitFor(() => expect(screen.getByTestId("legacy-order-buy-status")).toHaveTextContent("Checking your MANA balance…"));
    expect(dialog).toHaveTextContent("Paid with MANA from your wallet on Polygon.");
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    asksNothing();

    await act(async () => answer());
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    expect(screen.getByTestId("order-buy")).not.toHaveAttribute("aria-busy", "true");
    expect(screen.getByTestId("legacy-order-buy-status")).toBeEmptyDOMElement();
    asksNothing();
  });

  it("a MANA balance that can't be read keeps Buy off and asks the wallet for nothing, until Try again reads it", async () => {
    vi.mocked(executeLegacyOrder).mockClear();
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
    expect(executeLegacyOrder).toHaveBeenCalledOnce();
  });

  it("an old balance that covers the price waits for its new read before Buy can start", async () => {
    vi.mocked(executeLegacyOrder).mockClear();
    let answer = () => Promise.resolve();
    const dialog = open({ mana: () => answer() });
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    const again = held<void>();
    answer = () => again.promise;
    // As a balance read more than half a minute ago is when the dialog opens: still shown, and being read again.
    act(() => void pageQueries!.setQueryData(balance, 2n * 10n ** 18n, { updatedAt: Date.now() - 31_000 }));
    act(() => void pageQueries!.refetchQueries({ queryKey: balance }));
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toHaveAttribute("aria-busy", "true"));
    expect(screen.getByTestId("order-buy")).toBeDisabled();
    await vi.waitFor(() => expect(screen.getByTestId("legacy-order-buy-status")).toHaveTextContent("Checking your MANA balance…"));
    expect(dialog).toHaveTextContent("Paid with MANA from your wallet on Polygon.");
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    asksNothing();
    await act(async () => again.settle());
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    expect(executeLegacyOrder).toHaveBeenCalledOnce();
  });

  it("only an old balance being read again holds Buy", async () => {
    let answer = () => Promise.resolve();
    open({ mana: () => answer() });
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    // Old, with nothing reading it: the dialog has been open for a while.
    act(() => void pageQueries!.setQueryData(balance, 10n ** 18n * 2n, { updatedAt: Date.now() - 31_000 }));
    await vi.waitFor(() => expect(screen.getByTestId("legacy-order-buy-balance")).toHaveTextContent(/\b2\b/));
    expect(screen.getByTestId("order-buy")).toBeEnabled();
    // Fresh, and read again all the same.
    const again = held<void>();
    answer = () => again.promise;
    act(() => void pageQueries!.setQueryData(balance, 10n ** 18n * 3n));
    await vi.waitFor(() => expect(screen.getByTestId("legacy-order-buy-balance")).toHaveTextContent(/\b3\b/));
    act(() => void pageQueries!.refetchQueries({ queryKey: balance }));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(pageQueries!.isFetching({ queryKey: balance })).toBe(1);
    expect(screen.getByTestId("order-buy")).toBeEnabled();
    await act(async () => again.settle());
  });

  it("an old balance that falls short keeps saying so while it is read again", async () => {
    let answer = () => Promise.resolve();
    open({ mana: () => answer() });
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    const again = held<void>();
    answer = () => again.promise;
    act(() => void pageQueries!.setQueryData(balance, 10n ** 18n / 2n, { updatedAt: Date.now() - 31_000 }));
    act(() => void pageQueries!.refetchQueries({ queryKey: balance }));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(pageQueries!.isFetching({ queryKey: balance })).toBe(1);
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
    open({ mana: 10n ** 18n });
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
    vi.mocked(executeLegacyOrder).mockClear();
    let answer = () => Promise.resolve();
    const dialog = open({ mana: () => answer() });
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    const head = () => within(dialog).getByTestId("legacy-order-buy-balance");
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

  it.each([
    [1, "Ethereum", "ethereum"],
    [137, "Polygon", "polygon"],
  ])("says how it is paid with its own network's mark (chain %i)", async (chainId, network, mark) => {
    const dialog = open({ chainId, walletChainId: chainId, mana: PRICE });
    await vi.waitFor(() => expect(dialog).toHaveTextContent(`Paid with MANA from your wallet on ${network}.`));
    expect(within(dialog).getByText(/^Paid with/).querySelector("[data-network]")).toHaveAttribute("data-network", mark);
  });

  it("keeps My items where it is while the buyer's profile loads, and once there is none", async () => {
    const NAMES = "0x2a187453064356c898cae034eaed119e1663acb8";
    const onClose = vi.fn();
    let read = (_profile: null) => {};
    readProfile.mockReturnValue(new Promise((resolve) => (read = resolve)));
    render(
      <DemoShell demo={buyerDemo()} path="/shop/names">
        <LegacyOrderBuy name="Nacho" contractAddress={NAMES} tokenId="42" order={{ id: "order-1", marketplaceAddress: `0x${"1".repeat(40)}`, price: "1000000000000000000", chainId: 137 }} quoted={null} onClose={onClose} />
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
        <LegacyOrderBuy name="Nacho" contractAddress={token} tokenId="42" order={{ id: "order-1", marketplaceAddress: `0x${"1".repeat(40)}`, price: "1000000000000000000", chainId: 137 }} quoted={null} onClose={() => {}} />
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
    await buys(BOOK.collection);
    expect(screen.getByRole("button", { name: "Go to my items" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Assign to avatar" })).toBeNull();
    expect(readProfile).not.toHaveBeenCalled();
  });

  it("My Items after a LAND bought on an order opens the LAND shelf; a wearable's, the wearables", async () => {
    for (const [category, section] of [
      ["parcel", "land"],
      ["estate", "land"],
      ["wearable", "wearables"],
    ] as const) {
      here = "";
      open({ display: { name: "Vintage Jacket", category } });
      await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
      await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
      await screen.findByTestId("order-complete");
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Go to my items" })));
      expect(here).toBe(`/shop/my-items?section=${section}`);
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
        <LegacyOrderBuy name="Vintage Jacket" contractAddress={BOOK.collection} tokenId="42" order={ORDER} quoted={null} changed={changed} reported={reported} onClose={() => setOpened(false)} />
      ) : null}
    </>
  );
}

/** Opens the dialog from the page's own button, as a buyer does, and waits for its Buy. */
async function openFromPage(user: ReturnType<typeof userEvent.setup>) {
  const demo = buyerDemo();
  const page = (now: { changed?: boolean; reported?: boolean }) => (
    <DemoShell demo={demo} path={`/shop/token/${BOOK.collection}/42`}>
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

describe("LegacyOrderBuy as it closes", () => {
  it.each(["X", "Escape"] as const)("closed by its %s on the review, it hands the focus back to the button that opened it", async (way) => {
    const user = userEvent.setup();
    const { opener } = await openFromPage(user);
    await closeBy(user, way);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener).toHaveFocus();
  });

  it("closed by Cancel on its failure, it hands the focus back to the button that opened it", async () => {
    const user = userEvent.setup();
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(new Error("User rejected the request."));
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
    if (screenName === "pending")
      vi.mocked(executeLegacyOrder).mockImplementationOnce(async (opts) => {
        opts.onSubmitted?.(SALE);
        throw new TxPendingError(SALE, "The purchase");
      });
    else vi.mocked(executeLegacyOrder).mockRejectedValueOnce(new Error("User rejected the request."));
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
    vi.mocked(executeLegacyOrder).mockClear();
    vi.mocked(executeLegacyOrder).mockImplementationOnce(async () => wallet.promise);
    await openFromPage(user);
    await user.click(screen.getByTestId("order-buy"));
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog", { name: "Buy Item — Vintage Jacket" })).toBeTruthy();
    expect(within(screen.getByRole("dialog")).queryByRole("button", { name: "Close" })).toBeNull();
    await act(async () => wallet.settle(`0x${"f".repeat(64)}`));
    await screen.findByTestId("order-complete");
    expect(executeLegacyOrder).toHaveBeenCalledTimes(1);
  });
});

describe("LegacyOrderBuy on an order that changes", () => {
  it.each([
    ["before the approval", "This purchase changed or was closed before this step, so nothing more was sent."],
    ["after the approval went out", "Your MANA authorization went out, but this listing changed or its dialog closed first, so nothing was bought. Review it and buy again."],
  ])("changed while the wallet asks (%s), the press sends nothing more, says so, and offers Close alone", async (_when, message) => {
    const user = userEvent.setup();
    const wallet = held<void>();
    const sent: string[] = [];
    vi.mocked(executeLegacyOrder).mockImplementationOnce(async (opts) => {
      await wallet.promise;
      if (!opts.review.live()) throw new ReviewEndedError(message);
      sent.push("sale");
      return `0x${"f".repeat(64)}`;
    });
    const { opener, change } = await openFromPage(user);
    await user.click(screen.getByTestId("order-buy"));
    change();
    await act(async () => wallet.settle());
    expect(sent).toEqual([]);
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    // Its review could only say the order changed, with Buy off: Try again would lead nowhere.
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
    vi.mocked(executeLegacyOrder).mockImplementationOnce(async (opts) => {
      await wallet.promise;
      if (!opts.review.live()) throw Object.assign(new ReviewEndedError(), { approvalSent });
      return `0x${"f".repeat(64)}`;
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
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(new ReportedTokenError({ approvalSent }));
    await openFromPage(user);
    await user.click(screen.getByTestId("order-buy"));
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(within(screen.getByTestId("buy-error").parentElement!).getByRole("button", { name: "Close" })).toBeEnabled();
  });

  it.each(["User rejected the request.", "The network is busy."])("unchanged, a failed press offers Try again, whose review buys it with one more sale: %s", async (failure) => {
    const user = userEvent.setup();
    vi.mocked(executeLegacyOrder).mockClear();
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(new Error(failure));
    await openFromPage(user);
    await user.click(screen.getByTestId("order-buy"));
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    await user.click(screen.getByTestId("order-buy"));
    await screen.findByTestId("order-complete");
    expect(executeLegacyOrder).toHaveBeenCalledTimes(2);
  });
});

describe("LegacyOrderBuy on Ethereum, with the wallet's ETH for the network fee", () => {
  const FINGERPRINT = `0x${"cd".repeat(32)}` as const;
  /** About 0.002 ETH, up to 0.006, against `balance`. */
  const fee = (balance: bigint | null) => ({ likelyFee: 2n * 10n ** 15n, maxFee: 6n * 10n ** 15n, balance });
  const onEthereum = { ...ORDER, chainId: 1 };

  /** A wallet on Ethereum with enough MANA there, buying `contractAddress` #`tokenId` (an Estate shows `parcels`). */
  function openOnEthereum({ contractAddress = BOOK.collection, tokenId = "42", parcels, mana = PRICE }: { contractAddress?: string; tokenId?: string; parcels?: { x: number; y: number }[]; mana?: bigint } = {}) {
    vi.mocked(executeLegacyOrder).mockClear();
    const demo = buyerDemo({ walletChainId: 1 });
    demo.chain.manaBalances.set(`1:${BOOK.buyer.toLowerCase()}`, mana);
    asked = demo.wallet;
    render(
      <DemoShell demo={demo} path={`/shop/token/${contractAddress}/${tokenId}`}>
        <LegacyOrderBuy name="Vintage Jacket" contractAddress={contractAddress} tokenId={tokenId} order={onEthereum} quoted={null} parcels={parcels} onClose={() => {}} watchMs={5} />
      </DemoShell>,
    );
    return screen.getByRole("dialog", { name: "Buy Item — Vintage Jacket" });
  }

  it("keeps Buy off and says why when the ETH doesn't cover the fee, reading the order as an email account would buy it", async () => {
    vi.mocked(readEthereumFee).mockResolvedValue(fee(10n ** 14n));
    const dialog = openOnEthereum();
    const short = await within(dialog).findByTestId("wallet-fee-short");
    expect(short).toHaveTextContent("You don't have enough ETH for the network fee");
    expect(dialog).toHaveTextContent("About 0.002 ETH · you have 0.0001");
    expect(dialog).not.toHaveTextContent("Paid with MANA");
    expect(screen.getByTestId("order-buy")).toBeDisabled();
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    expect(executeLegacyOrder).not.toHaveBeenCalled();
    expect(readEthereumFee).toHaveBeenCalledExactlyOnceWith(
      { kind: "legacy", order: { contractAddress: BOOK.collection, tokenId: "42", price: ORDER.price, chainId: 1, marketplaceAddress: ORDER.marketplaceAddress }, fingerprint: null, item: expect.anything() },
      BOOK.buyer.toLowerCase(),
      1,
      expect.any(Function),
    );
  });

  it("buys once the ETH covers it", async () => {
    vi.mocked(readEthereumFee).mockResolvedValue(fee(10n ** 16n));
    openOnEthereum();
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    expect(executeLegacyOrder).toHaveBeenCalledOnce();
  });

  it("says, once bought, that it is in My Items", async () => {
    vi.mocked(readEthereumFee).mockResolvedValue(fee(10n ** 16n));
    openOnEthereum();
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    expect(await screen.findByTestId("order-complete")).toHaveTextContent("Your purchase was successful! Vintage Jacket is yours. You can find it in My Items.");
    expect(screen.getByTestId("legacy-order-buy-status")).toHaveTextContent("Purchase complete. Vintage Jacket is yours. You can find it in My Items.");
  });

  it("reads an Estate's fee only once its parcels are read, with the fingerprint they give", async () => {
    let read!: (now: EstateAsShown) => void;
    vi.mocked(readEstateAsShown).mockReset().mockReturnValue(new Promise((resolve) => (read = resolve)));
    openOnEthereum({ contractAddress: landNetwork(1).estate, tokenId: "7", parcels: [{ x: 1, y: 1 }] });
    expect(await screen.findByText("Reading this Estate's parcels…")).toBeInTheDocument();
    expect(readEthereumFee).not.toHaveBeenCalled();
    await act(async () => read({ fingerprint: FINGERPRINT, asShown: true }));
    await vi.waitFor(() => expect(readEthereumFee).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "legacy", fingerprint: FINGERPRINT }), BOOK.buyer.toLowerCase(), 1, expect.any(Function)));
  });

  it("says once that the MANA falls short, and keeps the ETH row under it, when both fall short", async () => {
    vi.mocked(readEthereumFee).mockResolvedValue(fee(10n ** 14n));
    const dialog = openOnEthereum({ mana: PRICE / 2n });
    expect(await within(dialog).findByTestId("mana-short")).toBeInTheDocument();
    await vi.waitFor(() => expect(dialog).toHaveTextContent("About 0.002 ETH · you have 0.0001"));
    expect(within(dialog).queryByTestId("wallet-fee-short")).toBeNull();
    expect(screen.getByTestId("order-buy")).toBeDisabled();
  });

  it("reads the fee again once the approval lands, and holds Buy if the ETH left no longer covers it", async () => {
    vi.mocked(readEthereumFee).mockResolvedValue(fee(10n ** 16n));
    vi.mocked(lookAtPurchase).mockResolvedValue("confirmed");
    const dialog = openOnEthereum();
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(new TxPendingError(`0x${"a".repeat(64)}`, "The MANA approval", false));
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).not.toHaveAttribute("aria-busy", "true"));
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    vi.mocked(readEthereumFee).mockResolvedValue(fee(10n ** 15n));
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    expect((await screen.findAllByText(APPROVAL_CONFIRMED)).length).toBeGreaterThan(0);
    await within(dialog).findByTestId("wallet-fee-short");
    expect(readEthereumFee).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("order-buy")).toBeDisabled();
  });

  it("reads the fee again once a purchase fails, which may have paid for an approval, so Try again, or the dialog opened again, holds Buy if the ETH left no longer covers it", async () => {
    vi.mocked(readEthereumFee).mockResolvedValue(fee(10n ** 16n));
    const dialog = openOnEthereum();
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(new Error("User rejected the request."));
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

  it("Buy waits while the fee is read, says so to a screen reader, and asks the wallet for nothing", async () => {
    const answers: ((told: ReturnType<typeof fee>) => void)[] = [];
    vi.mocked(readEthereumFee).mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    openOnEthereum();
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toHaveAttribute("aria-busy", "true"));
    await vi.waitFor(() => expect(screen.getByTestId("legacy-order-buy-status")).toHaveTextContent("Checking the network fee…"));
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    expect(executeLegacyOrder).not.toHaveBeenCalled();
    await act(async () => answers.forEach((answer) => answer(fee(10n ** 17n))));
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).not.toHaveAttribute("aria-busy", "true"));
    expect(screen.getByTestId("order-buy")).toBeEnabled();
    expect(screen.getByTestId("legacy-order-buy-status")).toBeEmptyDOMElement();
  });

  it("keeps Buy as it was while the fee is read again once the page is back in view", async () => {
    vi.mocked(readEthereumFee).mockResolvedValueOnce(fee(10n ** 17n)).mockImplementation(() => new Promise(() => {}));
    openOnEthereum();
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    try {
      act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await vi.waitFor(() => expect(readEthereumFee).toHaveBeenCalledTimes(2));
      expect(screen.getByTestId("order-buy")).not.toHaveAttribute("aria-busy", "true");
      expect(screen.getByTestId("order-buy")).toBeEnabled();
      expect(screen.getByTestId("legacy-order-buy-status")).toBeEmptyDOMElement();
    } finally {
      focusManager.setFocused(undefined);
    }
  });

  it("reads nothing for an order on Polygon", async () => {
    open();
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    expect(readEthereumFee).not.toHaveBeenCalled();
  });
});

describe("LegacyOrderBuy of an Estate", () => {
  const FINGERPRINT = `0x${"ab".repeat(32)}` as const;
  const PARCELS = [
    { x: 12, y: -4 },
    { x: 13, y: -4 },
  ];
  const estate = landNetwork(1).estate;
  const onClose = vi.fn();

  async function open(now: Promise<EstateAsShown>) {
    vi.mocked(executeLegacyOrder).mockClear();
    onClose.mockClear();
    vi.mocked(readEstateAsShown).mockReset().mockReturnValue(now);
    render(
      <DemoShell demo={buyerDemo()} path={`/shop/token/${estate}/7`}>
        <LegacyOrderBuy
          name="Riverside"
          contractAddress={estate}
          tokenId="7"
          order={{ id: "order-1", marketplaceAddress: `0x${"1".repeat(40)}`, price: "1000000000000000000", chainId: 137 }}
          quoted={null}
          parcels={PARCELS}
          onClose={onClose}
        />
      </DemoShell>,
    );
    await act(async () => {});
  }

  it("buys it bound to the fingerprint read with the parcels the page shows", async () => {
    await open(Promise.resolve({ fingerprint: FINGERPRINT, asShown: true }));
    expect(readEstateAsShown).toHaveBeenCalledExactlyOnceWith(expect.anything(), estate, "7", PARCELS, expect.anything());
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    expect(executeLegacyOrder).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fingerprint: FINGERPRINT, account: expect.stringMatching(new RegExp(`^${BOOK.buyer}$`, "i")) }));
  });

  it("says so instead, with nothing to buy, when it holds other parcels than the page shows", async () => {
    await open(Promise.resolve({ fingerprint: FINGERPRINT, asShown: false }));
    expect(await screen.findByTestId("ethereum-notice")).toHaveAttribute("data-reason", "estate-changed");
    expect(screen.queryByTestId("order-buy")).toBeNull();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("doesn't sell it while it is still being read", async () => {
    await open(new Promise<EstateAsShown>(() => {}));
    expect(await screen.findByText("Reading this Estate's parcels…")).toBeInTheDocument();
    expect(screen.getByTestId("order-buy")).toBeDisabled();
    fireEvent.click(screen.getByTestId("order-buy"));
    expect(executeLegacyOrder).not.toHaveBeenCalled();
  });

  it("doesn't sell it when it can't be read", async () => {
    await open(Promise.reject(new Error("down")));
    expect(await screen.findByText(/We couldn't read this Estate's parcels/)).toBeInTheDocument();
    expect(screen.getByTestId("order-buy")).toBeDisabled();
  });
});

describe("LegacyOrderBuy while its seller lets no marketplace take it", () => {
  const shows = () => {
    render(
      <DemoShell demo={buyerDemo()} path={`/shop/token/${BOOK.collection}/42`}>
        <LegacyOrderBuy name="Vintage Jacket" contractAddress={BOOK.collection} tokenId="42" order={{ id: "order-1", marketplaceAddress: `0x${"1".repeat(40)}`, price: String(PRICE), chainId: 137 }} quoted={null} onClose={() => {}} />
      </DemoShell>,
    );
  };

  it.each([
    ["off", "The seller isn't selling this item right now."],
    ["moved", "This listing is no longer available. Refresh the page to see it as it is now."],
  ] as const)("offers no Buy, and says so (%s)", async (stop, text) => {
    vi.mocked(executeLegacyOrder).mockClear();
    vi.mocked(orderSellerPermission).mockResolvedValue(stop);
    shows();
    expect(await screen.findByTestId("seller-permission")).toHaveTextContent(text);
    expect(screen.queryByTestId("order-buy")).toBeNull();
    expect(document.body).not.toHaveTextContent("Paid with");
    expect(screen.queryByTestId("order-check-again")).toBeNull();
    expect(executeLegacyOrder).not.toHaveBeenCalled();
  });

  it("shows the notice to no other account that signs in, nor again on its own", async () => {
    vi.mocked(orderSellerPermission).mockResolvedValue("off");
    const demo = buyerDemo();
    const onClose = vi.fn();
    const page = (account?: string) => (
      <DemoShell demo={account ? { ...demo, host: { ...demo.host, identity: demoIdentity(account) } } : demo} path="/shop/token/x/42">
        <LegacyOrderBuy name="Vintage Jacket" contractAddress={BOOK.collection} tokenId="42" order={{ id: "order-1", marketplaceAddress: `0x${"1".repeat(40)}`, price: String(PRICE), chainId: 137 }} quoted={null} openedBy={`web3:known:${BOOK.buyer.toLowerCase()}`} onClose={onClose} />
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
    vi.mocked(orderSellerPermission).mockResolvedValueOnce("unread").mockRejectedValueOnce(new Error("offline"));
    shows();
    for (let asked = 1; asked < 3; asked++) {
      await waitFor(() => expect(orderSellerPermission).toHaveBeenCalledTimes(asked));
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
    vi.mocked(orderSellerPermission).mockResolvedValue("on");
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(stopped);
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
    vi.mocked(orderSellerPermission).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    shows();
    await waitFor(() => expect(screen.getByTestId("legacy-order-buy-status")).toHaveTextContent("Checking the listing…"));
    expect(screen.getByTestId("order-buy")).toHaveAttribute("aria-busy", "true");
    vi.mocked(executeLegacyOrder).mockClear();
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    expect(executeLegacyOrder).not.toHaveBeenCalled();
    await act(async () => answer("on"));
    await waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
  });
});

describe("LegacyOrderBuy, closed and opened again while its first check is still being read", () => {
  const [A, B] = [`0x${"0a".repeat(32)}`, `0x${"0b".repeat(32)}`];

  it("buys only the order its own check found", async () => {
    vi.mocked(executeLegacyOrder).mockClear();
    /** Each check waits for its answer, which names the order on chain then. */
    const checks: ((id: string) => Promise<void>)[] = [];
    vi.mocked(orderSellerPermission).mockImplementation(
      ({ found }) =>
        new Promise((resolve) =>
          checks.push(async (id) => {
            Object.assign(found!, { id, seller: BOOK.reseller });
            await act(async () => resolve("on"));
          }),
        ),
    );
    const order = { id: "order-1", marketplaceAddress: `0x${"1".repeat(40)}`, price: PRICE.toString(), chainId: 137 };
    const demo = buyerDemo();
    const page = (opening: number | null) => (
      <DemoShell demo={demo} path={`/shop/token/${BOOK.collection}/42`}>
        {opening === null ? null : <LegacyOrderBuy key={opening} name="Vintage Jacket" contractAddress={BOOK.collection} tokenId="42" order={order} quoted={null} onClose={() => {}} />}
      </DemoShell>
    );
    const { rerender } = render(page(1));
    await waitFor(() => expect(checks).toHaveLength(1));
    rerender(page(null));
    rerender(page(2));
    await waitFor(() => expect(checks).toHaveLength(2));

    // The first opening's answer, for order A, enables nothing here.
    await checks[0]!(A);
    expect(screen.getByTestId("order-buy")).toHaveAttribute("aria-busy", "true");
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    expect(executeLegacyOrder).not.toHaveBeenCalled();
    // By now B took its place, and this review is of B.
    await checks[1]!(B);
    await waitFor(() => expect(screen.getByTestId("order-buy")).not.toHaveAttribute("aria-busy", "true"));
    await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
    expect(executeLegacyOrder).toHaveBeenCalledOnce();
    expect(vi.mocked(executeLegacyOrder).mock.lastCall![0].found).toEqual({ id: B, seller: BOOK.reseller });
  });
});
