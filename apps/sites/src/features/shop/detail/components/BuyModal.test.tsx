// @vitest-environment jsdom
import "../../test-setup";
// Buy now's dialog over the cart's own fakes (checkout/demo): the screens upstream's BuyModal shows, and that the
// purchase goes through the cart's checkout without ever touching the buyer's cart.
import { fakeChain } from "../../market/testing";
import { payTheFee } from "../../market/components/payFee.testing";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { purchasesArrived, resetConfirmedForTests, updatePurchase, usePurchases } from "../../market/lib/confirmed-sales";
import { CHECKOUT_KEY_PREFIX, manaPaymentLock } from "@shop/checkout/persistenceKeys";
import { StrictMode, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { setSplitPaymentForTests } from "@shop/payment/present";

import type { CartAddInput } from "@shop/cart/store";
import { spentCredits } from "@shop/credits/spentCredits";
import { createDemo, DemoShell, type DemoLine, type DemoScenario } from "../../checkout/demo";
import { marketplaceOn } from "../../market/testing-flags";
import { ShopManaHeldContext } from "@dcl/one-ui/apps/shop/capabilities";
import { stashCartTopUp, takeBuyNowReturn, takePressedCart, takeTopUpReturn } from "../../credits/returns";
import { primeRemoteFlags } from "@dcl/one-ui/apps/shop/remote-flags";
import { requireContracts } from "@/data/lib/shop/checkout/chain/contracts";
import { batchAuthorization, creatorTrade, relayedApproval, resaleTrade, type FakeHandlers } from "@dcl/one-ui/apps/shop/checkout/fakes";
import { getCouponManagerForTrade } from "@dcl/one-ui/apps/shop/checkout/lib/marketplace";
import { ASSET_TYPE, type ListingCoupon } from "@dcl/one-ui/apps/shop/checkout/purchase/encoding";
import { evmAddress } from "@shop/model/address";
import { CHAIN } from "@shop/model/chain";
import { usdCents } from "@shop/model/money";
import type { PurchaseOffer } from "@shop/model/purchase";
import { BOOK, CREATOR_COUPON_ADDRESS, cheapResale, creatorOrder, storeMint, wearableResale } from "@shop/payment/fixtures";
import type { OfferFetcher } from "@shop/cart/revalidate";
import { subscribeShopQueries } from "@shop/discovery/queryCache";
import BuyModal, { resetBuyNowCarts, splitReason } from "./BuyModal";
import { readSplitHold, SPLIT_EXPIRY_CONFIRM_MS, SPLIT_HOLD_MS, splitHoldLine } from "@dcl/one-ui/apps/shop/checkout/purchase/splitHold";

const PATH = "/shop/item/0x00000000000000000000000000000000000000c0/7";

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  resetBuyNowCarts();
});
afterEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  resetBuyNowCarts();
});

type Opts = {
  resume?: { credits: number; lineId?: string; account?: string };
  strict?: boolean;
  tweak?: (demo: ReturnType<typeof createDemo>) => void;
  onResumeUsed?: () => void;
  /** When the server quoted the offer the page showed (epoch ms); the fixture's is long ago. */
  seenAt?: number;
  /** More pages the dialog may lead to. */
  routes?: Record<string, ReactNode>;
  /** The page has moved to another asset or listing since the dialog opened. */
  changed?: boolean;
  /** The token was reported as stolen since the dialog opened. */
  reported?: boolean;
  /** What is bought: a creator's mint unless a test says so. */
  item?: DemoLine;
  onSent?: () => void;
};

function renderBuy(s: Omit<DemoScenario, "lines">, opts: Opts = {}) {
  const demo = createDemo({ ...s, lines: [opts.item ?? { offer: (x) => storeMint(x), name: "Rainbow Hat", rarity: "epic", category: "wearable" }] });
  opts.tweak?.(demo);
  const first = demo.lines[0]!;
  const seen = first.seen && opts.seenAt !== undefined ? { ...first.seen, quotedAt: opts.seenAt } : first.seen;
  const line: CartAddInput = { asset: first.asset, listing: first.listing, display: first.display, seen };
  // The buyer's own cart holds nothing, and Buy now never puts anything in it.
  demo.cart.clear();
  const opened: string[] = [];
  demo.services.openExternal = (url) => void opened.push(url);
  let closed = 0;
  const resume = opts.resume ? { account: opts.resume.account ?? BOOK.buyer.toLowerCase(), lineId: opts.resume.lineId ?? first.id, credits: opts.resume.credits } : null;
  // The page's "moved to another listing", which a test can flip while the dialog is open.
  let setChangedNow: (next: boolean) => void = () => {};
  function Dialog() {
    const [now, set] = useState(opts.changed);
    setChangedNow = set;
    return <BuyModal line={line} returnPath={PATH} resume={resume} onResumeUsed={opts.onResumeUsed} onClose={() => (closed += 1)} changed={now} reported={opts.reported} onSent={opts.onSent} />;
  }
  const dialogOf = (host: typeof demo.host) => (
    <DemoShell demo={{ ...demo, host }} path={PATH} routes={{ "/shop/my-items": <p>MY ITEMS</p>, ...opts.routes }}>
      <Dialog />
    </DemoShell>
  );
  const treeOf = (host: typeof demo.host) => {
    const holding = opts.item ? <ShopManaHeldContext.Provider value={true}>{dialogOf(host)}</ShopManaHeldContext.Provider> : dialogOf(host);
    return opts.strict ? <StrictMode>{holding}</StrictMode> : holding;
  };
  const view = render(treeOf(demo.host));
  return { demo, opened, closed: () => closed, lineId: first.id, holdLine: splitHoldLine(first.asset), unmount: view.unmount, setHost: (host: Partial<typeof demo.host>) => view.rerender(treeOf({ ...demo.host, ...host })), line, setChanged: (next: boolean) => act(() => setChangedNow(next)) };
}

const holdMana = (wei: bigint) => (d: ReturnType<typeof createDemo>) => void d.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, wei);

/** The one credit the split's credits leg takes, signed for the Shop's own manager. */
// The node's answer for a Credits part of the demo's 2.3 MANA mint: the part's share of its MANA,
// floor(2.3 MANA * creditsCents / usdPriceCents), charged at the part's cents.
const STORE_PRICE_WEI = 2_300n * 10n ** 15n;
const singleCredit: NonNullable<FakeHandlers["authorizeCredit"]> = ({ body }) => {
  const { usdPriceCents, creditsCents } = body as { usdPriceCents: number; creditsCents?: number };
  const cents = creditsCents ?? usdPriceCents;
  const value = ((STORE_PRICE_WEI * BigInt(cents)) / BigInt(usdPriceCents)).toString();
  const one = batchAuthorization([{ usdPriceCents: cents }]);
  const credit = { ...one.credit, amount: value, availableAmount: value };
  return { ...one, credit, maxCreditedValue: value, usdCents: cents };
};

async function settledDialog(): Promise<HTMLElement> {
  const dialog = await screen.findByTestId("buy-modal");
  await waitFor(() => expect(dialog.querySelector("[data-phase]")?.getAttribute("data-phase")).not.toBe("loading"));
  // Short on Credits, the packs are read once the dialog says so.
  await waitFor(() => expect(within(dialog).queryByTestId("credit-packs-loading")).toBeNull());
  return dialog;
}

const authorizations = (demo: ReturnType<typeof createDemo>) => demo.shop.log.filter((r) => r.name === "authorizeCreditBatch");

async function pressBuy(dialog: HTMLElement) {
  const buy = within(dialog).getByTestId("buy-modal-buy");
  await waitFor(() => expect(buy).toBeEnabled());
  await act(async () => fireEvent.click(buy));
}

/** The dialog's price check, answered only when the test says so. */
function heldOffers() {
  let answer: (offers: Record<string, PurchaseOffer | null>) => void = () => {};
  const fetchOffers = vi.fn<OfferFetcher>(() => new Promise((resolve) => (answer = resolve)));
  return { fetchOffers, answer: (offers: Record<string, PurchaseOffer | null>) => act(async () => answer(offers)) };
}

const phaseOf = (dialog: HTMLElement) => dialog.querySelector("[data-phase]")?.getAttribute("data-phase");

// The split (Credits and MANA together) follows its rollout (`dapps-shop-credits-mana-split`), off unless a render says
// on: these tests cover it as it runs once it is offered.
let undoSplit: () => void = () => {};
beforeEach(() => {
  undoSplit = setSplitPaymentForTests(true);
});
afterEach(() => undoSplit());


