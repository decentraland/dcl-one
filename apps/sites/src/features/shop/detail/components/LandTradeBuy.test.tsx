// @vitest-environment jsdom
import "../../test-setup";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import { SHOP_QUERY_KEYS } from "@shop/checkout/lib/after-purchase";
import { createDemo, DemoShell } from "../../checkout/demo";
import { ALLOWANCE_CLEARED, APPROVAL_CONFIRMED, APPROVAL_DROPPED, APPROVAL_REVERTED, APPROVAL_STILL_PENDING, RELOAD_IF_CANCELLED, SALE_DROPPED, SALE_STILL_PENDING, TxPendingError, TxRevertedError } from "../../market/lib/tx";
import { TRADE_ASSET, type Trade } from "../../market/lib/trades";
import { buyTradeWithMana } from "../../market/purchase/executeOrder";
import type { ManaWei } from "@shop/model/money";
import { landNetwork } from "@shop/land/contracts";
import { latestOffChainMarketplace } from "@shop/market/lib/contracts";
import { readEstateAsShown } from "@shop/land/estate";
import { BOOK } from "@shop/payment/fixtures";
import { lookAtReceipt } from "../../market/components/useTxWatch";
import { lookAtApproval, lookAtClearing, lookAtSale } from "../../market/purchase/lookAtPurchase";
import LandTradeBuy from "./LandTradeBuy";
import { learnNonce, resetSentForTests } from "@shop/market/lib/sent";
import { ReviewEndedError } from "@shop/model/review";

// The wallet's side of the trade is not under test here: it settles at once with one transaction.
vi.mock("../../market/purchase/executeOrder", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../market/purchase/executeOrder")>()),
  buyTradeWithMana: vi.fn(async () => `0x${"e".repeat(64)}`),
}));

/** What the network says of a purchase still confirming: nothing yet, unless a test says so. */
vi.mock("../../market/purchase/lookAtPurchase", () => ({ lookAtSale: vi.fn(), lookAtApproval: vi.fn(), lookAtClearing: vi.fn() }));
vi.mock("../../market/components/useTxWatch", async (original) => ({ ...(await original<typeof import("../../market/components/useTxWatch")>()), lookAtReceipt: vi.fn() }));

vi.mock("@shop/land/estate", async (original) => ({ ...(await original<typeof import("@shop/land/estate")>()), readEstateAsShown: vi.fn() }));

/** The page's query client, as the dialog's own page holds it. */
let pageQueries: QueryClient | null = null;
function QueryProbe() {
  pageQueries = useQueryClient();
  return null;
}

const PRICE = 10n ** 18n;
/** A LAND listing priced in MANA on Polygon: only what the dialog reads of it. */
const trade = { id: "trade-1", contract: `0x${"4".repeat(40)}`, chainId: 137, sent: [], received: [{ assetType: TRADE_ASSET.ERC20, amount: PRICE.toString() }] } as unknown as Trade;
/** The LAND on sale, as its page keys it (contract in lowercase). */
const LAND = { contractAddress: `0x${"ab".repeat(20)}`, tokenId: "77" };
const contract = LAND.contractAddress;
const buyer = BOOK.buyer.toLowerCase();
const SALE = `0x${"d".repeat(64)}`;

/** What the page holds when Buy is pressed: what a purchase of this LAND makes stale, and what it does not. */
const stale = {
  balance: [SHOP_QUERY_KEYS.manaBalance, buyer, 137],
  owned: ["owned-token", contract, LAND.tokenId, buyer],
};
const untouched = {
  otherParcel: ["owned-token", contract, "78", buyer],
  otherToken: ["owned-token", `0x${"6".repeat(40)}`, "9", buyer],
};
/** The wallet's node knows what it sent, unless a test says otherwise. */
const known = (hash: string) => learnNonce(async () => ({ hash, from: BOOK.buyer, nonce: "0x7" }), hash);

/** The page's hook for a sale still confirming. */
let onPending = vi.fn();

