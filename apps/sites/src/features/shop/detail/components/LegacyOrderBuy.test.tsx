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
import { executeLegacyOrder } from "../../market/purchase/executeOrder";
import type { ManaWei } from "@shop/model/money";
import { landNetwork } from "@shop/land/contracts";
import { readEstateAsShown, type EstateAsShown } from "@shop/land/estate";
import { BOOK } from "@shop/payment/fixtures";
import { lookAtApproval, lookAtClearing, lookAtSale } from "../../market/purchase/lookAtPurchase";
import LegacyOrderBuy from "./LegacyOrderBuy";
import { learnNonce, resetSentForTests } from "@shop/market/lib/sent";
import { ReviewEndedError } from "@shop/model/review";

// The wallet's side of the order is not under test here: it settles at once with one transaction.
vi.mock("../../market/purchase/executeOrder", () => ({
  executeLegacyOrder: vi.fn(async () => `0x${"f".repeat(64)}`),
}));

/** What the network says of a purchase still confirming: nothing yet, unless a test says so. */
vi.mock("../../market/purchase/lookAtPurchase", () => ({ lookAtSale: vi.fn(), lookAtApproval: vi.fn(), lookAtClearing: vi.fn() }));

vi.mock("@shop/land/estate", async (original) => ({ ...(await original<typeof import("@shop/land/estate")>()), readEstateAsShown: vi.fn() }));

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
const SALE = `0x${"d".repeat(64)}`;

/** The wallet's node knows what it sent, unless a test says otherwise. */
const known = (hash: string) => learnNonce(async () => ({ hash, from: BOOK.buyer, nonce: "0x7" }), hash);

/** The page's hook for a sale still confirming. */
let onPending = vi.fn();