/** Whether leaving the page now would make the browser ask first (a cancelable beforeunload, cancelled). */
const leaving = () => {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

/** The relay turned it down for its fees: the buyer chooses to pay them. */
const payFee = async () => {
  onTestFinished(fakeChain({}));
  await payTheFee(await screen.findByTestId("purchase-pays", undefined, { timeout: 5000 }));
};

describe("the dialog on a resale, which only MANA pays", () => {
  afterEach(() => resetConfirmedForTests());
  const RESALE: DemoLine = { offer: (x) => wearableResale(x), listing: { tradeId: "trade-resale-1" }, name: "Vintage Jacket", rarity: "epic", category: "wearable" };
  const buyResale = (session: "web2" | "web3", wei: bigint, opts: Opts = {}) => {
    onTestFinished(marketplaceOn());
    return renderBuy({ session, balanceCents: 0 }, { item: RESALE, ...opts, tweak: (d) => {
      holdMana(wei)(d);
      opts.tweak?.(d);
    } });
  };

  it.each(["web2", "web3"] as const)("shows the price and the balance in MANA, and buys it after the approval, with no Credits anywhere (%s)", async (session) => {
    const onSent = vi.fn();
    const { demo } = buyResale(session, 10n ** 21n, { onSent });
    const dialog = await settledDialog();
    expect(dialog).toHaveAccessibleName("Buy Item — Vintage Jacket");
    expect(within(dialog).getByTestId("buy-modal-asset")).toHaveTextContent(/2/);
    expect(dialog).toHaveTextContent("Paid with MANA on Polygon.");
    expect(dialog.textContent!.includes("There's no network fee.")).toBe(session === "web2");
    expect(dialog).not.toHaveTextContent(/credit/i);
    expect(within(dialog).queryByTestId("payment-method-step")).toBeNull();
    expect(within(dialog).queryByTestId("credit-packs")).toBeNull();
    expect(onSent).not.toHaveBeenCalled();
    await pressBuy(dialog);
    const approve = await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 });
    await act(async () => fireEvent.click(approve));
    expect(await screen.findByTestId("buy-modal-complete", undefined, { timeout: 5000 })).toBeTruthy();
    expect(onSent).toHaveBeenCalled();
    expect(demo.relay.posts.length).toBeGreaterThan(0);
    expect(authorizations(demo)).toHaveLength(0);
    // The buyer's own cart never held it.
    expect(demo.cart.getSnapshot().lines).toEqual([]);
    // My items has it at once.
    expect(renderHook(() => usePurchases()).result.current).toEqual([expect.objectContaining({ kind: "token", standing: "done", account: BOOK.buyer.toLowerCase() })]);
  });

  /** From `end` on the node says the listing is over: its trade reads `status`, and it is offered no more. */
  const endingListing = (status: "cancelled" | "sold") => {
    let over = false;
    const tweak: Opts["tweak"] = (d) => {
      const { resolvers, fetchOffers } = d.services;
      d.services.resolvers = { ...resolvers!, trade: async (line) => {
        const trade = await resolvers!.trade(line);
        return trade && over ? { ...trade, status } : trade;
      } };
      d.services.fetchOffers = async (lines, signal) => (over ? Object.fromEntries(lines.map((l) => [l.id, null])) : fetchOffers!(lines, signal));
    };
    return { tweak, end: () => void (over = true) };
  };

  it.each([
    ["cancelled", "web2"],
    ["cancelled", "web3"],
    ["sold", "web2"],
    ["sold", "web3"],
  ] as const)("a listing %s while the dialog was open: Buy asks for no signature, and the dialog says the item is gone (%s)", async (status, session) => {
    const listing = endingListing(status);
    const { demo } = buyResale(session, 10n ** 21n, { tweak: listing.tweak });
    const dialog = await settledDialog();
    await waitFor(() => expect(within(dialog).getByTestId("buy-modal-buy")).toBeEnabled());
    listing.end();
    await pressBuy(dialog);
    expect(await within(dialog).findByTestId("buy-error", undefined, { timeout: 5000 })).toHaveTextContent("This item is no longer available.");
    expect(screen.queryByTestId("authorize-step-action")).toBeNull();
    expect(demo.wallet.requests.filter((r) => r.method === "eth_signTypedData_v4" || r.method === "eth_sendTransaction")).toEqual([]);
    expect(demo.relay.posts).toHaveLength(0);
  });

  const PERMISSION = `137:${BOOK.collection}:${BOOK.reseller}:${BOOK.marketplace.contract}`.toLowerCase();
  const signed = (demo: ReturnType<typeof createDemo>) => demo.wallet.requests.filter((r) => r.method === "eth_signTypedData_v4" || r.method === "eth_sendTransaction");

  it.each(["web2", "web3"] as const)("whose seller lets no marketplace take it: no Buy, and why (%s)", async (session) => {
    const { demo } = buyResale(session, 10n ** 21n, { tweak: (d) => void d.chain.approvals.set(PERMISSION, false) });
    const dialog = await settledDialog();
    expect(await within(dialog).findByTestId("seller-permission")).toHaveTextContent("The seller isn't selling this item right now.");
    expect(within(dialog).queryByTestId("buy-modal-buy")).toBeNull();
    expect(within(dialog).queryByTestId("order-check-again")).toBeNull();
    expect(dialog).not.toHaveTextContent(/wallet/i);
    expect(signed(demo)).toEqual([]);
  });

  it.each(["web2", "web3"] as const)("that can't be checked: no Buy until Try again reads it (%s)", async (session) => {
    let down = true;
    const { demo } = buyResale(session, 10n ** 21n, { tweak: (d) => {
      const block = d.chain.blockNumber!;
      d.chain.blockNumber = async (...args) => {
        if (down) throw new Error("the RPC is down");
        return block(...args);
      };
    } });
    const dialog = await settledDialog();
    expect(await within(dialog).findByTestId("seller-permission", undefined, { timeout: 5000 })).toHaveTextContent("We couldn't check this listing. Try again in a moment.");
    expect(within(dialog).queryByTestId("buy-modal-buy")).toBeNull();
    down = false;
    fireEvent.click(within(dialog).getByTestId("order-check-again"));
    await waitFor(() => expect(within(dialog).getByTestId("buy-modal-buy")).toBeEnabled());
    expect(signed(demo)).toEqual([]);
  });

  it.each(["web2", "web3"] as const)("whose seller stops selling it with the dialog open: Buy asks for no signature (%s)", async (session) => {
    const { demo } = buyResale(session, 10n ** 21n);
    const dialog = await settledDialog();
    await waitFor(() => expect(within(dialog).getByTestId("buy-modal-buy")).toBeEnabled());
    demo.chain.approvals.set(PERMISSION, false);
    await pressBuy(dialog);
    expect(await within(dialog).findByTestId("buy-error", undefined, { timeout: 5000 })).toHaveTextContent("The seller isn't selling this item right now");
    // Its Close and the head's: nothing to try again.
    expect(within(dialog).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(screen.queryByTestId("authorize-step-action")).toBeNull();
    expect(signed(demo)).toEqual([]);
    expect(demo.relay.posts).toHaveLength(0);
  });

  const ends = [
    ["their permission is off", (chain: ReturnType<typeof createDemo>["chain"]) => void chain.approvals.set(PERMISSION, false), "The seller isn't selling this item right now, so nothing was bought."],
    ["somebody else holds it", (chain: ReturnType<typeof createDemo>["chain"]) => void vi.spyOn(chain.owners, "get").mockReturnValue(`0x${"e".repeat(40)}`), "This item is no longer available, so nothing was bought."],
  ] as const;
  it.each((["web2", "web3"] as const).flatMap((session) => ends.map((end) => [session, ...end] as const)))("that ends at the Authorize step: only Close is left, and nothing is signed (%s, %s)", async (session, _, end, message) => {
    const { demo } = buyResale(session, 10n ** 21n);
    await pressBuy(await settledDialog());
    const approve = await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 });
    end(demo.chain);
    await act(async () => fireEvent.click(approve));
    expect(await screen.findByTestId("buy-error", undefined, { timeout: 5000 })).toHaveTextContent(message);
    for (const name of ["Authorize", "Buy", "Try again", "Cancel"]) expect(screen.queryByRole("button", { name })).toBeNull();
    // The payment's lock and its waiting step went with it.
    await act(async () => fireEvent.click(screen.getAllByRole("button", { name: "Close" }).at(-1)!));
    await waitFor(() => expect(screen.queryByTestId("authorize-step-action")).toBeNull());
    expect(signed(demo)).toEqual([]);
    expect(demo.relay.posts).toHaveLength(0);
  });

  it.each(["web2", "web3"] as const)("that can't be checked at the Authorize step: Authorize tries again (%s)", async (session) => {
    const { demo } = buyResale(session, 10n ** 21n);
    await pressBuy(await settledDialog());
    const approve = await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 });
    const callAt = demo.chain.callAt!;
    demo.chain.callAt = () => Promise.reject(new Error("offline"));
    await act(async () => fireEvent.click(approve));
    expect(await screen.findByTestId("authorize-step-error", undefined, { timeout: 8000 })).toHaveTextContent("We couldn't check this listing, so nothing was bought. Try again in a moment.");
    expect(signed(demo)).toEqual([]);
    expect(demo.relay.posts).toHaveLength(0);
    demo.chain.callAt = callAt;
    await act(async () => fireEvent.click(screen.getByTestId("authorize-step-action")));
    await waitFor(() => expect(signed(demo).length).toBeGreaterThan(0), { timeout: 5000 });
  });

  it("whose seller can't be read once Buy is pressed: it can be tried again", async () => {
    const { demo } = buyResale("web3", 10n ** 21n);
    const dialog = await settledDialog();
    await waitFor(() => expect(within(dialog).getByTestId("buy-modal-buy")).toBeEnabled());
    demo.chain.callAt = () => Promise.reject(new Error("offline"));
    await pressBuy(dialog);
    expect(await within(dialog).findByTestId("buy-error", undefined, { timeout: 8000 })).toHaveTextContent("We couldn't check this listing, so nothing was bought. Try again in a moment.");
    expect(within(dialog).getByRole("button", { name: "Try again" })).toBeEnabled();
    expect(signed(demo)).toEqual([]);
  });

  it("sold by this very purchase, the listing is offered no more: opened again, the dialog still follows the purchase to its end", async () => {
    onTestFinished(marketplaceOn());
    const listing = endingListing("sold");
    const first = renderBuy({ session: "web2", balanceCents: 0, confirm: "none" }, { item: RESALE, tweak: (d) => {
      holdMana(10n ** 21n)(d);
      listing.tweak(d);
    } });
    await pressBuy(await settledDialog());
    fireEvent.click(await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 }));
    await screen.findByTestId("buy-modal-pending", undefined, { timeout: 8000 });
    listing.end();
    first.unmount();
    resetBuyNowCarts();
    const asked = vi.spyOn(first.demo.services, "fetchOffers" as never);
    render(
      <DemoShell demo={first.demo} path={PATH}>
        <ShopManaHeldContext.Provider value={true}>
          <BuyModal line={first.line} returnPath={PATH} onClose={() => {}} />
        </ShopManaHeldContext.Provider>
      </DemoShell>,
    );
    await waitFor(() => expect(asked).toHaveBeenCalled());
    const pending = await screen.findByTestId("buy-modal-pending", undefined, { timeout: 8000 });
    expect(screen.queryByTestId("buy-error")).toBeNull();
    first.demo.relay.state.confirm = "success";
    const check = within(pending).getByRole("button", { name: "Check again" });
    await waitFor(() => expect(check).toBeEnabled(), { timeout: 5000 });
    await act(async () => fireEvent.click(check));
    expect(await screen.findByTestId("buy-modal-complete", undefined, { timeout: 5000 })).toBeTruthy();
  });

  it.each([
    ["reloaded", true, "Your purchase was successful!"],
    ["still open", false, "Your purchase was successful! You can find it in My Items."],
  ])("opened again on a page %s since the press, it says what My items has once the purchase confirms", async (_page, reloaded, says) => {
    onTestFinished(marketplaceOn());
    const listing = endingListing("sold");
    const first = renderBuy({ session: "web2", balanceCents: 0, confirm: "none" }, { item: RESALE, tweak: (d) => {
      holdMana(10n ** 21n)(d);
      listing.tweak(d);
    } });
    await pressBuy(await settledDialog());
    fireEvent.click(await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 }));
    await screen.findByTestId("buy-modal-pending", undefined, { timeout: 8000 });
    const waiting = renderHook(() => usePurchases()).result.current;
    expect(waiting).toEqual([expect.objectContaining({ kind: "token", standing: "sent", hash: expect.any(String) })]);
    listing.end();
    first.unmount();
    resetBuyNowCarts();
    if (reloaded) resetConfirmedForTests();
    const asked = vi.spyOn(first.demo.services, "fetchOffers" as never);
    render(
      <DemoShell demo={first.demo} path={PATH}>
        <ShopManaHeldContext.Provider value={true}>
          <BuyModal line={first.line} returnPath={PATH} onClose={() => {}} />
        </ShopManaHeldContext.Provider>
      </DemoShell>,
    );
    await waitFor(() => expect(asked).toHaveBeenCalled());
    const pending = await screen.findByTestId("buy-modal-pending", undefined, { timeout: 8000 });
    expect(screen.queryByTestId("buy-error")).toBeNull();
    first.demo.relay.state.confirm = "success";
    const check = within(pending).getByRole("button", { name: "Check again" });
    await waitFor(() => expect(check).toBeEnabled(), { timeout: 5000 });
    await act(async () => fireEvent.click(check));
    expect((await screen.findByTestId("buy-modal-complete", undefined, { timeout: 5000 })).textContent).toContain(says);
    await waitFor(() => expect(screen.getByTestId("buy-modal-status").textContent).toBe(says));
    const { result } = renderHook(() => usePurchases());
    expect(result.current).toHaveLength(reloaded ? 0 : 1);
    if (reloaded) return;
    // It says so only while the purchase stands, or once the reads have it.
    const [purchase] = result.current;
    act(() => updatePurchase(purchase!.id, { standing: "undone" }));
    expect(screen.getByTestId("buy-modal-status").textContent).toBe("Your purchase was successful!");
    act(() => updatePurchase(purchase!.id, { standing: "done" }));
    expect(screen.getByTestId("buy-modal-status").textContent).toBe(says);
    act(() => purchasesArrived([purchase!]));
    expect(result.current).toEqual([]);
    expect(screen.getByTestId("buy-modal-status").textContent).toBe(says);
  });

  it("tells a web3 wallet that it also pays the network fee of a price below the relay's minimum, and only of that", async () => {
    buyResale("web3", 10n ** 21n, { item: { ...RESALE, offer: (x) => cheapResale(x) } });
    expect(await settledDialog()).toHaveTextContent("Paid with MANA on Polygon. Your wallet also pays the network fee.");
    cleanup();
    buyResale("web3", 10n ** 21n);
    expect(await settledDialog()).not.toHaveTextContent("network fee");
  });

  it("asks to confirm in the wallet a purchase that the wallet itself sends, until it is sent", async () => {
    const { received } = resaleTrade();
    const cheap = resaleTrade({ received: [{ ...received[0]!, amount: (4n * 10n ** 17n).toString() }] });
    const { demo } = buyResale("web3", 10n ** 21n, { item: { ...RESALE, offer: (x) => cheapResale(x) }, tweak: (d) => void (d.services.resolvers = { ...d.services.resolvers!, trade: async () => cheap }) });
    const request = demo.wallet.request.bind(demo.wallet);
    demo.wallet.request = (async (args: Parameters<typeof request>[0]) => {
      if (args.method === "eth_sendTransaction") demo.wallet.next = "hold";
      return request(args);
    }) as typeof demo.wallet.request;
    await pressBuy(await settledDialog());
    const approve = await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 });
    await act(async () => fireEvent.click(approve));
    await payFee();
    await waitFor(() => expect(demo.wallet.requests.some((r) => r.method === "eth_sendTransaction")).toBe(true), { timeout: 5000 });
    const buying = screen.getByRole("group", { name: "Buy Vintage Jacket" });
    expect(buying).toHaveTextContent("Now confirm the purchase in your wallet: Vintage Jacket for 0.8 MANA.");
    expect(buying).toHaveTextContent("Waiting for your wallet…");
    await act(async () => demo.wallet.release());
    await waitFor(() => expect(buying).toHaveTextContent("Your purchase was sent: Vintage Jacket for 0.8 MANA."));
  });

  it("bought, it leaves the cart it was saved in before; until then it stays there, and so does the rest", async () => {
    const { demo, line } = buyResale("web3", 10n ** 21n);
    const hat = storeMint({ kind: "signedOut" });
    act(() => {
      demo.cart.add({ asset: hat.asset, display: { name: "Rainbow Hat" } });
      demo.cart.add(line);
    });
    const names = () => demo.cart.getSnapshot().lines.map((l) => l.display.name);
    await pressBuy(await settledDialog());
    fireEvent.click(await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 }));
    expect(names()).toEqual(["Rainbow Hat", "Vintage Jacket"]);
    expect(await screen.findByTestId("buy-modal-complete", undefined, { timeout: 5000 })).toBeTruthy();
    expect(names()).toEqual(["Rainbow Hat"]);
  });

  it("sent and still confirming, it is off that cart already: the dialog can be closed then", async () => {
    onTestFinished(marketplaceOn());
    const { demo, line, closed } = renderBuy({ session: "web2", balanceCents: 0, confirm: "none" }, { item: RESALE, tweak: holdMana(10n ** 21n) });
    act(() => void demo.cart.add(line));
    await pressBuy(await settledDialog());
    fireEvent.click(await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 }));
    const pending = await screen.findByTestId("buy-modal-pending", undefined, { timeout: 8000 });
    await waitFor(() => expect(demo.cart.getSnapshot().lines).toEqual([]));
    fireEvent.click(within(pending).getByRole("button", { name: "Close" }));
    expect(closed()).toBe(1);
  });

  it("sent with no receipt, it says that checking again may send the same payment, which then completes it with nothing signed again", async () => {
    onTestFinished(marketplaceOn());
    const { demo } = renderBuy({ session: "web2", balanceCents: 0, confirm: "none" }, { item: RESALE, tweak: holdMana(10n ** 21n) });
    await pressBuy(await settledDialog());
    fireEvent.click(await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 }));
    const pending = await screen.findByTestId("buy-modal-pending", undefined, { timeout: 8000 });
    expect(pending).toHaveTextContent("The network hasn't confirmed this payment yet. Check again to look for it and, if it isn't there, send the same payment once more.");
    const sales = () => demo.relay.posts.map((p) => (p as { transactionData: { params: [string, string] } }).transactionData.params[1]);
    const signed = demo.wallet.requests.filter((r) => r.method === "eth_signTypedData_v4").length;
    const sent = sales();
    demo.relay.state.confirm = "success";
    const check = within(pending).getByRole("button", { name: "Check again" });
    await waitFor(() => expect(check).toBeEnabled());
    await act(async () => fireEvent.click(check));
    expect(await screen.findByTestId("buy-modal-complete", undefined, { timeout: 5000 })).toBeTruthy();
    expect(sales()).toEqual([...sent, sent.at(-1)]);
    expect(demo.wallet.requests.filter((r) => r.method === "eth_signTypedData_v4")).toHaveLength(signed);
  });

  it.each([
    ["accepts it", 200, 0],
    ["refuses it", 400, 1],
  ])("the page left while the sale is on its way: it is off that cart only once the relay %s", async (_what, status, left) => {
    onTestFinished(marketplaceOn());
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    let sales = 0;
    const { demo, line, unmount } = renderBuy({ session: "web2", balanceCents: 0, confirm: "none" }, { item: RESALE, tweak: (d) => {
      holdMana(10n ** 21n)(d);
      const post = d.services.fetchImpl!;
      d.services.fetchImpl = (async (...args: Parameters<typeof post>) => {
        if (relayedApproval(JSON.parse(String(args[1]?.body ?? "null")))) return post(...args);
        sales++;
        await answered;
        return status === 200 ? post(...args) : new Response(JSON.stringify({ ok: false, error: "refused" }), { status, headers: { "content-type": "application/json" } });
      }) as typeof post;
    } });
    act(() => void demo.cart.add(line));
    await pressBuy(await settledDialog());
    fireEvent.click(await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 }));
    await waitFor(() => expect(sales).toBe(1), { timeout: 5000 });
    unmount();
    expect(demo.cart.getSnapshot().lines).toHaveLength(1);
    await act(async () => {
      answer();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(demo.cart.getSnapshot().lines).toHaveLength(left);
  });

  it("doesn't wait for the Credits balance, which never pays it", async () => {
    onTestFinished(marketplaceOn());
    renderBuy({ session: "web3", handlers: { userCredits: () => new Promise(() => {}) } }, { item: RESALE, tweak: holdMana(10n ** 21n) });
    const dialog = await settledDialog();
    expect(phaseOf(dialog)).toBe("ready");
    await waitFor(() => expect(within(dialog).getByTestId("buy-modal-buy")).toBeEnabled());
  });

  it("back from a Credits top-up, it waits for a press, since the buyer agreed to no price in MANA", async () => {
    const { demo } = buyResale("web3", 10n ** 21n, { resume: { credits: 1_000 } });
    const dialog = await settledDialog();
    await waitFor(() => expect(within(dialog).getByTestId("buy-modal-buy")).toBeEnabled());
    expect(phaseOf(dialog)).toBe("ready");
    expect(demo.wallet.sent).toEqual([]);
  });

  it("back from a Credits top-up with too little MANA, it says so on its own screen, and offers no pack", async () => {
    buyResale("web3", 10n ** 18n, { resume: { credits: 1_000 } });
    const dialog = await settledDialog();
    expect(await within(dialog).findByTestId("mana-short")).toBeTruthy();
    expect(phaseOf(dialog)).toBe("ready");
    expect(screen.queryByTestId("credit-packs")).toBeNull();
  });

  it.each(["web2", "web3"] as const)("too little MANA says what the buyer has, and Buy waits: no pack of Credits is offered (%s)", async (session) => {
    const { demo } = buyResale(session, 10n ** 18n);
    const dialog = await settledDialog();
    expect(await within(dialog).findByTestId("mana-short")).toHaveTextContent("You have 1 MANA on Polygon, which doesn't cover this price.");
    // Said once: the checkout's own line for it stays out.
    expect(within(dialog).queryByTestId("buy-modal-held")).toBeNull();
    expect(within(dialog).getByTestId("buy-modal-buy")).toBeDisabled();
    expect(phaseOf(dialog)).toBe("ready");
    expect(within(dialog).queryByTestId("credit-packs")).toBeNull();
    expect(demo.relay.posts).toHaveLength(0);
  });

  it("a purchase the wallet declines ends on the failure panel, and Try again goes back to the price in MANA", async () => {
    // The MANA is authorized already, so what the wallet declines is the purchase.
    const { demo } = buyResale("web3", 10n ** 21n, { tweak: (d) => void d.chain.allowances.set(`137:${BOOK.buyer.toLowerCase()}:${BOOK.marketplace.contract.toLowerCase()}`, 10n ** 30n) });
    const dialog = await settledDialog();
    demo.wallet.next = "reject";
    await pressBuy(dialog);
    await waitFor(() => expect(phaseOf(screen.getByTestId("buy-modal"))).toBe("error"), { timeout: 5000 });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(phaseOf(screen.getByTestId("buy-modal"))).toBe("ready"));
    expect(screen.getByTestId("buy-modal-asset")).toHaveTextContent(/2\s*MANA/);
    expect(screen.queryByTestId("credit-packs")).toBeNull();
    expect(demo.relay.posts).toHaveLength(0);
  });

  it("a resale whose price is out says so instead of showing one", async () => {
    const out: DemoLine = { ...RESALE, offer: (x) => {
      const offer = wearableResale(x);
      return { ...offer, quotes: [], unavailable: [{ method: "mana", missing: "manaUsdRate" }] };
    } };
    buyResale("web3", 10n ** 21n, { item: out });
    const dialog = await settledDialog();
    expect(phaseOf(dialog)).toBe("error");
    expect(dialog).not.toHaveTextContent(/0 MANA/);
  });

  it("the page moved to another listing: Buy stays off", async () => {
    const { demo } = buyResale("web3", 10n ** 21n, { changed: true });
    const dialog = await settledDialog();
    expect(within(dialog).getByTestId("purchase-changed")).toBeTruthy();
    expect(within(dialog).getByTestId("buy-modal-buy")).toBeDisabled();
    expect(demo.relay.posts).toHaveLength(0);
  });
});