/** Opens the dialog over a page holding those queries, and presses Buy. */
async function buy(land?: typeof LAND, listed = trade) {
  onPending = vi.fn();
  const demo = createDemo({ session: "web3" });
  render(
    <DemoShell demo={demo} path="/shop/lands">
      <QueryProbe />
      <LandTradeBuy name="Parcel 1,2" tradeId="trade-1" quoted={PRICE as ManaWei} onClose={() => {}} loadTrade={async () => listed} land={land} onPending={onPending} watchMs={5} />
    </DemoShell>,
  );
  act(() => {
    for (const key of [...Object.values(stale), ...Object.values(untouched)]) pageQueries!.setQueryData(key, null);
  });
  invalidations = vi.spyOn(pageQueries!, "invalidateQueries");
  // Enabled once the listing and the wallet's network are read.
  expect(screen.getByRole("dialog", { name: "Buy Item — Parcel 1,2" }).tagName).toBe("DIALOG");
  await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
  await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
}

/** The page's invalidations since Buy's dialog opened over those queries. */
let invalidations: MockInstance<QueryClient["invalidateQueries"]> | null = null;
/**
 * Whether the page was told to read each key again: an invalidation whose key is a prefix of it. Asked, not read off the
 * cache: the dialog's own MANA balance reads the balance query, and reads it again at once, so it is never left invalidated.
 */