/** Opens the dialog over a page holding a MANA balance, and presses Buy. */
async function buy() {
  onPending = vi.fn();
  const demo = createDemo({ session: "web3" });
  render(
    <DemoShell demo={demo} path={`/shop/token/${BOOK.collection}/42`}>
      <QueryProbe />
      <LegacyOrderBuy
        name="Vintage Jacket"
        contractAddress={BOOK.collection}
        tokenId="42"
        order={{ id: "order-1", marketplaceAddress: `0x${"1".repeat(40)}`, price: "1000000000000000000", chainId: 137 }}
        quoted={null}
        onClose={() => {}}
        onPending={onPending}
        watchMs={5}
      />
    </DemoShell>,
  );
  act(() => void pageQueries!.setQueryData(balance, 10n ** 21n));
  invalidations = vi.spyOn(pageQueries!, "invalidateQueries");
  expect(invalidated(balance)).toBe(false);

  // Enabled once the wallet's network is read.
  expect(screen.getByRole("dialog", { name: "Buy Item — Vintage Jacket" }).tagName).toBe("DIALOG");
  await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
  await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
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
    for (const look of [lookAtSale, lookAtApproval, lookAtClearing]) vi.mocked(look).mockReset().mockResolvedValue("waiting");
  });

  describe("while it is still confirming, keeps checking and moves on by itself", () => {
    const APPROVAL = `0x${"a".repeat(64)}`;
    const approvalStillConfirming = async () => {
      throw new TxPendingError(APPROVAL, "The MANA approval");
    };

    it("a sale that confirms is a purchase completed", async () => {
      vi.mocked(lookAtSale).mockResolvedValueOnce("waiting").mockResolvedValue("confirmed");
      vi.mocked(executeLegacyOrder).mockImplementationOnce(saleStillConfirming);
      await buy();
      expect(within(await screen.findByTestId("order-pending")).getByRole("progressbar", { name: "Checking with the network" })).toBeInTheDocument();
      expect(await screen.findByTestId("order-complete")).toBeInTheDocument();
      expect(screen.queryByTestId("order-pending")).toBeNull();
      expect(vi.mocked(lookAtSale).mock.calls[0]!.slice(1)).toEqual([SALE, { contractAddress: BOOK.collection, tokenId: "42" }, expect.stringMatching(new RegExp(BOOK.buyer, "i"))]);
      // It was sent once: checking asks nothing of the wallet.
      expect(executeLegacyOrder).toHaveBeenCalledOnce();
    });

    it("a sale that reverts says that nothing was bought", async () => {
      vi.mocked(lookAtSale).mockResolvedValue("reverted");
      vi.mocked(executeLegacyOrder).mockImplementationOnce(saleStillConfirming);
      await buy();
      expect(await screen.findByText(/The purchase failed on-chain/)).toBeInTheDocument();
    });

    it("an approval that confirms goes back to the review, where Buy is the buyer's to press again", async () => {
      vi.mocked(lookAtApproval).mockResolvedValue("confirmed");
      vi.mocked(executeLegacyOrder).mockImplementationOnce(approvalStillConfirming);
      await buy();
      expect(await screen.findByTestId("order-buy")).toBeEnabled();
      expect(screen.getAllByText(APPROVAL_CONFIRMED).length).toBeGreaterThan(0);
      expect(executeLegacyOrder).toHaveBeenCalledOnce();
      await act(async () => fireEvent.click(screen.getByTestId("order-buy")));
      expect(executeLegacyOrder).toHaveBeenCalledTimes(2);
      expect(await screen.findByTestId("order-complete")).toBeInTheDocument();
    });

    it("a clearing that confirms goes back to the review, and says that the approval is still to come", async () => {
      vi.mocked(lookAtClearing).mockResolvedValue("confirmed");
      vi.mocked(executeLegacyOrder).mockRejectedValueOnce(new TxPendingError(APPROVAL, "The MANA approval", true));
      await buy();
      expect((await screen.findAllByText(ALLOWANCE_CLEARED)).length).toBeGreaterThan(0);
      expect(screen.getByTestId("order-buy")).toBeEnabled();
      expect(screen.queryByText(APPROVAL_CONFIRMED)).toBeNull();
      expect(lookAtApproval).not.toHaveBeenCalled();
    });

    it.each([
      ["a sale", true, SALE_DROPPED],
      ["an approval", false, APPROVAL_DROPPED],
    ])("%s cancelled in the wallet ends, says that nothing was bought and can be tried again", async (_what, sale, says) => {
      vi.mocked(lookAtSale).mockResolvedValue("dropped");
      for (const look of [lookAtApproval]) vi.mocked(look).mockResolvedValue("dropped");
      vi.mocked(executeLegacyOrder).mockImplementationOnce(sale ? saleStillConfirming : approvalStillConfirming);
      await buy();
      expect(await screen.findByText(says)).toBeInTheDocument();
      expect(screen.queryByTestId("order-complete")).toBeNull();
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
      expect(await screen.findByTestId("order-buy")).toBeEnabled();
      expect(executeLegacyOrder).toHaveBeenCalledOnce();
    });

    it("one whose nonce nobody told says to reload if it was cancelled", async () => {
      resetSentForTests();
      vi.mocked(executeLegacyOrder).mockImplementationOnce(saleStillConfirming);
      await buy();
      expect(await within(await screen.findByTestId("order-pending")).findByText(SALE_STILL_PENDING + RELOAD_IF_CANCELLED)).toBeInTheDocument();
    });

    it("an approval that reverts says so, and that nothing was bought", async () => {
      vi.mocked(lookAtApproval).mockResolvedValue("reverted");
      vi.mocked(executeLegacyOrder).mockImplementationOnce(approvalStillConfirming);
      await buy();
      expect(await screen.findByText(APPROVAL_REVERTED)).toBeInTheDocument();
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
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(new Error("User rejected the request."));
    await buy();
    await screen.findByText(/Nothing was bought/);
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

/** Where the page is: what My items navigates to. */
let here = "";
function LocationProbe() {
  const location = useLocation();
  here = location.pathname + location.search;
  return null;
}

const ORDER = { id: "order-1", marketplaceAddress: `0x${"1".repeat(40)}`, price: "1000000000000000000", chainId: 137 };

/**
 * The dialog over a page that has a control of its own, which Tab must never reach while the dialog is open. `display` is
 * what the dialog shows (a parcel's, say); `walletChainId` the network the wallet is on.
 */
function open({ display, walletChainId, quoted = null }: { display?: { name: string; category?: string }; walletChainId?: number; quoted?: bigint | null } = {}) {
  const demo = createDemo({ session: "web3", ...(walletChainId ? { walletChainId } : {}) });
  render(
    <DemoShell demo={demo} path={`/shop/token/${BOOK.collection}/42`} routes={{ "/shop/my-items": <LocationProbe /> }}>
      <QueryProbe />
      <button type="button">Page action</button>
      <LegacyOrderBuy name="Vintage Jacket" display={display} contractAddress={BOOK.collection} tokenId="42" order={ORDER} quoted={quoted as ManaWei | null} onClose={() => {}} />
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

describe("LegacyOrderBuy from the keyboard and to a screen reader", () => {
  it("Buy pressed from the keyboard keeps the focus in the dialog while the wallet asks, and after the purchase", async () => {
    const user = userEvent.setup();
    const wallet = held<string>();
    vi.mocked(executeLegacyOrder).mockImplementationOnce(async () => wallet.promise);
    const dialog = open();
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    await press(user, screen.getByTestId("order-buy"));
    // Buy and Close are gone while the wallet asks: the focus they held is the dialog's.
    await screen.findByText("Allow the marketplace to use your MANA in your wallet…", { selector: "div" });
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
    await vi.waitFor(() => expect(status).toHaveTextContent("Allow the marketplace to use your MANA in your wallet…"));
    act(() => step("confirming"));
    await vi.waitFor(() => expect(status).toHaveTextContent("Confirm the purchase in your wallet…"));
    await act(async () => wallet.settle(`0x${"f".repeat(64)}`));
    await vi.waitFor(() => expect(status).toHaveTextContent("Purchase complete. Vintage Jacket is on its way to your wallet."));
    // The same region the whole time: a screen reader keeps reading the one it was given.
    expect(status.isConnected).toBe(true);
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

  it("My items after a LAND bought on an order opens the LAND shelf; a wearable's, the wearables", async () => {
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
function Page({ changed = false }: { changed?: boolean }) {
  const [opened, setOpened] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpened(true)}>
        Open
      </button>
      {opened ? (
        <LegacyOrderBuy name="Vintage Jacket" contractAddress={BOOK.collection} tokenId="42" order={ORDER} quoted={null} changed={changed} onClose={() => setOpened(false)} />
      ) : null}
    </>
  );
}

/** Opens the dialog from the page's own button, as a buyer does, and waits for its Buy. */
async function openFromPage(user: ReturnType<typeof userEvent.setup>) {
  const demo = createDemo({ session: "web3" });
  const page = (changed: boolean) => (
    <DemoShell demo={demo} path={`/shop/token/${BOOK.collection}/42`}>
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
    ["after the approval went out", "Your MANA approval went out, but this listing changed or its dialog closed first, so nothing was bought. Review it and buy again."],
  ])("changed while the wallet asks (%s), the press sends nothing more, says so, and offers Cancel alone", async (_when, message) => {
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
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener).toHaveFocus();
  });

  it("unchanged, a failed press offers Try again, whose review buys it with one more sale", async () => {
    const user = userEvent.setup();
    vi.mocked(executeLegacyOrder).mockClear();
    vi.mocked(executeLegacyOrder).mockRejectedValueOnce(new Error("User rejected the request."));
    await openFromPage(user);
    await user.click(screen.getByTestId("order-buy"));
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    await vi.waitFor(() => expect(screen.getByTestId("order-buy")).toBeEnabled());
    await user.click(screen.getByTestId("order-buy"));
    await screen.findByTestId("order-complete");
    expect(executeLegacyOrder).toHaveBeenCalledTimes(2);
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
      <DemoShell demo={createDemo({ session: "web3" })} path={`/shop/token/${estate}/7`}>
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
    expect(executeLegacyOrder).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ fingerprint: FINGERPRINT }));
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