describe("Buy now's dialog", () => {
  it("the offer the page showed moments ago shows the price at once; Buy waits for the check", async () => {
    const check = heldOffers();
    const { line, lineId } = renderBuy({ session: "web2" }, { seenAt: Date.now(), tweak: (d) => void (d.services.fetchOffers = check.fetchOffers) });
    const dialog = await settledDialog();
    expect(check.fetchOffers).toHaveBeenCalledTimes(1);
    expect(within(dialog).getByRole("heading", { name: /^Buy Item — / })).toBeTruthy();
    expect(within(dialog).getByTestId("buy-modal-asset")).toHaveTextContent("Rainbow Hat");
    expect(within(dialog).getByTestId("buy-modal-buy")).toBeDisabled();
    await check.answer({ [lineId]: line.seen! });
    await waitFor(() => expect(within(dialog).getByTestId("buy-modal-buy")).toBeEnabled());
    expect(within(dialog).queryByTestId("price-changed")).toBeNull();
  });

  it("opened again later with the page's fresh offer, it shows the price at once: the line holds that offer before the check starts", async () => {
    // A first open, long after its offer was quoted: the dialog waits for the check.
    const first = renderBuy({ session: "web2" }, { seenAt: Date.now() - 60_000 });
    await settledDialog();
    first.unmount();

    const check = heldOffers();
    const { line, lineId } = renderBuy({ session: "web2" }, { seenAt: Date.now(), tweak: (d) => void (d.services.fetchOffers = check.fetchOffers) });
    const dialog = await screen.findByTestId("buy-modal");
    await waitFor(() => expect(phaseOf(dialog)).toBe("ready"));
    expect(within(dialog).getByTestId("buy-modal-buy")).toBeDisabled();
    await check.answer({ [lineId]: line.seen! });
    await waitFor(() => expect(within(dialog).getByTestId("buy-modal-buy")).toBeEnabled());
  });

  describe("opened again with a different price than the earlier open", () => {
    /** The fixture's offer with its Credits quote at `cents`. */
    const pricedAt = (offer: NonNullable<CartAddInput["seen"]>, cents: number) => ({
      ...offer,
      quotes: offer.quotes.map((q) => (q.method === "credits" ? { ...q, quoted: usdCents(cents) } : q)),
    });
    /** A first open at 12 Credits long ago, then a second with the page's fresh 6-Credit offer and the check held. */
    async function reopenAtSix() {
      const first = renderBuy({ session: "web2" }, { seenAt: Date.now() - 60_000 });
      await settledDialog();
      const twelve = first.line.seen!;
      first.unmount();
      const check = heldOffers();
      const { lineId } = renderBuy(
        { session: "web2" },
        {
          seenAt: Date.now(),
          tweak: (d) => {
            d.services.fetchOffers = check.fetchOffers;
            Object.assign(d.lines[0]!, { seen: pricedAt(d.lines[0]!.seen!, 60) });
          },
        },
      );
      const dialog = await screen.findByTestId("buy-modal");
      await waitFor(() => expect(phaseOf(dialog)).toBe("ready"));
      expect(within(dialog).getByTestId("buy-modal-asset")).toHaveTextContent("6");
      return { dialog, check, lineId, twelve };
    }

    it("the server pricing it at the earlier open's 12 Credits is a change from the 6 on screen: the notice shows", async () => {
      const { dialog, check, lineId, twelve } = await reopenAtSix();
      await check.answer({ [lineId]: twelve });
      expect(await within(dialog).findByTestId("price-changed")).toBeTruthy();
      expect(within(dialog).getByTestId("buy-modal-asset")).toHaveTextContent("12");
    });

    it("the server confirming the 6 on screen is no change: Buy, no notice", async () => {
      const { dialog, check, lineId, twelve } = await reopenAtSix();
      await check.answer({ [lineId]: pricedAt(twelve, 60) });
      await waitFor(() => expect(within(dialog).getByTestId("buy-modal-buy")).toBeEnabled());
      expect(within(dialog).queryByTestId("price-changed")).toBeNull();
    });
  });

  it("opened on a listing the page has since moved from: Buy stays off once the check answers, and the dialog asks to review again", async () => {
    const check = heldOffers();
    const { line, lineId } = renderBuy({ session: "web2" }, { seenAt: Date.now(), changed: true, tweak: (d) => void (d.services.fetchOffers = check.fetchOffers) });
    const dialog = await settledDialog();
    await check.answer({ [lineId]: line.seen! });
    expect(await within(dialog).findByTestId("purchase-changed")).toHaveTextContent("This listing changed. Close and review it again.");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(within(dialog).getByTestId("buy-modal-buy")).toBeDisabled();
  });

  it("a check still running after a moment says why Buy waits, and the notice goes with the answer", async () => {
    const check = heldOffers();
    const { line, lineId } = renderBuy({ session: "web2" }, { seenAt: Date.now(), tweak: (d) => void (d.services.fetchOffers = check.fetchOffers) });
    const dialog = await settledDialog();
    expect(within(dialog).queryByTestId("buy-modal-quoting")).toBeNull();
    expect(await within(dialog).findByTestId("buy-modal-quoting")).toHaveTextContent("Checking prices and availability…");
    expect(within(dialog).getByTestId("buy-modal-buy")).toBeDisabled();
    await check.answer({ [lineId]: line.seen! });
    await waitFor(() => expect(within(dialog).getByTestId("buy-modal-buy")).toBeEnabled());
    expect(within(dialog).queryByTestId("buy-modal-quoting")).toBeNull();
  });

  it("a check that finds the price changed turns the shown price to the change notice", async () => {
    const check = heldOffers();
    const { line, lineId } = renderBuy({ session: "web2" }, { seenAt: Date.now(), tweak: (d) => void (d.services.fetchOffers = check.fetchOffers) });
    const dialog = await settledDialog();
    const seen = line.seen!;
    await check.answer({ [lineId]: { ...seen, quotes: seen.quotes.map((q) => (q.method === "credits" ? { ...q, quoted: usdCents(135) } : q)) } });
    expect(await within(dialog).findByTestId("price-changed")).toBeTruthy();
    expect(within(dialog).getByTestId("buy-modal-asset")).toHaveTextContent("14");
  });

  it("an offer the page showed long ago waits for the check", async () => {
    const check = heldOffers();
    const { line, lineId } = renderBuy({ session: "web2" }, { tweak: (d) => void (d.services.fetchOffers = check.fetchOffers) });
    const dialog = await screen.findByTestId("buy-modal");
    await waitFor(() => expect(check.fetchOffers).toHaveBeenCalledTimes(1));
    expect(phaseOf(dialog)).toBe("loading");
    await check.answer({ [lineId]: line.seen! });
    await waitFor(() => expect(phaseOf(dialog)).toBe("ready"));
  });

  describe("on a listing the page has moved from, nothing new starts", () => {
    it("the method step: Buy stays off, and pressing it signs, authorizes and sends nothing", async () => {
      const { demo } = renderBuy({ session: "web3" }, { changed: true, seenAt: Date.now(), tweak: holdMana(10n ** 21n) });
      const dialog = await settledDialog();
      const step = await within(dialog).findByTestId("payment-method-step");
      fireEvent.click(within(step).getByRole("checkbox", { name: /^Credits/ }));
      fireEvent.click(within(step).getByRole("checkbox", { name: /^Polygon MANA/ }));
      expect(within(dialog).getByTestId("purchase-changed")).toBeTruthy();
      const confirm = within(step).getByRole("button", { name: "Buy" });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(confirm).toBeDisabled();
      await act(async () => fireEvent.click(confirm));
      expect(screen.queryByTestId("authorize-step-action")).toBeNull();
      expect(demo.relay.posts).toHaveLength(0);
      expect(demo.wallet.sent).toHaveLength(0);
      expect(authorizations(demo)).toHaveLength(0);
    });

    it("back from a top-up: it doesn't finish on its own, says why, and hands the resume back", async () => {
      let used = 0;
      const { demo } = renderBuy({ session: "web2" }, { resume: { credits: 12 }, changed: true, onResumeUsed: () => (used += 1) });
      const dialog = await settledDialog();
      expect(await within(dialog).findByTestId("purchase-changed")).toBeTruthy();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(screen.queryByTestId("buy-modal-complete")).toBeNull();
      expect(authorizations(demo)).toHaveLength(0);
      expect(within(dialog).getByTestId("buy-modal-buy")).toBeDisabled();
      expect(used).toBe(1);
    });

    it.each<[string, Omit<DemoScenario, "lines">, string]>([
      ["with enough Credits", { session: "web2" }, "buy-modal-buy"],
      ["short on Credits", { session: "web2", balanceCents: 30 }, "buy-modal-topup"],
    ])("a token reported as stolen, %s: it says so, and nothing is bought", async (_, scenario, button) => {
      const { demo, opened } = renderBuy(scenario, { reported: true, seenAt: Date.now() });
      const dialog = await settledDialog();
      expect(within(dialog).getByTestId("purchase-changed")).toHaveTextContent("This item was reported as stolen. It can't be bought, sold or rented here.");
      expect(within(dialog).getByTestId(button)).toBeDisabled();
      await act(async () => fireEvent.click(within(dialog).getByTestId(button)));
      expect(authorizations(demo)).toHaveLength(0);
      expect(opened).toEqual([]);
    });

    it("a token reported as stolen, at the method step: it says so, and Buy stays off", async () => {
      renderBuy({ session: "web3" }, { reported: true, seenAt: Date.now(), tweak: holdMana(10n ** 21n) });
      const dialog = await settledDialog();
      const step = await within(dialog).findByTestId("payment-method-step");
      expect(within(dialog).getByTestId("purchase-changed")).toHaveTextContent("This item was reported as stolen. It can't be bought, sold or rented here.");
      expect(within(step).getByRole("button", { name: "Buy" })).toBeDisabled();
    });

    it("short on Credits: no pack checkout is created and nothing leaves for Stripe", async () => {
      const { demo, opened } = renderBuy({ session: "web2", balanceCents: 30 }, { changed: true });
      const dialog = await settledDialog();
      expect(within(dialog).getByTestId("purchase-changed")).toBeTruthy();
      const topUp = within(dialog).getByTestId("buy-modal-topup");
      expect(topUp).toBeDisabled();
      await act(async () => fireEvent.click(topUp));
      expect(opened).toEqual([]);
      expect(demo.shop.log.some((r) => r.name === "createPackOrder")).toBe(false);
      expect(takeBuyNowReturn(PATH, BOOK.buyer, "order-pack_10")).toBeNull();
    });

    it("the page moves while the MANA approval is open: nothing is approved or sent, and Buy stays off", async () => {
      const { demo, setChanged } = renderBuy({ session: "web3" }, { tweak: holdMana(10n ** 21n) });
      const dialog = await settledDialog();
      const step = await within(dialog).findByTestId("payment-method-step");
      fireEvent.click(within(step).getByRole("checkbox", { name: /^Credits/ }));
      fireEvent.click(within(step).getByRole("checkbox", { name: /^Polygon MANA/ }));
      const confirm = within(step).getByRole("button", { name: "Buy" });
      await waitFor(() => expect(confirm).toBeEnabled());
      await act(async () => fireEvent.click(confirm));
      const approve = await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 });
      setChanged(true);
      await act(async () => fireEvent.click(approve));
      await waitFor(() => expect(screen.queryByTestId("authorize-step-action")).toBeNull());
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(screen.queryByTestId("buy-modal-complete")).toBeNull();
      expect(demo.relay.posts).toHaveLength(0);
      expect(demo.wallet.sent).toHaveLength(0);
      expect(authorizations(demo)).toHaveLength(0);
    });

    it("holds a leave question while it asks to authorize the MANA, and lets go once that is closed and the dialog goes", async () => {
      const { unmount } = renderBuy({ session: "web3" }, { tweak: holdMana(10n ** 21n) });
      const dialog = await settledDialog();
      // Choosing how to pay asks nothing of a page being left.
      expect(leaving()).toBe(false);
      const step = await within(dialog).findByTestId("payment-method-step");
      fireEvent.click(within(step).getByRole("checkbox", { name: /^Credits/ }));
      fireEvent.click(within(step).getByRole("checkbox", { name: /^Polygon MANA/ }));
      const confirm = within(step).getByRole("button", { name: "Buy" });
      await waitFor(() => expect(confirm).toBeEnabled());
      await act(async () => fireEvent.click(confirm));
      await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 });
      // The question starts and ends in an effect, which runs just after what is drawn with it.
      await waitFor(() => expect(leaving()).toBe(true));
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await screen.findByTestId("buy-error", undefined, { timeout: 5000 });
      await waitFor(() => expect(leaving()).toBe(false));
      unmount();
      expect(leaving()).toBe(false);
    });

    /** Waits until the wallet has been asked to sign or send, its prompt held open (`next: "hold"`). */
    const walletAsked = (demo: ReturnType<typeof createDemo>) =>
      waitFor(() => expect(demo.wallet.requests.some((r) => r.method === "eth_signTypedData_v4" || r.method === "eth_sendTransaction")).toBe(true), { timeout: 5000 });

    it("the page moves after the wallet is asked to sign the MANA approval: the approval isn't sent, and neither is the sale", async () => {
      const { demo, setChanged } = renderBuy({ session: "web3" }, { tweak: holdMana(10n ** 21n) });
      const dialog = await settledDialog();
      const step = await within(dialog).findByTestId("payment-method-step");
      fireEvent.click(within(step).getByRole("checkbox", { name: /^Credits/ }));
      fireEvent.click(within(step).getByRole("checkbox", { name: /^Polygon MANA/ }));
      const confirm = within(step).getByRole("button", { name: "Buy" });
      await waitFor(() => expect(confirm).toBeEnabled());
      await act(async () => fireEvent.click(confirm));
      const approve = await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 });
      demo.wallet.next = "hold";
      await act(async () => fireEvent.click(approve));
      await walletAsked(demo);
      setChanged(true);
      await act(async () => {
        demo.wallet.release();
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(screen.queryByTestId("buy-modal-complete")).toBeNull();
      expect(demo.relay.posts).toHaveLength(0);
      expect(demo.wallet.sent).toHaveLength(0);
      expect(authorizations(demo)).toHaveLength(0);
    });

    it("the page moves after the wallet is asked to sign the Credits sale: nothing is relayed, and the credit goes back", async () => {
      const { demo, setChanged } = renderBuy({ session: "web3" });
      const dialog = await settledDialog();
      demo.wallet.next = "hold";
      await pressBuy(dialog);
      await walletAsked(demo);
      // The credit was asked for before the wallet: the review still stood then.
      expect(authorizations(demo)).toHaveLength(1);
      setChanged(true);
      await act(async () => {
        demo.wallet.release();
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(screen.queryByTestId("buy-modal-complete")).toBeNull();
      expect(demo.relay.posts).toHaveLength(0);
      expect(demo.wallet.sent).toHaveLength(0);
      expect(demo.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(true);
    });

    it("a Credits signature still held when the dialog goes is never relayed, and its credit goes back", async () => {
      const { demo, unmount } = renderBuy({ session: "web3" });
      const dialog = await settledDialog();
      demo.wallet.next = "hold";
      await pressBuy(dialog);
      await walletAsked(demo);
      expect(authorizations(demo)).toHaveLength(1);
      unmount();
      await act(async () => {
        demo.wallet.release();
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(demo.relay.posts).toHaveLength(0);
      expect(demo.wallet.sent).toHaveLength(0);
      expect(demo.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(true);
    });

    it("a change undone before the wallet answers doesn't bring the attempt back: nothing is relayed without a new confirmation", async () => {
      const { demo, setChanged } = renderBuy({ session: "web3" });
      const dialog = await settledDialog();
      demo.wallet.next = "hold";
      await pressBuy(dialog);
      await walletAsked(demo);
      setChanged(true);
      setChanged(false);
      await act(async () => {
        demo.wallet.release();
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(screen.queryByTestId("buy-modal-complete")).toBeNull();
      expect(demo.relay.posts).toHaveLength(0);
      expect(demo.wallet.sent).toHaveLength(0);
      expect(demo.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(true);
    });

    it("the page moves while the split's approval is open: no credit is authorized and nothing is relayed", async () => {
      const { demo, setChanged } = renderBuy({ session: "web3", balanceCents: 30, handlers: { authorizeCredit: singleCredit } }, { tweak: holdMana(2n * 10n ** 18n) });
      const step = await within(await settledDialog()).findByTestId("payment-method-step");
      const confirm = within(step).getByRole("button", { name: "Buy" });
      await waitFor(() => expect(confirm).toBeEnabled());
      await act(async () => fireEvent.click(confirm));
      const approve = await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 });
      setChanged(true);
      await act(async () => fireEvent.click(approve));
      await waitFor(() => expect(screen.queryByTestId("authorize-step-action")).toBeNull());
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(screen.queryByTestId("buy-modal-complete")).toBeNull();
      expect(demo.shop.log.some((r) => r.name === "authorizeCredit")).toBe(false);
      expect(demo.relay.posts).toHaveLength(0);
      // It ends on the failure panel (the dialog drawn again after the approval step), and its Try again leads back to a
      // step whose Buy stays off.
      const shown = screen.getByTestId("buy-modal");
      expect(within(shown).getByTestId("buy-error")).toBeTruthy();
      fireEvent.click(within(shown).getByRole("button", { name: "Try again" }));
      const again = await screen.findByTestId("payment-method-step");
      expect(within(again).getByRole("button", { name: "Buy" })).toBeDisabled();
      expect(screen.getByTestId("purchase-changed")).toBeTruthy();
    });
  });

  it("a Credits balance that can't be read is a dash in the head, never a 0 nor an amount read out", async () => {
    renderBuy({ session: "web2", handlers: { userCredits: () => ({ status: 503, body: { error: "unavailable" } }) } });
    const dialog = await screen.findByTestId("buy-modal");
    await waitFor(() => expect(within(dialog).getByTestId("buy-modal-balance")).toHaveTextContent(/^My Credits Balance:—$/));
    expect(within(dialog).getByTestId("buy-modal-balance").querySelector(".shop-sr")).toBeNull();
  });

  it("short on Credits with no MANA to pay: Buy Item, the shortfall, the packs that finish it, and Stripe", async () => {
    const { demo, opened, lineId } = renderBuy({ session: "web2", balanceCents: 30 });
    const dialog = await settledDialog();
    expect(within(dialog).getByRole("heading", { name: /^Buy Item — / })).toBeTruthy();
    expect(within(dialog).getByTestId("buy-modal-balance")).toHaveTextContent("My Credits Balance:3");
    expect(within(dialog).getByTestId("buy-modal-balance").querySelector(".shop-sr")).toHaveTextContent(/^3 Credits$/);
    // 115 cents against 30: 85 short, 9 whole Credits.
    expect(within(dialog).getByTestId("buy-modal-insufficient")).toHaveTextContent(/^Insufficient Funds\. You will need to buy 9 Credits to purchase this item\.$/);
    expect(within(dialog).getByTestId("buy-modal-asset")).toHaveTextContent("Rainbow Hat");
    // The packs are one choice of radios, each named by its Credits and described by its price.
    const packs = within(within(dialog).getByTestId("credit-packs")).getAllByRole("radio");
    expect(packs).toHaveLength(4);
    // jsdom's computation drops the space a browser keeps between the figure and its unit.
    ([[40, "($5.99)"], [100, "($11.99)"], [260, "($29.99)"], [540, "($59.99)"]] as const).forEach(([credits, price], i) => {
      expect(packs[i]).toHaveAccessibleName(new RegExp(`^${credits}\\s*Credits$`));
      expect(packs[i]).toHaveAccessibleDescription(price);
    });
    // The cheapest pack that finishes the purchase is picked, and the total follows the pick.
    expect(packs[0]).toBeChecked();
    expect(within(dialog).getByTestId("topup-total")).toHaveTextContent(/\$5\.99 USD$/);
    // The total is the orange coin and the pack's Credits, read once with their unit.
    const total = () => within(dialog).getByTestId("topup-total-credits");
    expect(within(total()).getByText("40", { selector: "[aria-hidden]" })).toBeTruthy();
    expect(total().querySelectorAll(".shop-sr")).toHaveLength(1);
    expect(total().querySelector(".shop-sr")).toHaveTextContent(/^40 Credits$/);
    expect((total().querySelector("img") as HTMLImageElement).src).toMatch(/credits-coin/);
    fireEvent.click(packs[1]!);
    expect(within(total()).getByText("100", { selector: "[aria-hidden]" })).toBeTruthy();
    expect(total().querySelector(".shop-sr")).toHaveTextContent(/^100 Credits$/);
    expect(within(dialog).getByTestId("topup-total")).toHaveTextContent(/\$11\.99 USD$/);
    expect(within(dialog).getByTestId("buy-modal-topup")).toHaveTextContent("Buy Credits");
    fireEvent.click(within(dialog).getByTestId("buy-modal-topup"));
    await waitFor(() => expect(opened).toEqual(["https://checkout.stripe.com/c/pay/demo"]));
    expect(demo.shop.log.find((r) => r.name === "createPackOrder")?.body).toMatchObject({ packId: "pack_10" });
    // Back from Stripe, the credits page sends the buyer to this item for this order's grant, where this tab's record of
    // what they confirmed (this line, 12 Credits, bound to the order) lets the dialog finish.
    expect(takeTopUpReturn(Date.now(), "order-pack_10")?.path).toBe(`${PATH}?buy=resume`);
    expect(takeBuyNowReturn(PATH, BOOK.buyer, "order-pack_10")).toMatchObject({ lineId, credits: 12, orderId: "order-pack_10" });
    expect(authorizations(demo)).toHaveLength(0);
  });

  it("short on Credits with the node's card switch off: the shortfall and why, no packs and no Buy", async () => {
    const { demo } = renderBuy({ session: "web2", balanceCents: 30, cardPurchases: "paused" });
    const dialog = await settledDialog();
    expect(within(dialog).getByTestId("buy-modal-insufficient")).toHaveTextContent("Insufficient Funds. You will need to buy 9 Credits to purchase this item. Buying Credits by card is paused for now.");
    expect(within(dialog).getByTestId("buy-modal-card-closed")).toHaveAttribute("data-card", "paused");
    expect(within(dialog).queryByTestId("credit-packs")).toBeNull();
    expect(within(dialog).queryByTestId("buy-modal-topup")).toBeNull();
    expect(demo.shop.log.some((r) => r.name === "createPackOrder")).toBe(false);
  });

  it("short on Credits, the switch closed after the dialog read it: the node's refusal says why", async () => {
    const refused = { status: 403, body: { ok: false, message: "card purchases are paused", code: "CARD_PURCHASES_PAUSED" } };
    const { demo } = renderBuy({ session: "web2", balanceCents: 30, handlers: { createPackOrder: () => refused } });
    const dialog = await settledDialog();
    fireEvent.click(within(dialog).getByTestId("buy-modal-topup"));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Buying Credits by card is paused for now.");
    expect(demo.shop.log.filter((r) => r.name === "createPackOrder")).toHaveLength(1);
  });

  it("short on Credits by the page's offer: no pack is bought until the check confirms the shortfall", async () => {
    const check = heldOffers();
    const { demo, line, lineId } = renderBuy({ session: "web2", balanceCents: 30 }, { seenAt: Date.now(), tweak: (d) => void (d.services.fetchOffers = check.fetchOffers) });
    const dialog = await settledDialog();
    expect(within(dialog).getByRole("heading", { name: /^Buy Item — / })).toBeTruthy();
    const topUp = within(dialog).getByTestId("buy-modal-topup");
    expect(topUp).toBeDisabled();
    fireEvent.click(topUp);
    expect(await within(dialog).findByTestId("buy-modal-quoting")).toBeTruthy();
    expect(demo.shop.log.filter((r) => r.name === "createPackOrder")).toHaveLength(0);
    // Still short at the checked price: the packs can be bought.
    await check.answer({ [lineId]: line.seen! });
    await waitFor(() => expect(within(dialog).getByTestId("buy-modal-topup")).toBeEnabled());
    expect(within(dialog).queryByTestId("buy-modal-quoting")).toBeNull();
  });

  it("a pack picked during the check that the checked shortfall no longer offers is not bought: the buyer picks again", async () => {
    const check = heldOffers();
    const { demo, line, lineId } = renderBuy({ session: "web2", balanceCents: 30 }, { seenAt: Date.now(), tweak: (d) => void (d.services.fetchOffers = check.fetchOffers) });
    const dialog = await settledDialog();
    const packs = () => within(within(dialog).getByTestId("credit-packs")).getAllByRole("radio");
    fireEvent.click(packs()[0]!);
    expect(packs()[0]).toBeChecked();
    // The checked price leaves 57 Credits short: the 40-Credit pack the buyer picked is no longer offered.
    const seen = line.seen!;
    await check.answer({ [lineId]: { ...seen, quotes: seen.quotes.map((q) => (q.method === "credits" ? { ...q, quoted: usdCents(600) } : q)) } });
    await waitFor(() => expect(packs()).toHaveLength(3));
    [100, 260, 540].forEach((credits, i) => expect(packs()[i]).toHaveAccessibleName(new RegExp(`^${credits}\\s*Credits$`)));
    expect(packs().some((p) => (p as HTMLInputElement).checked)).toBe(false);
    const topUp = within(dialog).getByTestId("buy-modal-topup");
    expect(topUp).toBeDisabled();
    fireEvent.click(topUp);
    expect(demo.shop.log.filter((r) => r.name === "createPackOrder")).toHaveLength(0);

    fireEvent.click(packs()[0]!);
    expect(within(dialog).getByTestId("buy-modal-topup")).toBeEnabled();
    fireEvent.click(within(dialog).getByTestId("buy-modal-topup"));
    await waitFor(() => expect(demo.shop.log.filter((r) => r.name === "createPackOrder").map((r) => r.body)).toEqual([expect.objectContaining({ packId: "pack_10" })]));
  });

  it("short by the page's offer but not at the checked price: the dialog turns to Buy, no pack offered", async () => {
    const check = heldOffers();
    const { demo, line, lineId } = renderBuy({ session: "web2", balanceCents: 30 }, { seenAt: Date.now(), tweak: (d) => void (d.services.fetchOffers = check.fetchOffers) });
    const dialog = await settledDialog();
    expect(within(dialog).getByTestId("buy-modal-topup")).toBeDisabled();
    const seen = line.seen!;
    await check.answer({ [lineId]: { ...seen, quotes: seen.quotes.map((q) => (q.method === "credits" ? { ...q, quoted: usdCents(25) } : q)) } });
    await waitFor(() => expect(within(dialog).getByTestId("buy-modal-buy")).toBeEnabled());
    expect(within(dialog).queryByTestId("buy-modal-topup")).toBeNull();
    expect(demo.shop.log.filter((r) => r.name === "createPackOrder")).toHaveLength(0);
  });

  it("focus stays where the buyer put it while the dialog re-renders: ticking MANA keeps it on that row", async () => {
    renderBuy({ session: "web3" }, { tweak: holdMana(10n ** 21n) });
    const dialog = await settledDialog();
    const mana = within(await within(dialog).findByTestId("payment-method-step")).getByRole("checkbox", { name: /^Polygon MANA/ });
    mana.focus();
    fireEvent.click(mana);
    // The pick re-prices the line: the dialog renders again, more than once.
    await waitFor(() => expect(within(screen.getByTestId("payment-method-step")).getByRole("button", { name: "Buy" })).toBeEnabled());
    expect(document.activeElement).toBe(mana);
  });

  it("under StrictMode the pack checkout still opens", async () => {
    const { opened } = renderBuy({ session: "web2", balanceCents: 30 }, { strict: true });
    const dialog = await settledDialog();
    fireEvent.click(within(dialog).getByTestId("buy-modal-topup"));
    await waitFor(() => expect(opened).toEqual(["https://checkout.stripe.com/c/pay/demo"]));
  });

  it("a listing that changes while the pack checkout is being created: the late answer opens nothing, drops the hand-off, and frees the button", async () => {
    let answer = () => {};
    let asked = false;
    const { opened, setChanged } = renderBuy({
      session: "web2",
      balanceCents: 30,
      handlers: {
        createPackOrder: () =>
          new Promise((r) => {
            asked = true;
            answer = () => r({ orderId: "order-late", url: "https://checkout.stripe.com/c/pay/late" });
          }),
      },
    });
    const dialog = await settledDialog();
    fireEvent.click(within(dialog).getByTestId("buy-modal-topup"));
    // The hand-off left before the order was asked for; the order is out.
    expect(sessionStorage.getItem("dcl-shop-buynow-return:v1")).not.toBeNull();
    await waitFor(() => expect(asked).toBe(true));
    setChanged(true);
    await act(async () => {
      answer();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(opened).toEqual([]);
    expect(sessionStorage.getItem("dcl-shop-buynow-return:v1")).toBeNull();
    expect(takeTopUpReturn()).toBeNull();
    expect(takeBuyNowReturn(PATH, BOOK.buyer, "order-late")).toBeNull();
    // Not stuck on "working": the dialog says why, and its button waits for the listing.
    expect(within(screen.getByTestId("buy-modal")).getByTestId("purchase-changed")).toBeTruthy();
    expect(within(screen.getByTestId("buy-modal")).getByTestId("buy-modal-topup")).toBeDisabled();
  });

  it("closed while the pack checkout is being created: it never leaves, and drops the hand-off", async () => {
    let answer = () => {};
    const { opened, closed } = renderBuy({
      session: "web2",
      balanceCents: 30,
      handlers: { createPackOrder: () => new Promise((r) => (answer = () => r({ orderId: "order-late", url: "https://checkout.stripe.com/c/pay/late" }))) },
    });
    const dialog = await settledDialog();
    fireEvent.click(within(dialog).getByTestId("buy-modal-topup"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(closed()).toBe(1);
    expect(sessionStorage.getItem("dcl-shop-buynow-return:v1")).toBeNull();
    expect(takeTopUpReturn()).toBeNull();
    await act(async () => answer());
    expect(opened).toEqual([]);
  });

  it("enough Credits: Buy Item, and Buy settles through the cart's checkout without touching the buyer's cart", async () => {
    const { demo, closed } = renderBuy({ session: "web2" });
    const dialog = await settledDialog();
    expect(within(dialog).getByRole("heading", { name: /^Buy Item — / })).toBeTruthy();
    expect(within(dialog).getByTestId("buy-modal-asset")).toHaveTextContent("Rainbow Hat");
    expect(within(dialog).queryByTestId("payment-method-step")).toBeNull();
    // One status region from the first render, empty while the buyer reviews, read as the purchase moves.
    const status = within(dialog).getByTestId("buy-modal-status");
    expect(status.textContent).toBe("");
    const said: string[] = [];
    const watch = new MutationObserver(() => said.push(status.textContent ?? ""));
    watch.observe(status, { childList: true, characterData: true, subtree: true });
    // The region speaks once the dialog has been painted, long before anyone presses Buy.
    await act(async () => void (await new Promise((next) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(next))))));
    await pressBuy(dialog);
    expect(await within(dialog).findByTestId("buy-modal-complete", undefined, { timeout: 5000 })).toHaveTextContent("Your purchase was successful!");
    await waitFor(() => expect(within(dialog).getByTestId("buy-modal-complete")).toHaveTextContent("You can find it in My Items."));
    watch.disconnect();
    expect(within(dialog).getByTestId("buy-modal-status")).toBe(status);
    expect(said.filter((t) => t !== "")).toEqual(["Completing transaction...", "Your purchase was successful!"]);
    expect(within(dialog).getAllByRole("status").filter((n) => /successful/.test(n.textContent ?? ""))).toEqual([status]);
    expect(within(dialog).getByRole("heading", { name: /^Purchase complete! — / })).toBeTruthy();
    // The confirmed line, as Figma's purchased item: its card is decorative, read as the item's name.
    expect(within(within(dialog).getByTestId("buy-modal-complete-lines")).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["NewRainbow Hat"]);
    const auth = authorizations(demo)[0]!;
    expect((auth.body as { items: { usdPriceCents: number }[] }).items).toEqual([expect.objectContaining({ usdPriceCents: 115 })]);
    expect(demo.cart.getSnapshot().lines).toEqual([]);
    expect(demo.cart.getSnapshot().checkout).toBeNull();
    // Figma's pair with Try in world for the primary: Continue shopping closes the dialog.
    expect(within(dialog).getByRole("link", { name: /^Try in world/ })).toHaveAttribute("target", "_blank");
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue shopping" }));
    expect(closed()).toBe(1);
    // Its Credits are no longer shown as on hold, here or after a reload.
    expect(JSON.parse(spentCredits(localStorage, BOOK.buyer))).toHaveLength(1);
  });

  it("under StrictMode the item is bought once, one unit", async () => {
    const { demo } = renderBuy({ session: "web2" }, { strict: true });
    const dialog = await settledDialog();
    await pressBuy(dialog);
    await within(dialog).findByTestId("buy-modal-complete", undefined, { timeout: 5000 });
    expect(authorizations(demo)).toHaveLength(1);
    expect((authorizations(demo)[0]!.body as { items: unknown[] }).items).toHaveLength(1);
  });

  it("a buyer holding MANA chooses how to pay on upstream's step: the Credits ticked first, both balances, each row's amount", async () => {
    renderBuy({ session: "web3" }, { tweak: holdMana(10n ** 21n) });
    const dialog = await settledDialog();
    const step = await within(dialog).findByTestId("payment-method-step");
    // The dialog's own header holds the title, the Credits balance and Close (Figma item-mana): the step draws neither.
    expect(within(dialog).getByRole("heading", { name: "Buy Item — Rainbow Hat" })).toBeTruthy();
    expect(within(dialog).getByTestId("buy-modal-balance")).toHaveTextContent(/^My Credits Balance:/);
    expect(within(dialog).getAllByRole("heading")).toHaveLength(1);
    expect(within(dialog).getAllByRole("button", { name: "Close" })).toHaveLength(1);
    expect(within(step).getByTestId("payment-method-asset")).toHaveTextContent("Rainbow Hat");
    const credits = within(step).getByRole("checkbox", { name: /^Credits/ });
    const mana = within(step).getByRole("checkbox", { name: /^Polygon MANA/ });
    expect(credits).toBeChecked();
    expect(mana).not.toBeChecked();
    expect(credits).toHaveAccessibleDescription(/^Credits Balance:\s*10,000\s*Credits\s*12\s*Credits$/);
    expect(mana).toHaveAccessibleDescription(/^MANA Balance:\s*1,000\s*MANA\s*2\.3\s*MANA$/);
    await waitFor(() => expect(within(step).getByRole("button", { name: "Buy" })).toBeEnabled());
  });

  it.each(["web3", "web2"] as const)("MANA ticked alone pays in MANA: the line's method follows the ticks and no Credit is authorized (%s)", async (session) => {
    const { demo } = renderBuy({ session }, { tweak: holdMana(10n ** 21n) });
    const dialog = await settledDialog();
    const step = await within(dialog).findByTestId("payment-method-step");
    fireEvent.click(within(step).getByRole("checkbox", { name: /^Credits/ }));
    // Nothing ticked: nothing to pay with.
    expect(within(step).getByRole("button", { name: "Buy" })).toBeDisabled();
    fireEvent.click(within(step).getByRole("checkbox", { name: /^Polygon MANA/ }));
    expect(within(step).getByRole("checkbox", { name: /^Polygon MANA/ })).toBeChecked();
    expect(demo.cart.getSnapshot().lines).toEqual([]);
    const confirm = within(step).getByRole("button", { name: "Buy" });
    await waitFor(() => expect(confirm).toBeEnabled());
    await act(async () => fireEvent.click(confirm));
    // The buyer approves the MANA spend first, an email account too, then the purchase settles in MANA.
    const approve = await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 });
    await act(async () => fireEvent.click(approve));
    expect(await screen.findByTestId("buy-modal-complete", undefined, { timeout: 5000 })).toBeTruthy();
    // Focus came back into the dialog from the approval step.
    expect(document.activeElement).toBe(screen.getByTestId("buy-modal"));
    // Paid, and not with a Credit: the purchase went out (relayed or from the wallet) with none authorized.
    expect(demo.relay.posts.length + demo.wallet.sent.length).toBeGreaterThan(0);
    expect(authorizations(demo)).toHaveLength(0);
  });

  it("MANA too short to pay stays on the step, disabled, saying so; the Credits still pay", async () => {
    renderBuy({ session: "web3" }, { tweak: holdMana(1n) });
    const dialog = await settledDialog();
    const step = await within(dialog).findByTestId("payment-method-step");
    const mana = within(step).getByRole("checkbox", { name: /^Polygon MANA/ });
    // Disabled, but reachable: its reason is what a keyboard or screen reader user lands on.
    expect(mana).toHaveAttribute("aria-disabled", "true");
    expect(mana).not.toBeDisabled();
    expect(mana).toHaveAccessibleDescription(/Not enough MANA$/);
    fireEvent.click(mana);
    expect(mana).not.toBeChecked();
    expect(within(step).getByRole("checkbox", { name: /^Credits/ })).toBeChecked();
    await waitFor(() => expect(within(step).getByRole("button", { name: "Buy" })).toBeEnabled());
  });

  it("short on Credits, with MANA that covers only the rest: both are ticked, and the split settles in the dialog", async () => {
    // 2 MANA: not the 2.3 the item costs, but more than the 1.7 left once the 3 Credits are spent.
    const { demo } = renderBuy({ session: "web3", balanceCents: 30, handlers: { authorizeCredit: singleCredit } }, { tweak: holdMana(2n * 10n ** 18n) });
    const dialog = await settledDialog();
    const step = await within(dialog).findByTestId("payment-method-step");
    // The Credits do not pay alone, so both are ticked: the split, each row stating its own leg.
    expect(within(step).getByRole("checkbox", { name: /^Credits/ })).toBeChecked();
    expect(within(step).getByRole("checkbox", { name: /^Polygon MANA/ })).toBeChecked();
    expect(within(step).getByTestId("pay-with-credits-amount")).toHaveTextContent("3");
    expect(within(step).getByTestId("pay-with-mana-amount")).toHaveTextContent("1.7");
    const confirm = within(step).getByRole("button", { name: "Buy" });
    await waitFor(() => expect(confirm).toBeEnabled());
    await act(async () => fireEvent.click(confirm));
    // The manager's MANA allowance first, on the dialog's own approval step, then one credit and one transaction.
    await act(async () => fireEvent.click(await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 })));
    expect(await screen.findByTestId("buy-modal-complete", undefined, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByRole("heading", { name: /^Purchase complete! — / })).toBeTruthy();
    const single = demo.shop.log.filter((r) => r.name === "authorizeCredit");
    expect(single).toHaveLength(1);
    // The whole price is what the node checks; the credit is for the 3 Credits alone.
    expect(single[0]!.body).toMatchObject({ usdPriceCents: 115, creditsCents: 30 });
    expect(authorizations(demo)).toHaveLength(0);
    expect(demo.relay.posts.length).toBeGreaterThan(0);
    // The manager is approved exactly the 1.7 MANA shown, never an unlimited allowance.
    const manager = requireContracts(CHAIN.POLYGON).creditsManager!.address.toLowerCase();
    expect(demo.relay.posts.map(relayedApproval).filter((a) => a !== null)).toEqual([{ owner: BOOK.buyer.toLowerCase(), spender: manager, amount: 17n * 10n ** 17n }]);
  });

  it("the window opening sends Shop Started Checkout, before anything is pressed, and the split's purchase is sent once it settles", async () => {
    const events: Array<Record<string, any>> = [];
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/internal/session") return Promise.resolve(Response.json({ sid: "sid-example" }));
      if (!/\/v1\/track$/.test(url)) return real(input, init);
      events.push(JSON.parse(String(init?.body)));
      return Promise.resolve(new Response(null, { status: 200 }));
    });
    Object.assign(window, { __DCL_PUBLIC__: { SHOP_SEGMENT_WRITE_KEY: "shop-key-example" } });
    window.history.replaceState({}, "", PATH);
    onTestFinished(() => {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(window, "__DCL_PUBLIC__");
      window.history.replaceState({}, "", "/");
    });
    renderBuy({ session: "web3", balanceCents: 30, handlers: { authorizeCredit: singleCredit } }, { tweak: holdMana(2n * 10n ** 18n) });
    const dialog = await settledDialog();
    await waitFor(() => expect(events.map((e) => e.event)).toEqual(["Shop Started Checkout"]));
    expect(events[0]!.properties).toMatchObject({ checkout_source: "item_page", cart_size: 1 });
    const step = await within(dialog).findByTestId("payment-method-step");
    const confirm = within(step).getByRole("button", { name: "Buy" });
    await waitFor(() => expect(confirm).toBeEnabled());
    await act(async () => fireEvent.click(confirm));
    await act(async () => fireEvent.click(await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 })));
    expect(await screen.findByTestId("buy-modal-complete", undefined, { timeout: 5000 })).toBeTruthy();
    await waitFor(() => expect(events.filter((e) => e.event === "Shop Completed Purchase")).toHaveLength(1));
    const sale = events.find((e) => e.event === "Shop Completed Purchase")!.properties;
    expect(sale).toMatchObject({ payment_type: "credits_and_mana", items: [{ item_id: "7", price_mana: 1.7 }], value_credits: 12, value_usd: 1.2, value_mana: 1.7, transaction_hash: expect.stringMatching(/^0x/), partial: false });
    expect(events.filter((e) => e.event === "Shop Started Checkout")).toHaveLength(1);
  }, 15_000);

  it("the split isn't started while the cart's payment for the item has no answer: the dialog says to check that one", async () => {
    const { demo, lineId } = renderBuy({ session: "web3", balanceCents: 30, handlers: { authorizeCredit: singleCredit } }, { tweak: holdMana(2n * 10n ** 18n) });
    const buyer = BOOK.buyer.toLowerCase();
    const payment = { to: BOOK.buyer, data: "0xda", nonce: "0", fromBlock: null, firstSentAt: 1, unansweredAt: 1 };
    localStorage.setItem(CHECKOUT_KEY_PREFIX + buyer, JSON.stringify({ id: "cart", account: buyer, createdAt: 1, groups: [{ keyId: "k", lineIds: [lineId], status: "submitted", payment }] }));
    const step = await within(await settledDialog()).findByTestId("payment-method-step");
    await waitFor(() => expect(within(step).getByRole("button", { name: "Buy" })).toBeEnabled());
    await act(async () => fireEvent.click(within(step).getByRole("button", { name: "Buy" })));
    expect(await screen.findByText(/already have a payment for this item waiting for an answer/)).toBeInTheDocument();
    expect(demo.shop.log.filter((r) => r.name === "authorizeCredit")).toEqual([]);
    expect(demo.relay.posts).toEqual([]);
  });

  it("Buy now offers the split only while the page's rollout says so; off, short Credits are a top-up", async () => {
    // Without the tests' switch: only the page's rollout (`dapps-shop-credits-mana-split`) can offer it.
    undoSplit();
    const offered = async (flags: Record<string, boolean>) => {
      primeRemoteFlags(flags);
      renderBuy({ session: "web3", balanceCents: 30, handlers: { authorizeCredit: singleCredit } }, { tweak: holdMana(2n * 10n ** 18n) });
      const dialog = await settledDialog();
      const phase = dialog.querySelector("[data-phase]")?.getAttribute("data-phase");
      const step = within(dialog).queryByTestId("payment-method-step");
      const ticked = (name: RegExp) => (step ? (within(step).queryByRole("checkbox", { name }) as HTMLInputElement | null)?.checked === true : false);
      const both = ticked(/^Credits/) && ticked(/^Polygon MANA/);
      cleanup();
      resetBuyNowCarts();
      return { phase, both };
    };
    try {
      expect(await offered({})).toEqual({ phase: "nofunds", both: false });
      expect(await offered({ "dapps-shop-credits-mana-split": false })).toEqual({ phase: "nofunds", both: false });
      expect(await offered({ "dapps-shop-credits-mana-split": true })).toEqual({ phase: "ready", both: true });
    } finally {
      primeRemoteFlags(null);
    }
  });

  it("the split with the wallet on another account: Buy waits, and the step says why with the cart's way back", async () => {
    let switched = 0;
    renderBuy(
      { session: "web3", balanceCents: 30, walletAccount: "0x00000000000000000000000000000000000000b2", handlers: { authorizeCredit: singleCredit } },
      { tweak: (d) => { holdMana(2n * 10n ** 18n)(d); d.host.onSwitchAccount = () => void (switched += 1); } },
    );
    const dialog = await settledDialog();
    const step = await within(dialog).findByTestId("payment-method-step");
    expect(within(step).getByRole("checkbox", { name: /^Polygon MANA/ })).toBeChecked();
    const held = await within(step).findByTestId("buy-modal-held");
    expect(held).toHaveTextContent("Your wallet is on another account than the one you're signed in with.");
    expect(within(step).getByRole("button", { name: "Buy" })).toBeDisabled();
    fireEvent.click(within(held).getByRole("button", { name: "Sign in with this wallet" }));
    expect(switched).toBe(1);
  });

  it("with both able to pay alone, ticking MANA moves the pick to it instead of leaving both ticked over a dead Buy", async () => {
    renderBuy({ session: "web3" }, { tweak: holdMana(10n ** 21n) });
    const dialog = await settledDialog();
    const step = await within(dialog).findByTestId("payment-method-step");
    fireEvent.click(within(step).getByRole("checkbox", { name: /^Polygon MANA/ }));
    expect(within(step).getByRole("checkbox", { name: /^Polygon MANA/ })).toBeChecked();
    expect(within(step).getByRole("checkbox", { name: /^Credits/ })).not.toBeChecked();
    await waitFor(() => expect(within(step).getByRole("button", { name: "Buy" })).toBeEnabled());
  });

  it("MANA picked and then the Credits again: the line goes back to the Credits, which pay", async () => {
    const { demo } = renderBuy({ session: "web3" }, { tweak: holdMana(10n ** 21n) });
    const dialog = await settledDialog();
    const step = await within(dialog).findByTestId("payment-method-step");
    const buy = within(step).getByRole("button", { name: "Buy" });
    fireEvent.click(within(step).getByRole("checkbox", { name: /^Polygon MANA/ }));
    await waitFor(() => expect(buy).toBeEnabled());
    fireEvent.click(within(step).getByRole("checkbox", { name: /^Credits/ }));
    expect(within(step).getByRole("checkbox", { name: /^Polygon MANA/ })).not.toBeChecked();
    const confirm = within(step).getByRole("button", { name: "Buy" });
    await waitFor(() => expect(confirm).toBeEnabled());
    await act(async () => fireEvent.click(confirm));
    expect(await screen.findByTestId("buy-modal-complete", undefined, { timeout: 5000 })).toBeTruthy();
    expect(authorizations(demo)).toHaveLength(1);
  });

  it("a split held back by another item's purchase names that item, with a link to its page, and asks for nothing", async () => {
    const { demo, line } = renderBuy(
      { session: "web3", balanceCents: 30, handlers: { authorizeCredit: singleCredit } },
      { tweak: holdMana(2n * 10n ** 18n), routes: { "/shop/item/:contract/:itemId": <p>THE OTHER ITEM'S PAGE</p> } },
    );
    // Another item's split, from another tab, its credit still spendable.
    const other = splitHoldLine({ ...line.asset, contract: evmAddress(`0x${"ab".repeat(20)}`) });
    localStorage.setItem(
      `dcl-shop-buynow-split:v1:${BOOK.buyer.toLowerCase()}:${other}`,
      JSON.stringify({ at: Date.now(), attempt: "another", txHash: null, chainId: 137, creditId: `0x${"0f".repeat(32)}`, creditExpiresAt: Math.floor(Date.now() / 1000) + 300, itemName: "Neon Visor" }),
    );
    const dialog = await settledDialog();
    const confirm = within(await within(dialog).findByTestId("payment-method-step")).getByRole("button", { name: "Buy" });
    await waitFor(() => expect(confirm).toBeEnabled());
    await act(async () => fireEvent.click(confirm));
    expect(await within(dialog).findByTestId("buy-error", undefined, { timeout: 5000 })).toHaveTextContent("Your purchase of Neon Visor with Credits and MANA is still confirming.");
    const itemId = line.asset.token.kind === "item" ? line.asset.token.itemId : "";
    expect(within(dialog).getByTestId("buy-error-link")).toHaveTextContent("Open Neon Visor");
    expect(within(dialog).getByTestId("buy-error-link")).toHaveAttribute("href", `/shop/item/0x${"ab".repeat(20)}/${itemId}`);
    expect(screen.queryByTestId("authorize-step-action")).toBeNull();
    expect(demo.shop.log.some((r) => r.name === "authorizeCredit")).toBe(false);
    // It opens that page within the Shop.
    await act(async () => fireEvent.click(within(dialog).getByTestId("buy-error-link")));
    expect(await screen.findByText("THE OTHER ITEM'S PAGE")).toBeTruthy();
  });

  it("during the split's MANA approval nothing closes the dialog: not Escape, not a press outside it; only its close button", async () => {
    const { demo, closed } = renderBuy({ session: "web3", balanceCents: 30, handlers: { authorizeCredit: singleCredit } }, { tweak: holdMana(2n * 10n ** 18n) });
    const dialog = await settledDialog();
    const confirm = within(await within(dialog).findByTestId("payment-method-step")).getByRole("button", { name: "Buy" });
    await waitFor(() => expect(confirm).toBeEnabled());
    await act(async () => fireEvent.click(confirm));
    await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 });
    fireEvent.keyDown(screen.getByTestId("authorize-step-action"), { key: "Escape" });
    expect(closed()).toBe(0);
    expect(screen.getByTestId("authorize-step-action")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(await screen.findByTestId("buy-error")).toHaveTextContent("MANA spending was not approved, so nothing was bought.");
    expect(demo.shop.log.some((r) => r.name === "authorizeCredit")).toBe(false);
  });

  it("the split's second step says what both currencies pay, in the same dialog, while the wallet signs the sale", async () => {
    let answer = () => {};
    let taken = Promise.resolve();
    const slowRelay = (d: ReturnType<typeof createDemo>) => {
      holdMana(2n * 10n ** 18n)(d);
      const relayed = d.services.fetchImpl!;
      d.services.fetchImpl = (async (...args: Parameters<typeof relayed>) => (await taken, relayed(...args))) as typeof relayed;
    };
    const { demo } = renderBuy({ session: "web3", balanceCents: 30, handlers: { authorizeCredit: singleCredit } }, { tweak: slowRelay });
    const dialog = await settledDialog();
    const confirm = within(await within(dialog).findByTestId("payment-method-step")).getByRole("button", { name: "Buy" });
    await waitFor(() => expect(confirm).toBeEnabled());
    await act(async () => fireEvent.click(confirm));
    const authorize = await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 });
    expect(dialog).toHaveAccessibleName("Complete your purchase — Rainbow Hat");
    expect(within(dialog).getByRole("group", { name: "Authorize MANA" })).toHaveTextContent("authorize the Decentraland Credits contract on Polygon to use your MANA for this purchase.");
    // Neither Escape nor a press outside the card is an answer: the purchase stays.
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent.pointerDown(dialog, { clientX: 10, clientY: 10 });
    fireEvent.click(dialog, { clientX: 10, clientY: 10 });
    expect(authorize).toBeInTheDocument();
    const request = demo.wallet.request.bind(demo.wallet);
    let signed = 0;
    demo.wallet.request = (async (args: Parameters<typeof request>[0]) => {
      if (args.method === "eth_signTypedData_v4" && ++signed === 2) demo.wallet.next = "hold";
      return request(args);
    }) as typeof demo.wallet.request;
    await act(async () => fireEvent.click(authorize));
    await waitFor(() => expect(signed).toBe(2), { timeout: 5000 });
    expect(screen.getByTestId("buy-modal")).toBe(dialog);
    expect(within(dialog).getByRole("group", { name: "Buy Rainbow Hat" })).toHaveTextContent(/Now confirm the purchase in your wallet: Rainbow Hat for 3 Credits and [\d.]+ MANA\./);
    // Signed: nothing is left to do in the wallet, while the relay takes the sale to the chain.
    taken = new Promise<void>((resolve) => (answer = resolve));
    await act(async () => demo.wallet.release());
    expect(within(dialog).getByRole("group", { name: "Buy Rainbow Hat" })).toHaveTextContent("Your purchase was sent: Rainbow Hat for 3 Credits");
    await act(async () => answer());
    expect(await screen.findByTestId("buy-modal-complete", undefined, { timeout: 5000 })).toBeTruthy();
  });

  it("the split's second step asks to confirm in the wallet when the wallet itself sends the sale, until it is sent", async () => {
    const { demo } = renderBuy({ session: "web3", balanceCents: 30, handlers: { authorizeCredit: singleCredit } }, { tweak: holdMana(2n * 10n ** 18n) });
    const dialog = await settledDialog();
    const confirm = within(await within(dialog).findByTestId("payment-method-step")).getByRole("button", { name: "Buy" });
    await waitFor(() => expect(confirm).toBeEnabled());
    await act(async () => fireEvent.click(confirm));
    const authorize = await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 });
    const request = demo.wallet.request.bind(demo.wallet);
    let signed = 0;
    demo.wallet.request = (async (args: Parameters<typeof request>[0]) => {
      // The relay takes the authorization, and refuses the signed sale: the wallet is asked to send it.
      if (args.method === "eth_signTypedData_v4" && ++signed === 2) Object.assign(demo.relay.state, { mode: "refuse", refuseStatus: 503 });
      if (args.method === "eth_sendTransaction") demo.wallet.next = "hold";
      return request(args);
    }) as typeof demo.wallet.request;
    await act(async () => fireEvent.click(authorize));
    // The balance and the price beside the fee are in the same currency.
    const pays = await screen.findByTestId("purchase-pays", undefined, { timeout: 5000 });
    expect(screen.getByTestId("buy-modal-balance")).toHaveTextContent(/^My Credits Balance:3/);
    expect(within(pays).getByTestId("buy-modal-asset")).toHaveTextContent(/\d+ Credits/);
    expect(within(pays).getByTestId("buy-modal-asset")).not.toHaveTextContent(/MANA/);
    await payFee();
    await waitFor(() => expect(demo.wallet.requests.some((r) => r.method === "eth_sendTransaction")).toBe(true), { timeout: 5000 });
    const buying = within(dialog).getByRole("group", { name: "Buy Rainbow Hat" });
    expect(buying).toHaveTextContent(/Now confirm the purchase in your wallet: Rainbow Hat for 3 Credits and [\d.]+ MANA\./);
    expect(buying).not.toHaveTextContent("was sent");
    await act(async () => demo.wallet.release());
    await waitFor(() => expect(dialog).toHaveTextContent("Your purchase is still being confirmed."), { timeout: 5000 });
    expect(demo.wallet.sent).toHaveLength(1);
  });

  it("an approval signed after the dialog is gone is neither recorded nor sent, and nothing is bought", async () => {
    const { demo, unmount } = renderBuy({ session: "web3", balanceCents: 30, handlers: { authorizeCredit: singleCredit } }, { tweak: holdMana(2n * 10n ** 18n) });
    const dialog = await settledDialog();
    const confirm = within(await within(dialog).findByTestId("payment-method-step")).getByRole("button", { name: "Buy" });
    await waitFor(() => expect(confirm).toBeEnabled());
    // The wallet holds its signature until the dialog is gone.
    let sign!: () => void;
    const signing = new Promise<void>((resolve) => (sign = resolve));
    const request = demo.wallet.request.bind(demo.wallet);
    let asked = 0;
    demo.wallet.request = (async (args: Parameters<typeof request>[0]) => {
      if (args.method === "eth_signTypedData_v4") {
        asked++;
        await signing;
      }
      return request(args);
    }) as typeof demo.wallet.request;
    await act(async () => fireEvent.click(confirm));
    fireEvent.click(await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 }));
    await waitFor(() => expect(asked).toBe(1), { timeout: 5000 });
    unmount();
    // The wallet signs once the dialog is gone: that approval goes no further, and no grant is left to reconcile.
    await act(async () => {
      sign();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const manager = requireContracts(CHAIN.POLYGON).creditsManager!.address.toLowerCase();
    expect(demo.relay.posts.map(relayedApproval).filter((a) => a !== null)).toEqual([]);
    expect(demo.chain.allowances.get(`${CHAIN.POLYGON}:${BOOK.buyer.toLowerCase()}:${manager}`) ?? 0n).toBe(0n);
    expect(Object.keys(localStorage).filter((k) => k.startsWith("dcl-shop-exact-grant:"))).toEqual([]);
    expect(demo.shop.log.some((r) => r.name === "authorizeCredit")).toBe(false);
  });

  it("confirmed only after the dialog closed, has the Shop's pages read again: they last read before it", async () => {
    const { demo, unmount } = renderBuy({ session: "web2" });
    let answer = () => {};
    const slow = new Promise<void>((resolve) => (answer = resolve));
    const read = demo.chain.receipt;
    const asked = vi.fn();
    demo.chain.receipt = async (...args) => {
      asked();
      await slow;
      return read(...args);
    };
    await pressBuy(await settledDialog());
    await waitFor(() => expect(asked).toHaveBeenCalled());
    const readAgain = vi.fn();
    onTestFinished(subscribeShopQueries(readAgain));
    unmount();
    await act(async () => {});
    expect(readAgain).not.toHaveBeenCalled();
    answer();
    await waitFor(() => expect(readAgain).toHaveBeenCalled());
  });

  it("a split still being confirmed says so, with a Check again that reads its receipt, and can be closed", async () => {
    const { closed } = renderBuy(
      { session: "web3", balanceCents: 30, confirm: "none", handlers: { authorizeCredit: singleCredit } },
      { tweak: holdMana(2n * 10n ** 18n) },
    );
    const dialog = await settledDialog();
    const confirm = within(await within(dialog).findByTestId("payment-method-step")).getByRole("button", { name: "Buy" });
    await waitFor(() => expect(confirm).toBeEnabled());
    await act(async () => fireEvent.click(confirm));
    await act(async () => fireEvent.click(await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 })));
    const pending = await within(screen.getByTestId("buy-modal")).findByTestId("buy-modal-pending", undefined, { timeout: 8000 });
    expect(pending).toHaveTextContent("Your purchase is still being confirmed.");
    // Read out as still confirming, never as done.
    const modal = screen.getByTestId("buy-modal");
    await waitFor(() => expect(within(modal).getByTestId("buy-modal-status")).toHaveTextContent("Your purchase is still being confirmed."));
    expect(modal).not.toHaveTextContent(/successful|Purchase complete/);
    expect(within(pending).getByRole("button", { name: "Check again" })).toBeEnabled();
    fireEvent.click(within(pending).getByRole("button", { name: "Close" }));
    expect(closed()).toBe(1);
  });

  it("a split on a price the review found changed: the first press agrees to the new price and starts nothing", async () => {
    const { demo } = renderBuy(
      { session: "web3", balanceCents: 30, offers: "repriced", handlers: { authorizeCredit: singleCredit } },
      { tweak: holdMana(2n * 10n ** 18n) },
    );
    const dialog = await settledDialog();
    const step = await within(dialog).findByTestId("payment-method-step");
    expect(await within(step).findByTestId("price-changed")).toBeTruthy();
    const confirm = within(step).getByRole("button", { name: "Buy" });
    await waitFor(() => expect(confirm).toBeEnabled());
    await act(async () => fireEvent.click(confirm));
    // Agreed: the notice goes, the step stays, and Buy is there for the press that pays (the demo's chain keeps the
    // old price, so the payment itself is the other split tests').
    await waitFor(() => expect(within(screen.getByTestId("payment-method-step")).queryByTestId("price-changed")).toBeNull());
    expect(screen.queryByTestId("authorize-step-action")).toBeNull();
    expect(demo.shop.log.some((r) => r.name === "authorizeCredit")).toBe(false);
    await waitFor(() => expect(within(screen.getByTestId("payment-method-step")).getByRole("button", { name: "Buy" })).toBeEnabled());
  });

  async function sendSplitThatStaysPending() {
    const first = renderBuy(
      { session: "web3", balanceCents: 30, confirm: "none", handlers: { authorizeCredit: singleCredit } },
      { tweak: holdMana(2n * 10n ** 18n) },
    );
    const dialog = await settledDialog();
    const confirm = within(await within(dialog).findByTestId("payment-method-step")).getByRole("button", { name: "Buy" });
    await waitFor(() => expect(confirm).toBeEnabled());
    await act(async () => fireEvent.click(confirm));
    await act(async () => fireEvent.click(await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 })));
    await within(screen.getByTestId("buy-modal")).findByTestId("buy-modal-pending", undefined, { timeout: 8000 });
    const sent = readSplitHold(BOOK.buyer, first.holdLine);
    expect(sent?.txHash).toBeTruthy();
    expect(sent?.creditId).toBeTruthy();
    // The relayed transaction the chain carries for it, which a dialog opened later reads to tell it is this split.
    const tx = first.demo.chain.transactions.get(sent!.txHash!.toLowerCase())!;
    expect(tx).toBeTruthy();
    first.unmount();
    resetBuyNowCarts();
    return { ...sent!, lineId: first.holdLine, tx };
  }
  /** The chain a dialog opened later reads: the split's own transaction, mined as `status`. */
  const mined = (demo: ReturnType<typeof createDemo>, sent: Awaited<ReturnType<typeof sendSplitThatStaysPending>>, status: "success" | "reverted") => {
    demo.chain.transactions.set(sent.txHash!.toLowerCase(), sent.tx);
    demo.chain.receipts.set(sent.txHash!.toLowerCase(), status);
  };

  it("a split still confirming is remembered: opened again, the dialog shows it confirming and offers no second one", async () => {
    const sent = await sendSplitThatStaysPending();
    renderBuy({ session: "web3", balanceCents: 30, handlers: { authorizeCredit: singleCredit } }, { tweak: holdMana(2n * 10n ** 18n) });
    const again = await screen.findByTestId("buy-modal");
    const pending = await within(again).findByTestId("buy-modal-pending", undefined, { timeout: 5000 });
    expect(pending).toHaveTextContent("Your purchase is still being confirmed.");
    expect(within(again).queryByTestId("payment-method-step")).toBeNull();
    // Not confirmed yet: Check again reads no receipt and leaves it confirming, still held.
    await act(async () => fireEvent.click(within(pending).getByRole("button", { name: "Check again" })));
    expect(within(again).getByTestId("buy-modal-pending")).toBeTruthy();
    expect(readSplitHold(BOOK.buyer, sent.lineId)).not.toBeNull();
  });

  it("Check again on a remembered split reads its receipt: confirmed completes it and releases the item", async () => {
    const sent = await sendSplitThatStaysPending();
    const { demo, holdLine: lineId } = renderBuy({ session: "web3", balanceCents: 30, handlers: { authorizeCredit: singleCredit } }, { tweak: holdMana(2n * 10n ** 18n) });
    const pending = await within(await screen.findByTestId("buy-modal")).findByTestId("buy-modal-pending", undefined, { timeout: 5000 });
    mined(demo, sent, "success");
    await act(async () => fireEvent.click(within(pending).getByRole("button", { name: "Check again" })));
    expect(await screen.findByTestId("buy-modal-complete", undefined, { timeout: 5000 })).toBeTruthy();
    expect(readSplitHold(BOOK.buyer, lineId)).toBeNull();
  });

  it("a split that provably sent nothing, whose record the storage keeps, says what happened beside the notice: never that it is still being confirmed", async () => {
    const { demo } = renderBuy({ session: "web3", balanceCents: 30, handlers: { authorizeCredit: singleCredit } }, { tweak: holdMana(2n * 10n ** 18n) });
    const manager = requireContracts(CHAIN.POLYGON).creditsManager!.address.toLowerCase();
    demo.chain.allowances.set(`${CHAIN.POLYGON}:${BOOK.buyer.toLowerCase()}:${manager}`, 10n ** 21n);
    // The relay refuses it as not sent, and the buyer declines it in the wallet: nothing left.
    demo.relay.state.mode = "refuse";
    demo.wallet.next = "reject";
    const removeItem = Storage.prototype.removeItem;
    const stuck = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (this: Storage, key: string) {
      if (!key.startsWith("dcl-shop-buynow-split:")) return removeItem.call(this, key);
    });
    try {
      const dialog = await settledDialog();
      const confirm = within(await within(dialog).findByTestId("payment-method-step")).getByRole("button", { name: "Buy" });
      await waitFor(() => expect(confirm).toBeEnabled());
      await act(async () => fireEvent.click(confirm));
      const pending = await within(screen.getByTestId("buy-modal")).findByTestId("buy-modal-pending", undefined, { timeout: 5000 });
      expect(pending).toHaveTextContent("The request was cancelled. Nothing was charged.");
      expect(pending).not.toHaveTextContent("Your purchase is still being confirmed");
      expect(screen.getByTestId("buy-modal-check-notice")).toHaveTextContent("This browser couldn't update its record of this purchase. Check again in a moment.");
    } finally {
      stuck.mockRestore();
    }
  });

  it("Check again on a remembered split whose own bytes reverted keeps it held, no credit retired, until the node settles its credit", async () => {
    const sent = await sendSplitThatStaysPending();
    const listed: { status: "PENDING" | "SETTLED"; txHash: string | null } = { status: "PENDING", txHash: null };
    const userPurchases = () => ({ purchases: [{ id: `${sent.creditId}:0`, status: listed.status, usdCents: 30, createdAt: 1, txHash: listed.txHash }], total: 1 });
    const { demo, holdLine: lineId } = renderBuy({ session: "web3", balanceCents: 30, handlers: { authorizeCredit: singleCredit, userPurchases } }, { tweak: holdMana(2n * 10n ** 18n) });
    const modal = await screen.findByTestId("buy-modal");
    const pending = await within(modal).findByTestId("buy-modal-pending", undefined, { timeout: 5000 });
    mined(demo, sent, "reverted");
    await act(async () => fireEvent.click(within(pending).getByRole("button", { name: "Check again" })));
    // That invocation failed, but a sibling of the same terms may have run: still confirming, its credit not given back.
    await waitFor(() => expect(demo.shop.log.some((r) => r.name === "userPurchases")).toBe(true));
    expect(within(modal).getByTestId("buy-modal-pending")).toBeTruthy();
    expect(demo.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(false);
    expect(readSplitHold(BOOK.buyer, lineId)).not.toBeNull();
    // One had: the node settles the credit by it, and Check again completes the purchase.
    const sibling = `0x${"ab".repeat(32)}`;
    demo.chain.transactions.set(sibling, sent.tx);
    demo.chain.receipts.set(sibling, "success");
    Object.assign(listed, { status: "SETTLED", txHash: sibling });
    const again = within(within(modal).getByTestId("buy-modal-pending")).getByRole("button", { name: "Check again" });
    await waitFor(() => expect(again).toBeEnabled());
    await act(async () => fireEvent.click(again));
    expect(await screen.findByTestId("buy-modal-complete", undefined, { timeout: 5000 })).toBeTruthy();
    expect(demo.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(false);
    expect(readSplitHold(BOOK.buyer, lineId)).toBeNull();
  });

  it("past the hold, Check again still reads the receipt: a split that mined meanwhile completes, never offered again", async () => {
    const sent = await sendSplitThatStaysPending();
    const { demo } = renderBuy({ session: "web3", balanceCents: 30, handlers: { authorizeCredit: singleCredit } }, { tweak: holdMana(2n * 10n ** 18n) });
    const pending = await within(await screen.findByTestId("buy-modal")).findByTestId("buy-modal-pending", undefined, { timeout: 5000 });
    mined(demo, sent, "success");
    const later = Date.now() + SPLIT_HOLD_MS + 1;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      await act(async () => fireEvent.click(within(pending).getByRole("button", { name: "Check again" })));
      expect(await screen.findByTestId("buy-modal-complete", undefined, { timeout: 5000 })).toBeTruthy();
    } finally {
      clock.mockRestore();
    }
  });

  it("past the hold with no receipt, time lets nothing go: the node's record of its credit does, once that credit has expired", async () => {
    const sent = await sendSplitThatStaysPending();
    const listed: { status: "PENDING" | "EXPIRED" | null } = { status: null };
    const userPurchases = () => ({
      purchases: listed.status ? [{ id: `${sent.creditId}:0`, status: listed.status, usdCents: 30, createdAt: 1, txHash: null }] : [],
      total: listed.status ? 1 : 0,
    });
    const { demo, holdLine: lineId } = renderBuy({ session: "web3", balanceCents: 30, handlers: { authorizeCredit: singleCredit, userPurchases } }, { tweak: holdMana(2n * 10n ** 18n) });
    const modal = await screen.findByTestId("buy-modal");
    await within(modal).findByTestId("buy-modal-pending", undefined, { timeout: 5000 });
    const checkAgain = async () => {
      await act(async () => fireEvent.click(within(screen.getByTestId("buy-modal-pending")).getByRole("button", { name: "Check again" })));
      // Done reading once the button is back on.
      await waitFor(() => expect(within(screen.getByTestId("buy-modal-pending")).getByRole("button", { name: "Check again" })).toBeEnabled());
    };
    const clock = vi.spyOn(Date, "now").mockReturnValue(Math.max(Date.now() + SPLIT_HOLD_MS, sent.creditExpiresAt! * 1000) + 1);
    try {
      // Not mined, and its credit not listed, then still reserved: nothing says what became of it, so it stays held.
      await checkAgain();
      expect(within(modal).getByTestId("buy-modal-pending")).toBeTruthy();
      listed.status = "PENDING";
      await checkAgain();
      expect(within(modal).getByTestId("buy-modal-pending")).toBeTruthy();
      expect(readSplitHold(BOOK.buyer, lineId)).not.toBeNull();
      // Released unspent: seen so first (still held, and said), then let go once that has lasted the whole grace.
      listed.status = "EXPIRED";
      await checkAgain();
      expect(within(modal).getByTestId("buy-modal-check-notice")).toHaveTextContent(/expired unspent/);
      expect(readSplitHold(BOOK.buyer, lineId)).not.toBeNull();
      clock.mockReturnValue(Math.max(Date.now() + SPLIT_HOLD_MS, sent.creditExpiresAt! * 1000) + SPLIT_EXPIRY_CONFIRM_MS + 2);
      await act(async () => fireEvent.click(within(screen.getByTestId("buy-modal-pending")).getByRole("button", { name: "Check again" })));
      expect(await within(modal).findByTestId("payment-method-step", undefined, { timeout: 5000 })).toBeTruthy();
      expect(demo.shop.log.filter((r) => r.name === "userPurchases").length).toBeGreaterThanOrEqual(4);
    } finally {
      clock.mockRestore();
    }
  });

  it("a split held without a transaction to read shows it confirming with Check again off, until the hold runs out", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { holdLine: lineId } = renderBuy({ session: "web2" });
      cleanup();
      resetBuyNowCarts();
      // The first format's record: a bare timestamp, no hash.
      localStorage.setItem(`dcl-shop-buynow-split:v1:${BOOK.buyer.toLowerCase()}:${lineId}`, String(Date.now()));
      renderBuy({ session: "web3", balanceCents: 30, handlers: { authorizeCredit: singleCredit } }, { tweak: holdMana(2n * 10n ** 18n) });
      const pending = await within(await screen.findByTestId("buy-modal")).findByTestId("buy-modal-pending", undefined, { timeout: 5000 });
      expect(within(pending).getByRole("button", { name: "Check again" })).toBeDisabled();
      // The hold runs out while the dialog is open: Check again comes on and lets the item go.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SPLIT_HOLD_MS + 10);
      });
      const check = within(screen.getByTestId("buy-modal-pending")).getByRole("button", { name: "Check again" });
      expect(check).toBeEnabled();
      await act(async () => fireEvent.click(check));
      expect(await within(screen.getByTestId("buy-modal")).findByTestId("payment-method-step", undefined, { timeout: 5000 })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("MANA picked, failed, and Try again: the step comes back with MANA still ticked", async () => {
    const { demo } = renderBuy(
      { session: "web3" },
      {
        tweak: (d) => {
          holdMana(10n ** 21n)(d);
          // MANA already approved for the store, so the purchase itself is what the wallet declines.
          d.chain.allowances.set(`${CHAIN.POLYGON}:${BOOK.buyer.toLowerCase()}:${BOOK.store.contract.toLowerCase()}`, 10n ** 21n);
        },
      },
    );
    const dialog = await settledDialog();
    const step = await within(dialog).findByTestId("payment-method-step");
    fireEvent.click(within(step).getByRole("checkbox", { name: /^Polygon MANA/ }));
    const buy = within(step).getByRole("button", { name: "Buy" });
    await waitFor(() => expect(buy).toBeEnabled());
    demo.wallet.next = "reject";
    await act(async () => fireEvent.click(buy));
    const failed = await within(screen.getByTestId("buy-modal")).findByTestId("buy-error", undefined, { timeout: 8000 });
    fireEvent.click(within(failed.parentElement!).getByRole("button", { name: "Try again" }));
    const back = await within(screen.getByTestId("buy-modal")).findByTestId("payment-method-step", undefined, { timeout: 5000 });
    expect(within(back).getByRole("checkbox", { name: /^Polygon MANA/ })).toBeChecked();
    expect(within(back).getByRole("checkbox", { name: /^Credits/ })).not.toBeChecked();
  });

  it("a split the wallet declines ends on the failure panel, and Try again goes back to the step", async () => {
    const { demo } = renderBuy({ session: "web3", balanceCents: 30, handlers: { authorizeCredit: singleCredit } }, { tweak: holdMana(2n * 10n ** 18n) });
    const manager = requireContracts(CHAIN.POLYGON).creditsManager!.address.toLowerCase();
    demo.chain.allowances.set(`${CHAIN.POLYGON}:${BOOK.buyer.toLowerCase()}:${manager}`, 10n ** 21n);
    demo.wallet.next = "reject";
    const dialog = await settledDialog();
    const confirm = within(await within(dialog).findByTestId("payment-method-step")).getByRole("button", { name: "Buy" });
    await waitFor(() => expect(confirm).toBeEnabled());
    await act(async () => fireEvent.click(confirm));
    expect(await within(dialog).findByTestId("buy-error", undefined, { timeout: 5000 })).toHaveTextContent("The request was cancelled. Nothing was charged.");
    // The credit it held is released.
    expect(demo.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Try again" }));
    expect(await within(dialog).findByTestId("payment-method-step")).toBeTruthy();
  });

  it("back from a top-up it finishes on its own, at the price the buyer confirmed, and hands the resume back", async () => {
    let used = 0;
    const { demo } = renderBuy({ session: "web2" }, { resume: { credits: 12 }, onResumeUsed: () => (used += 1) });
    expect(await screen.findByTestId("buy-modal-complete", undefined, { timeout: 5000 })).toBeTruthy();
    expect(authorizations(demo)).toHaveLength(1);
    // The page drops it on this call, so a dialog mounted again (an account switched back, a sign-in) never reuses it.
    expect(used).toBe(1);
  });

  it("a purchase still settling survives the dialog and a reload: opened again it shows that one, and Buy is gone", async () => {
    const first = renderBuy({ session: "web2", confirm: "none" });
    const dialog = await settledDialog();
    await pressBuy(dialog);
    await within(dialog).findByTestId("buy-modal-pending", undefined, { timeout: 5000 });
    first.unmount();
    // A reload: the dialogs' carts are gone from memory, their session storage is not.
    resetBuyNowCarts();
    render(
      <DemoShell demo={first.demo} path={PATH}>
        <BuyModal line={first.line} returnPath={PATH} onClose={() => {}} />
      </DemoShell>,
    );
    const again = await screen.findByTestId("buy-modal");
    expect(await within(again).findByTestId("buy-modal-pending", undefined, { timeout: 5000 })).toBeTruthy();
    expect(within(again).queryByTestId("buy-modal-buy")).toBeNull();
    expect(authorizations(first.demo)).toHaveLength(1);
  });

  it("gone any other way while the pack checkout is being created, it drops the hand-off too", async () => {
    const { unmount } = renderBuy({ session: "web2", balanceCents: 30, handlers: { createPackOrder: () => new Promise(() => {}) } });
    const dialog = await settledDialog();
    fireEvent.click(within(dialog).getByTestId("buy-modal-topup"));
    expect(sessionStorage.getItem("dcl-shop-buynow-return:v1")).not.toBeNull();
    unmount();
    expect(sessionStorage.getItem("dcl-shop-buynow-return:v1")).toBeNull();
    expect(takeTopUpReturn()).toBeNull();
  });

  it("back from a top-up at a higher price, it shows the new price and waits for a press", async () => {
    const { demo } = renderBuy({ session: "web2" }, { resume: { credits: 10 } });
    const dialog = await settledDialog();
    expect(within(dialog).getByTestId("price-changed")).toBeTruthy();
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(authorizations(demo)).toHaveLength(0);
    // The press agrees to the price on screen, and that is what is charged.
    await pressBuy(dialog);
    await within(dialog).findByTestId("buy-modal-complete", undefined, { timeout: 5000 });
    expect((authorizations(demo)[0]!.body as { items: { usdPriceCents: number }[] }).items).toEqual([expect.objectContaining({ usdPriceCents: 115 })]);
  });

  it("back from Stripe through the page cache, the pack checkout can be started again", async () => {
    const { opened, unmount } = renderBuy({ session: "web2", balanceCents: 30 });
    const dialog = await settledDialog();
    fireEvent.click(within(dialog).getByTestId("buy-modal-topup"));
    await waitFor(() => expect(opened).toHaveLength(1));
    expect(within(dialog).getByTestId("buy-modal-topup")).toBeDisabled();
    act(() => {
      const shown = new Event("pageshow") as PageTransitionEvent;
      Object.defineProperty(shown, "persisted", { value: true });
      window.dispatchEvent(shown);
    });
    expect(within(dialog).getByTestId("buy-modal-topup")).toBeEnabled();
    // Back on the page, the buyer has not left for Stripe after all: going now drops the hand-off.
    unmount();
    expect(sessionStorage.getItem("dcl-shop-buynow-return:v1")).toBeNull();
  });

  it("back from a top-up at a lower price, it finishes on its own", async () => {
    const { demo } = renderBuy({ session: "web2" }, { resume: { credits: 20 } });
    expect(await screen.findByTestId("buy-modal-complete", undefined, { timeout: 5000 })).toBeTruthy();
    expect(authorizations(demo)).toHaveLength(1);
  });

  it("back from a top-up another account confirmed, it waits for a press", async () => {
    const { demo } = renderBuy({ session: "web2" }, { resume: { credits: 12, account: "0x0000000000000000000000000000000000000002" } });
    await settledDialog();
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(authorizations(demo)).toHaveLength(0);
  });

  it("the higher price stays on screen after the dialog hands the resume back to the page", async () => {
    const { demo, line, lineId } = renderBuy({ session: "web2" }, {});
    cleanup();
    // The page's side: it drops its resume as soon as the dialog reports it used.
    function Page() {
      const [resume, setResume] = useState<{ account: string; lineId: string; credits: number } | null>({ account: BOOK.buyer.toLowerCase(), lineId, credits: 10 });
      return <BuyModal line={line} returnPath={PATH} resume={resume} onResumeUsed={() => setResume(null)} onClose={() => {}} />;
    }
    render(
      <DemoShell demo={demo} path={PATH}>
        <Page />
      </DemoShell>,
    );
    const dialog = await settledDialog();
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(within(dialog).getByTestId("price-changed")).toBeTruthy();
    expect(authorizations(demo)).toHaveLength(0);
  });

  it("a wallet to reconnect: Buy waits, says why, and offers the way back", async () => {
    let connects = 0;
    renderBuy({ session: "web3", noSigner: true }, { tweak: (d) => (d.host.onConnectWallet = () => void (connects += 1)) });
    const dialog = await settledDialog();
    const held = await within(dialog).findByTestId("buy-modal-held");
    expect(held).toHaveTextContent("Connect your wallet again to sign the purchase.");
    expect(within(dialog).getByTestId("buy-modal-buy")).toBeDisabled();
    fireEvent.click(within(held).getByRole("button", { name: "Connect wallet" }));
    expect(connects).toBe(1);
  });

  it("an email account that can't sign: it says why, and Sign in takes the place of Buy, never a wallet", async () => {
    const onSignIn = vi.fn();
    renderBuy({ session: "web2", noSigner: true }, { tweak: (d) => (d.host.onSignIn = onSignIn) });
    const dialog = await settledDialog();
    const held = await within(dialog).findByTestId("buy-modal-held");
    expect(held).toHaveTextContent("Your sign-in can't confirm purchases right now. Sign in again to continue.");
    expect(within(held).queryByRole("button")).toBeNull();
    expect(within(dialog).queryByTestId("buy-modal-buy")).toBeNull();
    expect(within(dialog).getAllByRole("button").map((b) => b.textContent).filter(Boolean)).toEqual(["Cancel", "Sign in"]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    expect(onSignIn).toHaveBeenCalledTimes(1);
    expect(onSignIn).toHaveBeenCalledWith();
  });

  it("an email account with MANA that can't sign: the payment method step offers Sign in too, whatever is ticked", async () => {
    const onSignIn = vi.fn();
    renderBuy({ session: "web2", noSigner: true }, { tweak: (d) => { holdMana(10n ** 21n)(d); d.host.onSignIn = onSignIn; } });
    const step = await within(await settledDialog()).findByTestId("payment-method-step");
    const offersSignIn = () => {
      expect(within(step).getByTestId("buy-modal-held")).toHaveTextContent("Your sign-in can't confirm purchases right now. Sign in again to continue.");
      expect(within(step).getAllByRole("button").map((b) => b.textContent).filter(Boolean)).toEqual(["Cancel", "Sign in"]);
    };
    await waitFor(offersSignIn);
    fireEvent.click(within(step).getByRole("checkbox", { name: /^Polygon MANA/ }));
    await waitFor(offersSignIn);
    expect(within(step).getByRole("checkbox", { name: /^Polygon MANA/ })).toBeChecked();
    fireEvent.click(within(step).getByRole("button", { name: "Sign in" }));
    expect(onSignIn).toHaveBeenCalledTimes(1);
    expect(onSignIn).toHaveBeenCalledWith();
  });

  it.each([
    ["changed", { changed: true }, "This listing changed."],
    ["was reported", { reported: true }, "This item was reported as stolen."],
  ])("an email account that can't sign, on a listing that %s: only the listing's notice, on both screens", async (_, given, notice) => {
    const onSignIn = vi.fn();
    renderBuy({ session: "web2", noSigner: true }, { ...given, tweak: (d) => (d.host.onSignIn = onSignIn) });
    const dialog = await settledDialog();
    expect(within(dialog).getByTestId("purchase-changed")).toHaveTextContent(notice);
    expect(within(dialog).queryByTestId("buy-modal-held")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Sign in" })).toBeNull();
    expect(within(dialog).getByTestId("buy-modal-buy")).toBeDisabled();
    cleanup();
    renderBuy({ session: "web2", noSigner: true }, { ...given, tweak: (d) => { holdMana(10n ** 21n)(d); d.host.onSignIn = onSignIn; } });
    const step = await within(await settledDialog()).findByTestId("payment-method-step");
    expect(await within(step).findByTestId("purchase-changed")).toHaveTextContent(notice);
    await waitFor(() => expect(within(step).getByRole("button", { name: "Buy" })).toBeDisabled());
    expect(within(step).queryByTestId("buy-modal-held")).toBeNull();
    expect(within(step).queryByRole("button", { name: "Sign in" })).toBeNull();
    expect(onSignIn).not.toHaveBeenCalled();
  });

  it("back from a top-up at a higher price with the wallet gone: both the new price and why Buy waits are said", async () => {
    renderBuy({ session: "web3", noSigner: true }, { resume: { credits: 10 } });
    const dialog = await settledDialog();
    expect(await within(dialog).findByTestId("price-changed")).toBeTruthy();
    expect(within(dialog).getByTestId("buy-modal-held")).toHaveTextContent("Connect your wallet again to sign the purchase.");
    expect(within(dialog).getByTestId("buy-modal-buy")).toBeDisabled();
  });

  it("an item sold since the page showed it: the failure panel says so, instead of loading for ever", async () => {
    const { demo } = renderBuy({ session: "web2", offers: "sold" });
    const dialog = await settledDialog();
    expect(within(dialog).getByTestId("buy-error")).toHaveTextContent("This item is no longer available.");
    expect(within(dialog).queryByText(/note on each item/)).toBeNull();
    // Checked again, it is still gone: still said, and nothing was charged.
    fireEvent.click(within(dialog).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(within(dialog).getByTestId("buy-error")).toHaveTextContent("This item is no longer available."));
    expect(authorizations(demo)).toHaveLength(0);
  });

  it("a wallet on another account: says so in the cart's words, with the cart's way back", async () => {
    let switched = 0;
    renderBuy({ session: "web3", walletAccount: "0x00000000000000000000000000000000000000b2" }, { tweak: (d) => (d.host.onSwitchAccount = () => void (switched += 1)) });
    const dialog = await settledDialog();
    const held = await within(dialog).findByTestId("buy-modal-held");
    expect(held).toHaveTextContent("Your wallet switched to another account.");
    fireEvent.click(within(held).getByRole("button", { name: "Sign in with this wallet" }));
    expect(switched).toBe(1);
  });

  it("one nobody knows how it signed in, with a wallet here that isn't its own: signs in again, and reads nothing of the wallet", async () => {
    const signIn = vi.fn();
    renderBuy({ session: "web3", walletAccount: "0x00000000000000000000000000000000000000b2" }, { tweak: (d) => void Object.assign(d.host, { web3Usable: false, onSignIn: signIn }) });
    const dialog = await settledDialog();
    expect(await within(dialog).findByTestId("buy-modal-held")).toHaveTextContent(/^Sign in again to continue\.$/);
    expect(within(dialog).queryByRole("button", { name: /^buy$/i })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign in" }));
    expect(signIn).toHaveBeenCalledOnce();
  });

  it.each([
    ["shares no account", async () => []],
    ["can't be read", async () => Promise.reject(new Error("locked"))],
  ])("one nobody knows how it signed in, with a wallet here that %s: signs in again, on every way to pay, and nothing is authorized", async (_what, accounts) => {
    const { demo } = renderBuy(
      { session: "web3" },
      {
        tweak: (d) => {
          const request = d.wallet.request.bind(d.wallet);
          d.wallet.request = ((call: Parameters<typeof request>[0]) => (call.method === "eth_accounts" ? accounts() : request(call))) as typeof d.wallet.request;
          Object.assign(d.host, { web3Usable: false, onSignIn: vi.fn() });
        },
      },
    );
    const dialog = await settledDialog();
    expect(await within(dialog).findByTestId("buy-modal-sign-in")).toBeEnabled();
    expect(within(dialog).queryByRole("button", { name: /^buy$/i })).toBeNull();
    expect(dialog).not.toHaveTextContent(/wallet/i);
    expect(authorizations(demo)).toHaveLength(0);
    expect(demo.wallet.requests.filter((r) => /sign|send/i.test(r.method))).toEqual([]);
  });

  it("one nobody knows how it signed in: nothing is bought until the wallet here says it is that account, and then it is", async () => {
    let answer!: () => void;
    const { demo } = renderBuy(
      { session: "web3" },
      {
        resume: { credits: 12 },
        tweak: (d) => {
          const request = d.wallet.request.bind(d.wallet);
          const said = new Promise<void>((r) => (answer = r));
          d.wallet.request = ((call: Parameters<typeof request>[0]) => (call.method === "eth_accounts" ? said.then(() => request(call)) : request(call))) as typeof d.wallet.request;
          Object.assign(d.host, { web3Usable: false, onSignIn: vi.fn() });
        },
      },
    );
    const dialog = await screen.findByRole("dialog");
    await act(async () => new Promise((r) => setTimeout(r, 100)));
    expect(authorizations(demo)).toHaveLength(0);
    expect(within(dialog).queryByTestId("buy-modal-sign-in")).toBeNull();
    await act(async () => answer());
    await waitFor(() => expect(authorizations(demo)).toHaveLength(1));
  });

  it.each([
    ["can't be read", () => Promise.reject(new Error("locked")), true],
    ["says nothing", () => new Promise<string[]>(() => {}), false],
  ])("one nobody knows how it signed in, whose wallet gives way to one that %s: the first one's answer isn't the second's, so the purchase queued isn't authorized", async (_what, accounts, asked) => {
    let price!: () => void;
    const priced = new Promise<void>((r) => (price = r));
    const { demo, setHost } = renderBuy(
      { session: "web3" },
      {
        resume: { credits: 12 },
        tweak: (d) => {
          const fetchOffers = d.services.fetchOffers!;
          d.services.fetchOffers = async (...args) => {
            await priced;
            return fetchOffers(...args);
          };
          Object.assign(d.host, { web3Usable: false, onSignIn: vi.fn() });
        },
      },
    );
    await waitFor(() => expect(demo.wallet.requests.some((r) => r.method === "eth_accounts")).toBe(true));
    await act(async () => new Promise((r) => setTimeout(r, 20)));
    const other = { ...demo.wallet, request: (call: Parameters<typeof demo.wallet.request>[0]) => (call.method === "eth_accounts" ? accounts() : demo.wallet.request(call)) } as typeof demo.wallet;
    setHost({ provider: () => other });
    await act(async () => price());
    const dialog = await settledDialog();
    await act(async () => new Promise((r) => setTimeout(r, 100)));
    if (asked) expect(await within(dialog).findByTestId("buy-modal-sign-in")).toBeEnabled();
    else expect(within(dialog).getByTestId("buy-modal-buy")).toBeDisabled();
    expect(authorizations(demo)).toHaveLength(0);
    // It is bought once a wallet here says that it is that account.
    setHost({});
    await waitFor(() => expect(authorizations(demo)).toHaveLength(1));
  });

  it("back from a top-up for another line, it waits for a press", async () => {
    const { demo } = renderBuy({ session: "web2" }, { resume: { credits: 12, lineId: "another-line" } });
    await settledDialog();
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(authorizations(demo)).toHaveLength(0);
  });

  it("never takes the cart's own resume hand-off", async () => {
    stashCartTopUp({ cart: "a x1", account: BOOK.buyer });
    renderBuy({ session: "web2" });
    await settledDialog();
    expect(takePressedCart(BOOK.buyer)).toBe("a x1");
  });

  it("a purchase not confirmed yet says so, can be checked again, and can be closed", async () => {
    const { closed } = renderBuy({ session: "web2", confirm: "none" });
    const dialog = await settledDialog();
    await pressBuy(dialog);
    const pending = await within(dialog).findByTestId("buy-modal-pending", undefined, { timeout: 5000 });
    expect(pending).toHaveTextContent("Your purchase is still being confirmed.");
    expect(within(pending).getByRole("button", { name: "Check again" })).toBeTruthy();
    fireEvent.click(within(pending).getByRole("button", { name: "Close" }));
    expect(closed()).toBe(1);
  });

  it("keeps a throttle visible when checking an unconfirmed payment without resending", async () => {
    const { demo } = renderBuy({ session: "web2", relay: "refuse" });
    Object.assign(demo.relay.state, { refuseStatus: 429, refuseEvidence: false, refuseBody: { code: "rate_limited" } });
    const dialog = await settledDialog();
    await pressBuy(dialog);
    const pending = await within(dialog).findByTestId("buy-modal-pending", undefined, { timeout: 5000 });
    expect(pending).toHaveTextContent("Too many fee-free requests");
    const check = within(pending).getByRole("button", { name: "Check again" });
    fireEvent.click(check);
    await waitFor(() => expect(check).toBeEnabled());
    expect(screen.getByTestId("buy-modal-pending")).toHaveTextContent("Too many fee-free requests");
    expect(demo.relay.posts).toHaveLength(1);
  });

  it("a purchase the relay refuses ends on the cart's failure panel, with a retry and a way out", async () => {
    const { closed } = renderBuy({ session: "web2", relay: "refuse" });
    const dialog = await settledDialog();
    await pressBuy(dialog);
    expect(await within(dialog).findByTestId("buy-error", undefined, { timeout: 5000 })).toHaveTextContent("We couldn't complete your purchase this time.");
    expect(within(dialog).getByRole("heading", { name: /^Oops! Something went wrong — / })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(closed()).toBe(1);
  });

  it("closes from its X, its scrim and Escape while nothing is being paid", async () => {
    const { closed } = renderBuy({ session: "web2" });
    const dialog = await settledDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    fireEvent.keyDown(dialog, { key: "Escape" });
    // A press Modal reads as outside the card. jsdom has no layout, so this checks the handling alone; the backdrop's
    // geometry is CheckoutDialog.browser.test.ts's.
    fireEvent.pointerDown(dialog, { clientX: 10, clientY: 10 });
    fireEvent.click(dialog, { clientX: 10, clientY: 10 });
    expect(closed()).toBe(3);
  });
});

describe("why the split cannot be bought", () => {
  const gone = { kind: "itemsChanged", text: "Some items changed since you added them. See the note on each item." } as const;
  const short = { kind: "creditsShort", text: "Your Credits balance doesn't cover the Credits part of this cart." } as const;
  it("the wallet first, with its way back", () => {
    expect(splitReason("Connect your wallet to pay with Credits and MANA.", false, [gone])).toEqual({ kind: "reconnect", text: "Connect your wallet to pay with Credits and MANA." });
    expect(splitReason("Your wallet is on another account than the one you're signed in with.", true, [])).toMatchObject({ kind: "accountMismatch" });
  });
  it("then the checkout's word on the line itself, never on the Credits the split tops up with MANA", () => {
    expect(splitReason(null, false, [short, gone])).toEqual(gone);
    expect(splitReason(null, false, [short])).toBeNull();
  });
});

describe("the record of a split still confirming", () => {
  const key = (lineId: string) => `dcl-shop-buynow-split:v1:${BOOK.buyer.toLowerCase()}:${lineId}`;
  it("holds for fifteen minutes from when it was sent, and never for a time that has not come yet", () => {
    localStorage.setItem(key("line-7"), JSON.stringify({ at: 1_000, txHash: "0xabc", chainId: 137 }));
    expect(readSplitHold(BOOK.buyer, "line-7", 1_000 + SPLIT_HOLD_MS - 1)).toMatchObject({ txHash: "0xabc", chainId: 137 });
    expect(readSplitHold(BOOK.buyer, "line-7", 1_000 + SPLIT_HOLD_MS)).toBeNull();
    // A clock set back after the split was sent does not stretch the hold.
    expect(readSplitHold(BOOK.buyer, "line-7", 999)).toBeNull();
  });
});

it.each([
  ["a listing that ended", (d: ReturnType<typeof createDemo>): void => { d.chain.signatures.push({ functionName: "cancelledSignatures", contract: BOOK.marketplace.contract, result: true }); }, "This item is no longer available, so nothing was bought.", false],
  ["a sale that failed otherwise", (d: ReturnType<typeof createDemo>): void => { d.services.resolvers!.trade = () => Promise.reject(new Error("offline")); }, "We couldn't complete your purchase this time.", true],
] as const)("Credits and MANA together, %s: whether it can be tried again", async (_what, stop, text, again) => {
  // Priced in MANA, as the only listings the two may pay together.
  const manaPriced = creatorTrade({ received: creatorTrade().received.map((asset) => ({ ...asset, assetType: ASSET_TYPE.ERC20, amount: "2000000000000000000" })) });
  const offer = (x: Parameters<DemoLine["offer"]>[0]): PurchaseOffer => ({ ...creatorOrder(x), quotes: [{ method: "credits", quoted: usdCents(100) }, { method: "mana", amount: (2n * 10n ** 18n) as never }], splittable: true });
  const tweak = (d: ReturnType<typeof createDemo>): void => {
    holdMana(19n * 10n ** 17n)(d);
    d.services.resolvers!.trade = async () => manaPriced;
  };
  const { demo } = renderBuy({ session: "web3", balanceCents: 20 }, { item: { offer, listing: { tradeId: "trade-creator-1" }, name: "Rainbow Hat", rarity: "epic", category: "wearable" }, tweak });
  const dialog = await settledDialog();
  const step = await within(dialog).findByTestId("payment-method-step");
  // Neither pays it alone, so both are ticked.
  const buy = within(step).getByRole("button", { name: "Buy" });
  await waitFor(() => expect(buy).toBeEnabled());
  stop(demo);
  await act(async () => fireEvent.click(buy));
  expect(await within(dialog).findByTestId("buy-error", undefined, { timeout: 5000 })).toHaveTextContent(text);
  expect(!!within(dialog).queryByRole("button", { name: "Try again" })).toBe(again);
  expect(within(dialog).getAllByRole("button", { name: "Close" }).length).toBe(again ? 1 : 2);
  expect(authorizations(demo)).toHaveLength(0);
});

describe("a discount that ended while the dialog was open", () => {
  const manager = getCouponManagerForTrade(creatorTrade())!;
  const item: DemoLine = { offer: (x) => creatorOrder(x, "wearable", 100_000), listing: { tradeId: "trade-creator-1" }, name: "Rainbow Hat", rarity: "epic", category: "wearable" };

  it.each([
    ["only the discount", [manager], "This discount has ended, so nothing was bought. Refresh the page to see the current price."],
    ["its listing too", [manager, BOOK.marketplace.contract], "This item is no longer available, so nothing was bought."],
  ] as const)("%s: says which, asks for no Credits, and can only be closed", async (_what, contracts, text) => {
    const coupon = { id: "sale-1", signer: BOOK.creator, couponManager: manager, couponAddress: CREATOR_COUPON_ADDRESS, checks: creatorTrade().checks, discountType: 1, discount: 100_000, root: `0x${"00".repeat(32)}`, signature: `0x${"bb".repeat(65)}`, proof: [] } as unknown as ListingCoupon;
    const { demo } = renderBuy({ session: "web2" }, { item, tweak: (d) => void (d.services.resolvers!.coupon = async () => coupon) });
    const dialog = await settledDialog();
    for (const contract of contracts) demo.chain.signatures.push({ functionName: "cancelledSignatures", contract, result: true });
    await pressBuy(dialog);
    expect(await within(dialog).findByTestId("buy-error", undefined, { timeout: 5000 })).toHaveTextContent(text);
    expect(within(dialog).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(authorizations(demo)).toHaveLength(0);
    expect(demo.relay.posts).toHaveLength(0);
  });
});

describe("after a try the wallet may have sent", () => {
  const GONE = "This item is no longer available. Your earlier try may have gone through, so check My Items before you try again.";
  const sends = (demo: ReturnType<typeof createDemo>) => demo.wallet.requests.filter((r) => r.method === "eth_signTypedData_v4" || r.method === "eth_sendTransaction").length;
  /** The first try, sent by the wallet itself, its answer lost. */
  const lost = async (item: DemoLine, wei: bigint) => {
    onTestFinished(marketplaceOn());
    const view = renderBuy({ session: "web3" }, { item, tweak: (d) => {
      holdMana(wei)(d);
      d.chain.allowances.set(`137:${BOOK.buyer}:${BOOK.marketplace.contract}`, 10n ** 21n);
      Object.assign(d.relay.state, { mode: "refuse", refuseStatus: 503 });
    } });
    const { demo } = view;
    const dialog = await settledDialog();
    demo.wallet.next = "lost";
    await pressBuy(dialog);
    await payFee();
    const error = await within(dialog).findByTestId("buy-error", undefined, { timeout: 5000 });
    expect(error).toHaveTextContent("Your wallet didn't say whether it sent this purchase, so it may have gone through. Check My Items before you try again.");
    expect(demo.wallet.sent).toHaveLength(1);
    return { ...view, dialog, sent: sends(demo), again: () => act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Try again" }))) };
  };
  const TOKEN_LINE: DemoLine = { offer: (x) => wearableResale(x), listing: { tradeId: "trade-resale-1" }, name: "Vintage Jacket", rarity: "epic", category: "wearable" };

  it.each([
    ["the buyer holds it by now: bought", BOOK.buyer, "Your purchase was successful!"],
    ["somebody else does: to be checked", `0x${"e".repeat(40)}`, GONE],
  ] as const)("a token no longer its seller's, %s", async (_what, owner, text) => {
    const { demo, dialog, sent, again } = await lost(TOKEN_LINE, 10n ** 21n);
    vi.spyOn(demo.chain.owners, "get").mockReturnValue(owner);
    await again();
    await waitFor(() => expect(dialog).toHaveTextContent(text), { timeout: 5000 });
    expect(dialog).not.toHaveTextContent(/nothing was bought/i);
    expect(sends(demo)).toBe(sent);
  });

  it("a creator's item that ended: to be checked, and no more Credits are asked for", async () => {
    const { demo, dialog, sent, again } = await lost({ offer: (x) => creatorOrder(x), listing: { tradeId: "trade-creator-1" }, name: "Rainbow Hat", rarity: "epic", category: "wearable" }, 0n);
    const asked = authorizations(demo).length;
    demo.chain.signatures.push({ functionName: "cancelledSignatures", contract: BOOK.marketplace.contract, result: true });
    await again();
    await pressBuy(dialog);
    expect(await within(dialog).findByTestId("buy-error", undefined, { timeout: 5000 })).toHaveTextContent(GONE);
    expect(authorizations(demo)).toHaveLength(asked);
    expect(sends(demo)).toBe(sent);
  });
});

describe("a purchase the relay turns down for its fees", () => {
  const asks = (demo: ReturnType<typeof createDemo>) => demo.wallet.requests.filter((r) => r.method === "eth_sendTransaction").length;
  const cancelled = (demo: ReturnType<typeof createDemo>) => demo.shop.log.filter((r) => r.name === "cancelCreditAuthorizations").length;
  const turnedDown = async (tweak: (d: ReturnType<typeof createDemo>) => void = () => {}, session: "web2" | "web3" = "web3") => {
    onTestFinished(marketplaceOn());
    onTestFinished(fakeChain({}));
    const view = renderBuy({ session }, { tweak: (d) => {
      Object.assign(d.relay.state, { mode: "refuse", refuseStatus: 503 });
      tweak(d);
    } });
    const dialog = await settledDialog();
    await pressBuy(dialog);
    return { ...view, dialog };
  };
  const choice = () => screen.findByTestId("purchase-pays", undefined, { timeout: 5000 });

  it("says so and what it costs, with the item and its price, and asks the wallet for nothing until it is chosen", async () => {
    const { demo, dialog } = await turnedDown();
    const pays = await choice();
    expect(within(dialog).getByTestId("buy-modal-balance")).toHaveTextContent(/^My Credits Balance:/);
    expect(pays).toHaveTextContent("Rainbow Hat");
    expect(within(pays).getByRole("alert")).toHaveTextContent(/^Network fees on Polygon are very high right now, so we can't cover this one\. Nothing was sent\. You can wait, or send it now from your wallet and pay the network fee\./);
    expect(within(pays).getByTestId("purchase-pays-fee")).toHaveTextContent("POL for the network fee");
    expect(asks(demo)).toBe(0);
    await payTheFee(pays);
    expect(await within(dialog).findByTestId("buy-modal-pending", undefined, { timeout: 5000 })).toBeTruthy();
    expect([asks(demo), demo.relay.posts.length]).toEqual([1, 1]);
    expect(cancelled(demo)).toBe(0);
  });

  it("paid in MANA, it is asked beside the MANA the buyer holds, and beside their Credits when those pay", async () => {
    onTestFinished(marketplaceOn());
    onTestFinished(fakeChain({}));
    const { demo } = renderBuy({ session: "web3" }, { tweak: (d) => {
      holdMana(10n ** 21n)(d);
      d.chain.allowances.set(`137:${BOOK.buyer.toLowerCase()}:${BOOK.store.contract.toLowerCase()}`, 10n ** 21n);
      Object.assign(d.relay.state, { mode: "refuse", refuseStatus: 503 });
    } });
    const dialog = await settledDialog();
    await within(dialog).findByTestId("payment-method-step");
    const method = () => within(screen.getByTestId("payment-method-step"));
    fireEvent.click(method().getByRole("checkbox", { name: /^Credits/ }));
    fireEvent.click(method().getByRole("checkbox", { name: /^Polygon MANA/ }));
    await waitFor(() => expect(method().getByRole("button", { name: "Buy" })).toBeEnabled());
    expect(within(dialog).getByTestId("buy-modal-balance")).toHaveTextContent(/^My Credits Balance:/);
    await act(async () => fireEvent.click(method().getByRole("button", { name: "Buy" })));
    await choice();
    expect(within(dialog).getByTestId("buy-modal-balance")).toHaveTextContent(/^My MANA Balance:1,000$/);
    expect(asks(demo)).toBe(0);
  }, 15_000);

  it("left for later, the dialog goes, its Credits' release is asked for and nothing is sent", async () => {
    const { demo, closed } = await turnedDown();
    await act(async () => fireEvent.click(within(await choice()).getByRole("button", { name: "Try again later" })));
    await waitFor(() => expect(cancelled(demo)).toBe(1));
    expect([closed(), asks(demo)]).toEqual([1, 0]);
    expect(screen.queryByTestId("purchase-pays")).toBeNull();
  });

  /** Pressed with `pays`, and turned down by the relay once `answered`. `paying`: whether a page still holds the account's MANA payments. */
  const pressed = async (pays: "Credits" | "MANA", answered: Promise<void> = Promise.resolve()) => {
    onTestFinished(marketplaceOn());
    onTestFinished(fakeChain({}));
    const view = renderBuy({ session: "web3" }, { ...(pays === "MANA" ? { item: { offer: (x) => wearableResale(x), listing: { tradeId: "trade-resale-1" }, name: "Vintage Jacket", rarity: "epic", category: "wearable" } } : {}), tweak: (d) => {
      if (pays === "MANA") {
        holdMana(10n ** 21n)(d);
        d.chain.allowances.set(`137:${BOOK.buyer.toLowerCase()}:${BOOK.marketplace.contract.toLowerCase()}`, 10n ** 30n);
      }
      Object.assign(d.relay.state, { mode: "refuse", refuseStatus: 503 });
      const post = d.services.fetchImpl!;
      d.services.fetchImpl = (async (...args: Parameters<typeof post>) => {
        const response = await post(...args);
        await answered;
        return response;
      }) as typeof post;
    } });
    const { demo } = view;
    const paying = () => demo.services.locks!.request(manaPaymentLock(BOOK.buyer), { ifAvailable: true }, async (lock) => lock === null);
    await pressBuy(await settledDialog());
    await waitFor(() => expect(demo.relay.posts).toHaveLength(1), { timeout: 5000 });
    expect(await paying()).toBe(pays === "MANA");
    const nothingHeld = async () => {
      await waitFor(async () => expect([await paying(), cancelled(demo)]).toEqual([false, pays === "MANA" ? 0 : 1]));
      expect(asks(demo)).toBe(0);
    };
    return { ...view, nothingHeld };
  };

  it.each(["Credits", "MANA"] as const)("the page gone before the relay turns it down, paid in %s: nobody is asked, nothing is sent and nothing stays held", async (pays) => {
    let answer!: () => void;
    const { unmount, nothingHeld } = await pressed(pays, new Promise<void>((resolve) => (answer = resolve)));
    unmount();
    await act(async () => answer());
    await nothingHeld();
  });

  const OTHER = `0x${"e".repeat(40)}`;
  it.each((["Credits", "MANA"] as const).flatMap((pays) => (["the page is left", "the buyer signs out", "the wallet changes account", "the wallet locks"] as const).map((how) => [how, pays] as const)))("%s with the choice open, paid in %s: nothing is sent and nothing stays held", async (how, pays) => {
    const { demo, unmount, setHost, nothingHeld } = await pressed(pays);
    await choice();
    if (how === "the page is left") unmount();
    else if (how === "the buyer signs out") setHost({ identity: null, walletKind: null, web3Usable: false, provider: () => null });
    else await act(async () => demo.wallet.emit("accountsChanged", how === "the wallet locks" ? [] : [OTHER]));
    await waitFor(() => expect(screen.queryByTestId("purchase-pays")).toBeNull());
    await nothingHeld();
  });

  it("the page moving to another listing ends the choice, with nothing sent", async () => {
    const { demo, setChanged } = await turnedDown();
    await choice();
    setChanged(true);
    await waitFor(() => expect(screen.queryByTestId("purchase-pays")).toBeNull());
    await waitFor(() => expect(cancelled(demo)).toBe(1));
    expect(asks(demo)).toBe(0);
  });

  it.each([
    ["Credits", "web2"],
    ["Credits", "web3"],
    ["MANA", "web2"],
    ["MANA", "web3"],
  ] as const)("the relay short of funds of its own, paid in %s: a %s account reads nothing of its own", async (pays, session) => {
    onTestFinished(marketplaceOn());
    const { demo } = renderBuy({ session }, { ...(pays === "MANA" ? { item: { offer: (x) => wearableResale(x), listing: { tradeId: "trade-resale-1" }, name: "Vintage Jacket", rarity: "epic", category: "wearable" } } : {}), tweak: (d) => {
      if (pays === "MANA") {
        holdMana(10n ** 21n)(d);
        d.chain.allowances.set(`137:${BOOK.buyer.toLowerCase()}:${BOOK.marketplace.contract.toLowerCase()}`, 10n ** 30n);
      }
      Object.assign(d.relay.state, { mode: "refuse", refuseBody: { error: "invalid_transaction", message: "Error simulating transaction: insufficient funds for gas" } });
    } });
    const dialog = await settledDialog();
    await pressBuy(dialog);
    const error = await within(dialog).findByTestId("buy-error", undefined, { timeout: 5000 });
    expect(demo.relay.posts).toHaveLength(1);
    expect(error).not.toHaveTextContent(/network fee|POL|ETH|enough|funds|wallet/);
    expect(asks(demo)).toBe(0);
  });

  it("an email account is offered no fee to pay", async () => {
    const { demo, dialog } = await turnedDown(() => {}, "web2");
    expect(await within(dialog).findByTestId("buy-error", undefined, { timeout: 5000 })).toBeTruthy();
    expect(dialog.textContent).not.toMatch(/wallet|pay the (network )?fee/i);
    expect(screen.queryByTestId("purchase-pays")).toBeNull();
    expect(asks(demo)).toBe(0);
  });
});