const invalidated = (keys: Record<string, unknown[]>) =>
  Object.fromEntries(
    Object.entries(keys).map(([name, key]) => [
      name,
      invalidations!.mock.calls.some(([filters]) => ((filters as { queryKey?: readonly unknown[] } | undefined)?.queryKey ?? []).every((part, i) => part === key[i])),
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
    for (const look of [lookAtSale, lookAtApproval, lookAtClearing, lookAtReceipt]) vi.mocked(look).mockReset().mockResolvedValue("waiting");
  });

  describe("while it is still confirming, keeps checking and moves on by itself", () => {
    const APPROVAL = `0x${"a".repeat(64)}`;
    const approvalStillConfirming = async () => {
      throw new TxPendingError(APPROVAL, "The MANA approval");
    };

    it("a sale that confirms is a purchase completed", async () => {
      vi.mocked(lookAtSale).mockResolvedValueOnce("waiting").mockResolvedValue("confirmed");
      vi.mocked(buyTradeWithMana).mockImplementationOnce(saleStillConfirming);
      await buy(LAND);
      expect(within(await screen.findByTestId("order-pending")).getByRole("progressbar", { name: "Checking with the network" })).toBeInTheDocument();
      expect(await screen.findByTestId("order-complete")).toBeInTheDocument();
      expect(screen.queryByTestId("order-pending")).toBeNull();
      expect(vi.mocked(lookAtSale).mock.calls[0]!.slice(1)).toEqual([SALE, LAND, expect.stringMatching(new RegExp(BOOK.buyer, "i"))]);
      // It was sent once: checking asks nothing of the wallet.
      expect(buyTradeWithMana).toHaveBeenCalledOnce();
    });

    it("a token that isn't LAND is looked up by what its trade sells", async () => {
      const sold = { assetType: TRADE_ASSET.ERC721, contractAddress: BOOK.collection, tokenId: "42", extra: "" } as const;
      vi.mocked(lookAtSale).mockResolvedValue("confirmed");
      vi.mocked(buyTradeWithMana).mockImplementationOnce(saleStillConfirming);
      await buy(undefined, { ...trade, sent: [sold] });
      expect(await screen.findByTestId("order-complete")).toBeInTheDocument();
      expect(lookAtSale).toHaveBeenCalledWith(137, SALE, sold, expect.stringMatching(new RegExp(BOOK.buyer, "i")));
    });

    it("a sale that reverts says that nothing was bought", async () => {
      vi.mocked(lookAtSale).mockResolvedValue("reverted");
      vi.mocked(buyTradeWithMana).mockImplementationOnce(saleStillConfirming);
      await buy(LAND);
      expect(await screen.findByText(/The purchase failed on-chain/)).toBeInTheDocument();
    });

    it("an approval that confirms goes back to the review, where Buy is the buyer's to press again", async () => {
      vi.mocked(lookAtReceipt).mockResolvedValue("confirmed");
      vi.mocked(buyTradeWithMana).mockImplementationOnce(approvalStillConfirming);
      await buy(LAND);
      expect(await screen.findByTestId("order-buy")).toBeEnabled();
      expect(screen.getAllByText(APPROVAL_CONFIRMED).length).toBeGreaterThan(0);
      expect(buyTradeWithMana).toHaveBeenCalledOnce();
      await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
      expect(buyTradeWithMana).toHaveBeenCalledTimes(2);
      expect(await screen.findByTestId("order-complete")).toBeInTheDocument();
    });

    it.each([
      ["an approval", false, APPROVAL_CONFIRMED, PRICE],
      ["a clearing, with the approval still to come,", true, ALLOWANCE_CLEARED, undefined],
    ])("%s is asked about by what the trade's marketplace may take", async (_what, clears, note, amount) => {
      const marketplace = latestOffChainMarketplace(137).address;
      const look = vi.mocked(clears ? lookAtClearing : lookAtApproval).mockResolvedValue("confirmed");
      vi.mocked(buyTradeWithMana).mockRejectedValueOnce(new TxPendingError(APPROVAL, "The MANA approval", clears));
      await buy(LAND, { ...trade, contract: marketplace });
      expect((await screen.findAllByText(note)).length).toBeGreaterThan(0);
      expect(screen.getByTestId("order-buy")).toBeEnabled();
      expect(look).toHaveBeenCalledWith(137, APPROVAL, expect.stringMatching(new RegExp(BOOK.buyer, "i")), marketplace, ...(amount === undefined ? [] : [amount]));
      expect(clears ? lookAtApproval : lookAtClearing).not.toHaveBeenCalled();
    });

    it.each([
      ["a sale", true, SALE_DROPPED],
      ["an approval", false, APPROVAL_DROPPED],
    ])("%s cancelled in the wallet ends, says that nothing was bought and can be tried again", async (_what, sale, says) => {
      vi.mocked(lookAtSale).mockResolvedValue("dropped");
      for (const look of [lookAtApproval, lookAtReceipt]) vi.mocked(look).mockResolvedValue("dropped");
      vi.mocked(buyTradeWithMana).mockImplementationOnce(sale ? saleStillConfirming : approvalStillConfirming);
      await buy(LAND);
      expect(await screen.findByText(says)).toBeInTheDocument();
      expect(screen.queryByTestId("order-complete")).toBeNull();
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
      expect(await screen.findByTestId("order-buy")).toBeEnabled();
      expect(buyTradeWithMana).toHaveBeenCalledOnce();
    });

    it("one whose nonce nobody told says to reload if it was cancelled", async () => {
      resetSentForTests();
      vi.mocked(buyTradeWithMana).mockImplementationOnce(saleStillConfirming);
      await buy(LAND);
      expect(await within(await screen.findByTestId("order-pending")).findByText(SALE_STILL_PENDING + RELOAD_IF_CANCELLED)).toBeInTheDocument();
    });

    it("an approval that reverts says so, and that nothing was bought", async () => {
      vi.mocked(lookAtReceipt).mockResolvedValue("reverted");
      vi.mocked(buyTradeWithMana).mockImplementationOnce(approvalStillConfirming);
      await buy(LAND);
      expect(await screen.findByText(APPROVAL_REVERTED)).toBeInTheDocument();
    });
  });

  it("Buy is offered only once the loaded trade is the one the dialog shows, never on an earlier order's", async () => {
    const demo = createDemo({ session: "web3" });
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
    const demo = createDemo({ session: "web3" });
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
    // and Cancel closes it.
    expect(screen.getByText(/This purchase changed or was closed before this step, so nothing more was sent\./)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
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

/** Where the page is: what My items navigates to. */
let here = "";
function LocationProbe() {
  const location = useLocation();
  here = location.pathname + location.search;
  return null;
}

/**
 * The dialog over a LAND page that has a control of its own, which Tab must never reach while the dialog is open.
 * `quoted` is the price the page showed; `walletChainId` the network the wallet is on.
 */
function open({ quoted = PRICE, walletChainId, category = "parcel" }: { quoted?: bigint; walletChainId?: number; category?: string } = {}) {
  const demo = createDemo({ session: "web3", ...(walletChainId ? { walletChainId } : {}) });
  render(
    <DemoShell demo={demo} path="/shop/lands" routes={{ "/shop/my-items": <LocationProbe /> }}>
      <QueryProbe />
      <button type="button">Page action</button>
      <LandTradeBuy name="Parcel 1,2" display={{ name: "Parcel 1,2", category }} tradeId="trade-1" quoted={quoted as ManaWei} onClose={() => {}} loadTrade={async () => trade} />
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
    await screen.findByText("Allow the marketplace to use your MANA in your wallet…", { selector: "div" });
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

  it("each step is announced as it comes: the wallet's two asks, then the purchase done", async () => {
    let step!: (step: "approving" | "confirming" | "pending") => void;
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
    await vi.waitFor(() => expect(status).toHaveTextContent("Allow the marketplace to use your MANA in your wallet…"));
    act(() => step("confirming"));
    await vi.waitFor(() => expect(status).toHaveTextContent("Confirm the purchase in your wallet…"));
    await act(async () => wallet.settle(`0x${"e".repeat(64)}`));
    await vi.waitFor(() => expect(status).toHaveTextContent("Purchase complete. Parcel 1,2 is on its way to your wallet."));
    // The same region the whole time: a screen reader keeps reading the one it was given.
    expect(status.isConnected).toBe(true);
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
function Page({ changed = false }: { changed?: boolean }) {
  const [opened, setOpened] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpened(true)}>
        Open
      </button>
      {opened ? (
        <LandTradeBuy name="Parcel 1,2" tradeId="trade-1" quoted={PRICE as ManaWei} loadTrade={async () => trade} changed={changed} onClose={() => setOpened(false)} />
      ) : null}
    </>
  );
}

/** Opens the dialog from the page's own button, as a buyer does, and waits for its Buy. */
async function openFromPage(user: ReturnType<typeof userEvent.setup>) {
  const demo = createDemo({ session: "web3" });
  const page = (changed: boolean) => (
    <DemoShell demo={demo} path="/shop/lands">
      <QueryProbe />
      <Page changed={changed} />
    </DemoShell>
  );
  const view = render(page(false));
  const opener = screen.getByRole("button", { name: "Open" });
  await user.click(opener);
  await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
  return { opener, change: () => view.rerender(page(true)) };
}

/** Closes the open dialog by its X or by Escape. */
async function closeBy(user: ReturnType<typeof userEvent.setup>, way: "X" | "Escape") {
  // The header's X, before a screen's own Close.
  if (way === "X") await user.click(within(screen.getByRole("dialog")).getAllByRole("button", { name: "Close" })[0]!);
  else await user.keyboard("{Escape}");
}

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
    ["after the approval went out", "Your MANA approval went out, but this listing changed or its dialog closed first, so nothing was bought. Review it and buy again."],
  ])("changed while the wallet asks (%s), the press sends nothing more, says so, and offers Cancel alone", async (_when, message) => {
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
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener).toHaveFocus();
  });

  it("unchanged, a failed press offers Try again, whose review buys it with one more sale", async () => {
    const user = userEvent.setup();
    vi.mocked(buyTradeWithMana).mockClear();
    vi.mocked(buyTradeWithMana).mockRejectedValueOnce(new Error("User rejected the request."));
    await openFromPage(user);
    await user.click(screen.getByTestId("order-buy"));
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    await user.click(screen.getByTestId("order-buy"));
    await screen.findByTestId("order-complete");
    expect(buyTradeWithMana).toHaveBeenCalledTimes(2);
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
      <DemoShell demo={createDemo({ session: "web3" })} path="/shop/lands">
        <LandTradeBuy name="Riverside" tradeId="trade-1" quoted={PRICE as ManaWei} onClose={() => {}} loadTrade={async () => trade} land={{ contractAddress: estate, tokenId: "7" }} parcels={parcels} />
      </DemoShell>,
    );
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByTestId("order-buy")).toBeDisabled();
    expect(readEstateAsShown).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chainId: 1 }), estate, "7", parcels, expect.anything());
    fireEvent.click(screen.getByTestId("order-buy"));
    expect(buyTradeWithMana).not.toHaveBeenCalled();
  });
});
