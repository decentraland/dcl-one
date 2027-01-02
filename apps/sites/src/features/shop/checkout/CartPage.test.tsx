// @vitest-environment jsdom
import "../test-setup";
import { payTheFee } from "../market/components/payFee.testing";
import { fakeChain } from "../market/testing";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { lazy, type ReactElement, type ReactNode } from "react";
import { useLocation, useNavigate, type NavigateFunction } from "react-router";
import { decodeFunctionData, maxUint256, type Hex } from "viem";
import { subscribeEndedCredits } from "@shop/credits/endedCredits";
import { manaPaymentLock } from "@shop/checkout/persistenceKeys";
import { ERC20_ABI, MARKETPLACE_ABI } from "@shop/checkout/chain/abi";

import { newCheckout } from "@shop/cart/machine";
import { createCartStore } from "@shop/cart/store";
import { partitionCart } from "@shop/cart/partition";
import type { CartLine, PurchaseOffer } from "@shop/model/purchase";
import { rarityCardPalette } from "@shop/discovery/lib/rarity";
import { bundleOrder, creatorOrder, legacyOrder, storeMint, wearableResale, nameResale, parcelResale, serverOffer, BOOK, CREATOR_COUPON_ADDRESS, web3 } from "@shop/payment/fixtures";
import { shortAddress } from "@shop/model/address";
import { itemAsset } from "@shop/model/asset";
import { CHAIN } from "@shop/model/chain";
import { manaFromWhole } from "@shop/model/money";
import { marketplaceOn } from "../market/testing-flags";
import CartPage from "./CartPage";
import { checkoutTerms, lineRule, useCheckout } from "./useCheckout";
import { loadReceipt } from "../history/receipt";
import SuccessPage from "../history/SuccessPage";
import { batchAuthorization, createFakeLocks, creatorTrade, mintLog, relayedApproval } from "@dcl/one-ui/apps/shop/checkout/fakes";
import { inTurn } from "@dcl/one-ui/apps/shop/checkout/chain/attempts";
import { freshReview } from "@dcl/one-ui/apps/shop/checkout/fresh-review";
import { encodeAuthorizationCall, getManaSpendingAuthorization } from "@dcl/one-ui/apps/shop/checkout/lib/authorizations";
import { getCouponManagerForTrade } from "@dcl/one-ui/apps/shop/checkout/lib/marketplace";
import type { ListingCoupon } from "@dcl/one-ui/apps/shop/checkout/purchase/encoding";
import { createDemo, DemoShell, type DemoLine, type DemoScenario } from "./demo";
import { cartPicturesScript } from "@web-core/cartPictures";
import { CART_PICTURES, PRIORITY_LINE_COUNT } from "@shop/cart/pictureConfig";
import { preloaded, preloads, SIGNED_OUT } from "../cart/pictures.test-helper";
import { ShopManaHeldContext } from "@dcl/one-ui/apps/shop/capabilities";
import { resetIapModeCache } from "@dcl/one-ui/apps/shop/iap";
import { stashCartTopUp, takePressedCart, takeTopUpReturn } from "../credits/returns";
import { stashResumeIntent } from "@web-core/shop-auth-return";
import { registerBoundSigner } from "@shop/market/lib/intentProvider";
import { setShopClient } from "@play/shop/api";
import { resetConfirmedForTests } from "../market/lib/confirmed-sales";
import { fakeShop, type FakeRoute } from "../market/testing";
import { shopFavorites } from "../market/store/favorites";

/** The demo cart's terms, at the prices its lines were added with. */
const termsOf = ({ cart, session }: ReturnType<typeof createDemo>) => {
  const { lines } = cart.getSnapshot();
  return checkoutTerms(lines, Object.fromEntries(lines.map((l) => [l.id, l.seen])), session);
};

/** The buyer pressed Checkout on this cart, as it is now, and left for a top-up that was credited: the state it comes back with. */
function backFromTopUp(demo: ReturnType<typeof createDemo>) {
  stashCartTopUp({ cart: termsOf(demo)!, account: BOOK.buyer });
  onTestFinished(() => sessionStorage.clear());
  return { resumeCheckout: true };
}

function renderCart(s: DemoScenario, tweak?: (demo: ReturnType<typeof createDemo>) => void, toppedUp = false, path?: string) {
  const demo = createDemo(s);
  tweak?.(demo);
  const view = render(
    <DemoShell demo={demo} path={path} state={toppedUp ? backFromTopUp(demo) : undefined} routes={{ "/shop/success": <p>SUCCESS PAGE</p>, "/shop/credits": <p>CREDITS PAGE</p> }}>
      <CartPage />
    </DemoShell>,
  );
  return { demo, ...view };
}

const HAT_LINE: DemoLine = { offer: (s) => storeMint(s), name: "Rainbow Hat" };
/** One order that sells several items together: MANA only, and the cart sells it. */
const BUNDLE_LINE: DemoLine = { offer: (s) => bundleOrder(s), listing: { tradeId: "trade-bundle-1" }, name: "Party Bundle" };
const MIXED: DemoLine[] = [HAT_LINE, BUNDLE_LINE];
/** `offer` while its Credits price can't be read. */
const withoutCredits = (offer: PurchaseOffer): PurchaseOffer => ({ ...offer, quotes: offer.quotes.filter((q) => q.method !== "credits"), unavailable: [{ method: "credits", missing: "manaUsdRate" }] });
/** An item on Ethereum saved in the cart before: nothing sells it new there. */
const ETHEREUM_LINE: DemoLine = {
  offer: (s) => serverOffer({ asset: itemAsset(CHAIN.ETHEREUM, BOOK.collection, 7n), kind: "wearable", sale: "primaryMint", price: { manaWei: manaFromWhole(4000) }, venues: { mana: BOOK.ethMarketplace }, call: { kind: "accept" } }, s),
  listing: { tradeId: "trade-ethereum-1" },
  name: "First Edition Hat",
};
/** A resale saved in the cart before: it is bought on its own page. */
const RESALE_LINE: DemoLine = { offer: (s) => wearableResale(s), listing: { tradeId: "trade-resale-1" }, name: "Vintage Jacket" };
const NOT_SOLD = "This item can't be bought in the Shop. Remove it to continue.";
const ON_ITS_PAGE = "This is bought on its own page, not in the cart. Go to its page, or remove it to continue.";

const walletSettled = () => act(async () => {});

// The summary's primary rail, as upstream's PaymentCtas: the credits button when the balance covers the
// cart, else the credits fallback ("Checkout", which opens a top-up when the balance falls short).
const confirmButton = () => screen.queryByTestId("pay-with-credits") ?? screen.getByTestId("pay-with-credits-topup");

// The wallet reports its account and chain after the first price check, and that re-quotes the cart
// (wallet.revision), so a button can turn enabled, disabled, enabled. Check and click in one
// synchronous step so the click cannot land on the disabled render in between.
async function clickWhenEnabled(button: () => HTMLElement) {
  await waitFor(() => {
    expect(button()).toBeEnabled();
    fireEvent.click(button());
  });
  await act(async () => {});
}


/** Whether leaving the page now would make the browser ask first (a cancelable beforeunload, cancelled). */
const leaving = () => {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

/** How the notice with that text is drawn and announced. */
const drawn = (text: string | RegExp) => {
  const notice = screen.getByText(text).closest<HTMLElement>("[data-tone]");
  return notice && [notice.dataset.tone, notice.getAttribute("role")];
};

describe("what holds the payment, under its buttons", () => {
  const REASONS = { name: "Why you can't confirm yet" };
  const SENT: DemoScenario["checkout"] = (_lines, cart) => {
    const session = { kind: "web3", wallet: BOOK.buyer } as const;
    const part = partitionCart([{ line: cart.getSnapshot().lines[0]!, offer: storeMint(session) }], session);
    const state = newCheckout(BOOK.buyer, part.groups, Date.now(), "earlier");
    state.groups[0] = { ...state.groups[0]!, status: "pending", txHash: `0x${"5".repeat(64)}`, creditIds: ["0xabc"], attempts: 1 };
    return state;
  };

  const summary = () => within(screen.getByRole("complementary", { name: "Purchase summary" }));
  const DOWN: DemoScenario["handlers"] = { userCredits: () => ({ status: 500, body: { error: "down" } }) };
  const BALANCE = "Your Credits balance can't be loaded right now. Try again in a moment.";

  it("gives every reason in one notice, as a list", async () => {
    renderCart({ session: "web2", lines: MIXED, handlers: DOWN });
    await waitFor(() => expect(within(screen.getByRole("list", REASONS)).getAllByRole("listitem").map((r) => r.textContent)).toEqual([BALANCE, "Your MANA balance doesn't cover the items paid in MANA."]));
    expect(drawn(BALANCE)).toEqual(["warning", "status"]);
    expect(summary().getAllByRole("status")).toHaveLength(1);
    await walletSettled();
  });

  const unpriced: DemoLine["offer"] = (s) => withoutCredits(storeMint(s));
  it.each<[string, DemoScenario]>([
    ["A purchase from this cart is still being confirmed", { session: "web3", lines: [HAT_LINE], checkout: SENT }],
    ["Your wallet switched accounts", { session: "web3", lines: [HAT_LINE], walletAccount: BOOK.reseller }],
    ["Something changed since you added it", { session: "web3", lines: [HAT_LINE], offers: "repriced" }],
    ["Prices can't be checked right now", { session: "web3", lines: [HAT_LINE], offers: "failing" }],
    ["The Credits price is unavailable right now", { session: "web2", lines: [{ ...HAT_LINE, offer: unpriced }] }],
    ["Credits and MANA prices are unavailable right now", { session: "web3", lines: [{ ...HAT_LINE, offer: unpriced }, { ...HAT_LINE, offer: (s) => ({ ...storeMint(s, "wearable", 9n), quotes: [], unavailable: [{ method: "mana", missing: "manaUsdRate" }] }), name: "Other Hat", method: "mana" }] }],
  ])("leaves to the notice over the cart what it says already, and its buttons point at it: %s", async (title, scenario) => {
    renderCart(scenario);
    await screen.findByText(title);
    await waitFor(() => expect(confirmButton()).toHaveAccessibleDescription(title));
    expect(confirmButton()).toBeDisabled();
    await waitFor(() => expect(summary().queryByRole("status")).toBeNull());
    await walletSettled();
  });

  it.each<[string, DemoScenario, string, string]>([
    ["a missing Credits price", { session: "web2", lines: [{ ...HAT_LINE, offer: unpriced }] }, "The Credits price is unavailable right now", "Try again"],
    ["a changed price", { session: "web3", lines: [HAT_LINE], offers: "repriced" }, "Something changed since you added it", ""],
    ["an item that is gone", { session: "web3", lines: [HAT_LINE, { ...HAT_LINE, offer: (s) => storeMint(s, "wearable", 9n), name: "Other Hat" }], offers: "sold" }, "Something changed since you added it", ""],
    ["a way to pay that isn't offered", { session: "web2", lines: [{ ...HAT_LINE, method: "mana" }] }, "Some items can't be paid the way they're set. See the note on each item.", ""],
  ])("says only that prices can't be checked, when the read after %s fails", async (_found, scenario, title, retry) => {
    let down = false;
    const { demo } = renderCart(scenario, ({ services }) => {
      const read = services.fetchOffers!;
      services.fetchOffers = async (...asked) => {
        if (down) throw new Error("quote route unavailable");
        return read(...asked);
      };
    });
    await screen.findByText(title);
    await walletSettled();
    down = true;
    if (retry) await clickWhenEnabled(() => screen.getByRole("button", { name: retry }));
    else act(() => demo.cart.setQuantity(demo.cart.getSnapshot().lines.at(-1)!.id, 2));
    const outage = "Prices can't be checked right now";
    await screen.findByText(outage);
    expect(screen.queryByText(title)).toBeNull();
    await waitFor(() => expect(confirmButton()).toHaveAccessibleDescription(outage));
    expect(summary().queryByRole("status")).toBeNull();
    await walletSettled();
  });

  it("points at every notice over the cart that holds it, and gives only what none of them says", async () => {
    renderCart({ session: "web3", lines: [HAT_LINE], walletAccount: BOOK.reseller, checkout: SENT }, (d) => {
      d.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 15n);
    });
    const above = "Your wallet switched accounts A purchase from this cart is still being confirmed";
    const mana = "Your MANA balance doesn't cover this cart.";
    await screen.findByTestId("cart-unfinished");
    await waitFor(() => expect(confirmButton()).toHaveAccessibleDescription(above));
    await waitFor(() => expect(screen.getByTestId("pay-with-mana-disabled")).toHaveAccessibleDescription(`${mana} ${above}`));
    expect(within(screen.getByRole("list", { name: "Why you can't pay with MANA" })).getAllByRole("listitem").map((r) => r.textContent)).toEqual([mana]);
    await walletSettled();
  });

  it("while a purchase runs, once it is sent too, says only that it is in progress", async () => {
    let answer = () => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    const { demo } = renderCart({ session: "web3", lines: [HAT_LINE], confirm: "none" }, ({ services }) => {
      services.wait = { ...services.wait, sleep: () => held };
    });
    await clickWhenEnabled(() => screen.getByTestId("pay-with-credits"));
    // Drawn, and announced.
    await screen.findAllByText("Completing transaction...", undefined, { timeout: 5000 });
    expect(screen.queryByTestId("cart-unfinished")).toBeNull();
    expect(summary().getByText("Purchase in progress…")).toBeInTheDocument();
    expect(summary().queryByRole("list")).toBeNull();
    expect(summary().queryByText(/still being confirmed/)).toBeNull();
    for (const hash of demo.chain.transactions.keys()) demo.chain.receipts.set(hash, "success");
    answer();
    await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
  });

  it("signed out, says that it asks for the sign-in, unless there is nothing to buy", async () => {
    const { unmount } = renderCart({ session: "signedOut", lines: [HAT_LINE] });
    await walletSettled();
    expect(drawn("You'll be asked to sign in first.")).toEqual(["info", "status"]);
    unmount();
    renderCart({ session: "signedOut", lines: [HAT_LINE], offers: "sold" });
    await screen.findByText(/None of these items are available anymore/);
    expect(summary().getAllByRole("status")).toHaveLength(1);
    expect(screen.queryByText("You'll be asked to sign in first.")).toBeNull();
    await walletSettled();
  });

  it("an email account's payment that waits for an answer never sends it to a wallet", async () => {
    renderCart({ session: "web2", lines: [HAT_LINE], checkout: (lines, cart) => {
      const state = SENT!(lines, cart)!;
      state.groups[0] = { ...state.groups[0]!, status: "submitted", txHash: null };
      return state;
    } });
    expect(await screen.findByTestId("cart-unfinished")).toHaveTextContent("Sent. Waiting for an answer…");
    await walletSettled();
  });

  it("counts the payments in the purchase window when there are several", async () => {
    renderCart({ session: "web3", lines: MIXED }, (d) => {
      d.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 50n * 10n ** 18n);
      d.wallet.next = "hold";
    });
    await clickWhenEnabled(confirmButton);
    expect(await screen.findByRole("progressbar")).toHaveTextContent("1/2");
  });

  it("counts no payment of the purchase before while the new one checks its prices", async () => {
    const own = creatorTrade().sent[0]!;
    const whole = creatorTrade({ id: "trade-bundle-1", sent: [own, { ...own, itemId: "8" }] });
    let checked = () => {};
    const { demo } = renderCart(
      {
        session: "web3",
        lines: MIXED,
        resolvers: { trade: () => new Promise((resolve) => (checked = () => resolve(whole))) },
        checkout: (_lines, cart) => {
          const [hat, bundle] = cart.getSnapshot().lines as [CartLine, CartLine];
          const part = partitionCart([{ line: hat, offer: storeMint(web3()) }, { line: bundle, offer: bundleOrder(web3()) }], web3(), { manaBalance: 10n ** 21n as never });
          return newCheckout(BOOK.buyer, part.groups, Date.now(), "interrupted");
        },
      },
      (d) => {
        d.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 50n * 10n ** 18n);
        d.wallet.next = "hold";
      },
    );
    await clickWhenEnabled(confirmButton);
    const bar = await screen.findByRole("progressbar");
    expect(demo.cart.getSnapshot().checkout).toMatchObject({ id: "interrupted", groups: [{}, {}] });
    expect(bar).not.toHaveTextContent("1/2");
    await act(async () => checked());
    await waitFor(() => expect(screen.getByRole("progressbar")).toHaveTextContent("1/2"));
    expect(demo.cart.getSnapshot().checkout?.id).not.toBe("interrupted");
  });

  it("counts no payment of a resumed purchase while it checks its prices, then the one that failed", async () => {
    const own = creatorTrade().sent[0]!;
    const whole = creatorTrade({ id: "trade-bundle-1", sent: [own, { ...own, itemId: "8" }] });
    let checked = () => {};
    renderCart(
      {
        session: "web3",
        lines: MIXED,
        resolvers: { trade: () => new Promise((resolve) => (checked = () => resolve(whole))) },
        checkout: (_lines, cart) => {
          const [hat, bundle] = cart.getSnapshot().lines as [CartLine, CartLine];
          const part = partitionCart([{ line: hat, offer: storeMint(web3()) }, { line: bundle, offer: bundleOrder(web3()) }], web3(), { manaBalance: 10n ** 21n as never });
          const state = newCheckout(BOOK.buyer, part.groups, Date.now(), "interrupted");
          return { ...state, groups: state.groups.map((g, i) => (i === 0 ? { ...g, status: "failed" as const } : g)) };
        },
      },
      (d) => {
        d.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 50n * 10n ** 18n);
        d.wallet.next = "hold";
      },
    );
    await clickWhenEnabled(() => screen.getByRole("button", { name: "Resume" }));
    expect(await screen.findByRole("progressbar")).not.toHaveTextContent("2/2");
    await act(async () => checked());
    await waitFor(() => expect(screen.getByRole("progressbar")).toHaveTextContent("1/2"));
  });

  it("says prices are being checked as plain text: it is progress, not a reason", async () => {
    renderCart({ session: "web3", lines: [HAT_LINE] }, (d) => {
      d.services.fetchOffers = () => new Promise(() => {});
    });
    await screen.findByText("Checking prices and availability…");
    expect(drawn("Checking prices and availability…")).toBeNull();
    expect(screen.queryByRole("list", REASONS)).toBeNull();
    await walletSettled();
  });
});

describe("a cart line's heart", () => {
  const FAILED = "We couldn't update your favorites. Press the heart to try again.";
  type Reply = { status?: number; body: unknown };
  const PICKED: Reply = { body: { ok: true, data: { pickedByUser: true } } };
  const saved = (...ids: string[]): Reply => ({ body: { ok: true, data: { results: ids.map((itemId) => ({ itemId })), total: ids.length } } });
  /** The catalogue's answer for the item, the favorites service's for the press and for the saved list. */
  function heart(catalogue: () => Reply | Promise<Reply>, pick: () => Reply | Promise<Reply> = () => PICKED, list: () => Reply | Promise<Reply> = () => saved()) {
    const routes: FakeRoute[] = [
      { method: "GET", path: /^\/v1\/lists\/[^/]+\/picks$/, reply: list },
      { method: "GET", path: /^\/v3\/catalog\/items$/, reply: catalogue },
      { method: "POST", path: /^\/v1\/picks\/[^/]+$/, reply: pick },
    ];
    const shop = fakeShop(routes);
    setShopClient(shop.client);
    onTestFinished(() => {
      setShopClient(null);
      shopFavorites.reloadFor(null);
    });
    const { demo } = renderCart({ session: "web3", lines: [MIXED[0]!] });
    const { contract, token } = demo.lines[0]!.asset;
    const row = { id: "row", contractAddress: contract, itemId: token.kind === "item" ? String(token.itemId) : "", name: "Rainbow Hat", thumbnail: "", rarity: "rare", category: "wearable", isOnSale: false, data: {} };
    const picks = () => shop.requests.filter((q) => q.method === "POST").map((q) => q.body);
    return { id: `${row.contractAddress.toLowerCase()}-${row.itemId}`, picks, found: { body: { data: [row], total: 1 } } as Reply, press: () => act(async () => fireEvent.click(screen.getByRole("button", { name: /favorites$/ }))) };
  }

  it.each<[string, Reply, string]>([
    ["can't be looked up", { status: 503, body: { ok: false } }, FAILED],
    ["isn't in the catalogue", { body: { data: [], total: 0 } }, "This item can't be added to your favorites right now."],
  ])("says so when the item %s, and saves it on a later press that finds it", async (_, first, message) => {
    let answer = first;
    const { found, press } = heart(() => answer);
    await walletSettled();
    await press();
    await screen.findByText(message);
    expect(drawn(message)).toEqual(["error", "alert"]);
    expect(screen.getByRole("button", { name: "Add Rainbow Hat to favorites" })).toHaveAttribute("aria-pressed", "false");
    answer = found;
    await press();
    expect(await screen.findByRole("button", { name: "Remove Rainbow Hat from favorites" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText(message)).toBeNull();
  });

  it("saves what it offered: a list that arrives meanwhile with the item in it is left alone, not undone", async () => {
    const lookups: ((reply: Reply) => void)[] = [];
    let listed: (reply: Reply) => void = () => {};
    const h = heart(
      () => new Promise<Reply>((resolve) => lookups.push(resolve)),
      undefined,
      () => new Promise<Reply>((resolve) => (listed = resolve)),
    );
    await walletSettled();
    await h.press();
    await waitFor(() => expect(lookups).toHaveLength(1));
    await act(async () => listed(saved(h.id)));
    await waitFor(() => expect(lookups).toHaveLength(2));
    await act(async () => lookups[1]!(h.found));
    expect(await screen.findByRole("button", { name: "Remove Rainbow Hat from favorites" })).toBeInTheDocument();
    await act(async () => lookups[0]!(h.found));
    expect(h.picks()).toEqual([]);
    expect(screen.getByRole("button", { name: "Remove Rainbow Hat from favorites" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText(FAILED)).toBeNull();
  });

  it("keeps a saved item saved when its removal is refused, says so, and removes it on the next press", async () => {
    let found: Reply = { body: { data: [], total: 0 } };
    let id = "";
    let pick: Reply = { status: 503, body: { ok: false } };
    let list: (reply: Reply) => void = () => {};
    const h = heart(() => found, () => pick, () => new Promise<Reply>((resolve) => (list = resolve)));
    ({ found, id } = h);
    await walletSettled();
    await act(async () => list(saved(id)));
    await screen.findByRole("button", { name: "Remove Rainbow Hat from favorites" });
    await h.press();
    expect(await screen.findByText(FAILED)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove Rainbow Hat from favorites" })).toHaveAttribute("aria-pressed", "true");
    pick = PICKED;
    await h.press();
    expect(await screen.findByRole("button", { name: "Add Rainbow Hat to favorites" })).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByText(FAILED)).toBeNull();
    expect(h.picks()).toHaveLength(2);
  });

  it("says nothing of a refused save when a list read meanwhile has the item saved", async () => {
    let listed = saved();
    let refuse: (reply: Reply) => void = () => {};
    let found: Reply = { body: { data: [], total: 0 } };
    const h = heart(() => found, () => new Promise<Reply>((resolve) => (refuse = resolve)), () => listed);
    found = h.found;
    await walletSettled();
    await h.press();
    await waitFor(() => expect(h.picks()).toHaveLength(1));
    listed = saved(h.id);
    await act(async () => shopFavorites.retry());
    await waitFor(() => expect(shopFavorites.getState().status).toBe("ready"));
    await act(async () => refuse({ status: 503, body: { ok: false } }));
    expect(screen.getByRole("button", { name: "Remove Rainbow Hat from favorites" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText(FAILED)).toBeNull();
  });

  it("says so when the favorites service refuses it, and shows it unsaved again", async () => {
    let found: Reply = { body: { data: [], total: 0 } };
    const h = heart(() => found, () => ({ status: 503, body: { ok: false } }));
    found = h.found;
    await walletSettled();
    await h.press();
    expect(await screen.findByText(FAILED)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add Rainbow Hat to favorites" })).toHaveAttribute("aria-pressed", "false");
  });
});

describe("the cart line, drawn as upstream's", () => {
  it("one ready way to pay needs no chooser", async () => {
    renderCart({ session: "web2", lines: [MIXED[0]!] });
    const mint = screen.getByRole("article", { name: "Rainbow Hat" });
    expect(within(mint).queryByTestId("cart-line-payment")).toBeNull();
    await walletSettled();
  });

  it("a saved method the session no longer offers says so, and goes back to Credits on a press", async () => {
    const { demo } = renderCart({ session: "web2", lines: [{ ...HAT_LINE, method: "mana" }] });
    const mint = screen.getByRole("article", { name: "Rainbow Hat" });
    fireEvent.click(await within(mint).findByRole("button", { name: "Pay with Credits" }));
    expect(demo.cart.getSnapshot().lines[0]!.method).toBe("credits");
    await waitFor(() => expect(confirmButton()).toBeEnabled());
    expect(within(mint).queryByRole("button", { name: "Pay with Credits" })).toBeNull();
  });

  it("the line price and the total are read with their unit", async () => {
    renderCart({ session: "web2", lines: [MIXED[0]!] });
    const mint = screen.getByRole("article", { name: "Rainbow Hat" });
    expect(within(mint).getByText("12 Credits", { selector: ".shop-sr" })).toBeTruthy();
    expect(within(screen.getByTestId("total-credits")).getByText("12 Credits", { selector: ".shop-sr" })).toBeTruthy();
    await walletSettled();
  });

  it("back from a cart opened first (a link, a new tab, the Explorer's memory router) goes to the Shop", async () => {
    const demo = createDemo({ session: "web2", lines: [MIXED[0]!] });
    render(
      <DemoShell demo={demo} routes={{ "/shop/items": <p>ITEMS PAGE</p> }}>
        <CartPage />
      </DemoShell>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Back from the Cart" }));
    expect(await screen.findByText("ITEMS PAGE")).toBeTruthy();
  });

  it("signed out, the mint's only option waits on sign-in, so the chooser stays hidden too", async () => {
    renderCart({ session: "signedOut", lines: [MIXED[0]!] });
    expect(within(screen.getByRole("article", { name: "Rainbow Hat" })).queryByTestId("cart-line-payment")).toBeNull();
    await walletSettled();
  });

  it("signed out, the summary asks for the sign-in alone", async () => {
    renderCart({ session: "signedOut", lines: MIXED });
    await walletSettled();
    expect(screen.getByText("You'll be asked to sign in first.")).toBeTruthy();
  });

  it("the thumbnail is the rarity's tile with its category flap, and the band opens with a back link", async () => {
    renderCart({ session: "web3", lines: [{ ...MIXED[0]!, category: "wearable", wearableCategory: "hat", rarity: "epic" }] });
    const mint = screen.getByRole("article", { name: "Rainbow Hat" });
    const thumb = mint.querySelector<HTMLElement>("[data-thumb]")!;
    expect(thumb.style.getPropertyValue("--tile-stroke")).toBe(rarityCardPalette("epic").stroke);
    expect(thumb.style.getPropertyValue("--tile-bg")).toBe(rarityCardPalette("epic").background);
    expect(within(mint).getByTestId("cart-line-flap").getAttribute("data-size")).toBe("sm");
    expect(within(screen.getByRole("article", { name: "Rainbow Hat" })).getByTestId("cart-line-flap-icon")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Back from the Cart" })).toBeTruthy();
    await walletSettled();
  });

  it("the first lines' pictures load at once, ahead of the other images, and the cart document's head script preloads the same ones", async () => {
    const lines: DemoLine[] = Array.from({ length: PRIORITY_LINE_COUNT + 1 }, (_, n) => ({ offer: (s) => storeMint(s), listing: { tradeId: `trade-${n}` }, name: `Hat ${n}`, thumbnail: `https://example.test/${n}.png` }));
    onTestFinished(() => localStorage.clear());
    renderCart({ session: "signedOut", lines, storage: localStorage });
    const pictures = lines.map((l) => within(screen.getByRole("article", { name: l.name })).getByRole("img", { name: l.name }));
    expect(pictures.map((p) => [p.getAttribute("loading"), p.getAttribute("fetchpriority")])).toEqual([...lines.slice(0, PRIORITY_LINE_COUNT).map(() => ["eager", "high"]), ["lazy", null]]);
    // The script reads the lines back from storage, before any page code: the same lines come first.
    new Function(cartPicturesScript(CART_PICTURES, SIGNED_OUT))();
    onTestFinished(() => preloads().forEach((link) => link.remove()));
    expect(preloaded()).toEqual(pictures.slice(0, PRIORITY_LINE_COUNT).map((p) => p.getAttribute("src")));
    await walletSettled();
  });
});

describe("the cart page", () => {
  it("empty: says so and links to the catalogue", async () => {
    renderCart({ session: "web3", lines: [] });
    expect(screen.getByTestId("cart-empty").textContent).toContain("Nothing here... yet!");
    expect(screen.getByRole("link", { name: "Start shopping" }).getAttribute("href")).toBe("/shop/items");
    await walletSettled();
  });

  it("web3 mixed cart: credits first on the mint, MANA only on the bundle, separate totals and groups, then both groups settle", async () => {
    onTestFinished(marketplaceOn());
    const { demo } = renderCart({ session: "web3", lines: MIXED });
    const mint = screen.getByRole("article", { name: "Rainbow Hat" });
    const bundle = screen.getByRole("article", { name: "Party Bundle" });
    // No line has a chooser; the bundle says how it is paid, and why.
    expect(within(mint).queryByTestId("cart-line-payment")).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(within(bundle).getByTestId("cart-line-payment")).toHaveTextContent("Paid in MANA on Polygon. This listing sells several items together, so it is sold in MANA.");
    expect(within(bundle).getByTestId("cart-line-payment").textContent).not.toMatch(/credit/i);
    expect(within(bundle).getByTestId("cart-line-payment")).toHaveAttribute("data-tone", "info");
    expect(screen.getByTestId("total-credits").textContent).toContain("12");
    expect(screen.getByTestId("total-mana-137").textContent).toMatch(/2\s*MANA on Polygon/);
    // The bundle takes the credits rail away, so the button is Checkout.
    expect(screen.queryByTestId("pay-with-credits")).toBeNull();
    // Two currencies pay it, so the button names no figure.
    expect(screen.getByTestId("pay-with-credits-topup")).toHaveAccessibleName("Checkout");

    await clickWhenEnabled(confirmButton);
    const approve = await screen.findByTestId("authorize-step-action");
    // The purchase's own dialog, with the MANA it is paid from. It holds no leave question before the MANA is authorized.
    const dialog = within(screen.getByRole("dialog", { name: "Complete your purchase" }));
    expect(leaving()).toBe(false);
    expect(dialog.getByTestId("cart-checkout-balance")).toHaveTextContent("MANA balance:");
    // The contract the step names is the marketplace the bundle settles on: by the name a person reads, linked to its address.
    expect(dialog.getByRole("link", { name: "Decentraland Marketplace (opens in a new tab)" })).toHaveAttribute("href", `https://polygonscan.com/address/${BOOK.marketplace.contract}`);
    expect(dialog.getByRole("heading", { name: "Authorize MANA" })).toBeTruthy();
    expect(dialog.getByText("Only the first time for this contract").parentElement!.parentElement).toHaveTextContent("This purchase takes 2 MANA. It stays authorized for later purchases too, until you turn it off in Settings.");
    // A press outside the card isn't an answer: the purchase stays.
    const card = screen.getByTestId("cart-checkout");
    fireEvent.pointerDown(card, { clientX: 10, clientY: 10 });
    fireEvent.click(card, { clientX: 10, clientY: 10 });
    expect(approve).toBeInTheDocument();
    await act(async () => fireEvent.click(approve));
    await screen.findByText("SUCCESS PAGE");
    expect(demo.cart.getSnapshot().lines).toEqual([]);
    expect(demo.cart.getSnapshot().checkout).toBeNull();
    const auth = demo.shop.log.find((r) => r.name === "authorizeCreditBatch")!;
    expect((auth.body as { items: { usdPriceCents: number }[] }).items).toEqual([{ usdPriceCents: 115, contractAddress: BOOK.collection, itemId: "7" }]);
  });

  it("keeps the purchase on screen until the receipt's page has loaded, never an empty cart", async () => {
    let open!: (page: { default: () => ReactElement }) => void;
    const Success = lazy(() => new Promise<{ default: () => ReactElement }>((resolve) => (open = resolve)));
    const demo = createDemo({ session: "web3", lines: [HAT_LINE] });
    render(
      <DemoShell demo={demo} routes={{ "/shop/success": <Success /> }}>
        <CartPage />
      </DemoShell>,
    );
    const cart = screen.getByRole("main");
    await clickWhenEnabled(confirmButton);
    await waitFor(() => expect(demo.cart.getSnapshot().lines).toEqual([]));
    await act(async () => {});
    expect(screen.queryByTestId("cart-empty")).toBeNull();
    // The very same one, not another that starts its dialog over.
    expect(screen.getByRole("main")).toBe(cart);
    expect(screen.getByTestId("cart-checkout")).toBeTruthy();
    expect(screen.getByText("Rainbow Hat")).toBeTruthy();
    // The purchase is done, so the page can be left while the receipt's is on its way.
    await waitFor(() => expect(leaving()).toBe(false));
    expect(screen.getByTestId("cart-checkout")).toBeTruthy();
    await act(async () => open({ default: () => <p>SUCCESS PAGE</p> }));
    expect(await screen.findByText("SUCCESS PAGE")).toBeTruthy();
  });

  it("shows the purchase's second step in the same dialog while the wallet signs it, and holds the page then", async () => {
    onTestFinished(marketplaceOn());
    const { demo } = renderCart({ session: "web3", lines: [MIXED[1]!] });
    // The wallet answers the authorization, and holds the purchase it is asked for next.
    const request = demo.wallet.request.bind(demo.wallet);
    let signed = 0;
    demo.wallet.request = (async (args: Parameters<typeof request>[0]) => {
      if (args.method === "eth_signTypedData_v4" && ++signed === 2) demo.wallet.next = "hold";
      return request(args);
    }) as typeof demo.wallet.request;
    await clickWhenEnabled(confirmButton);
    const approve = await screen.findByTestId("authorize-step-action");
    const dialog = screen.getByTestId("cart-checkout");
    await act(async () => fireEvent.click(approve));
    await waitFor(() => expect(signed).toBe(2), { timeout: 5000 });
    expect(screen.getByTestId("cart-checkout")).toBe(dialog);
    expect(within(dialog).getByRole("group", { name: "Buy Party Bundle" })).toHaveTextContent("Now confirm the purchase in your wallet: Party Bundle for 2 MANA.");
    expect(leaving()).toBe(true);
    expect(within(dialog).queryByRole("button", { name: "Close" })).toBeNull();
    await act(async () => demo.wallet.release());
    expect(await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 })).toBeTruthy();
  });

  describe("with an authorization the wallet never answered for", () => {
    const auth = getManaSpendingAuthorization(CHAIN.POLYGON, BOOK.marketplace.contract);
    /** One asked of the wallet from another page, with no word of whether it went. */
    const lost = (amount?: bigint) =>
      inTurn({ chainId: CHAIN.POLYGON, from: BOOK.buyer, to: auth.contractAddress, data: encodeAuthorizationCall(auth, true, amount) }, "wallet", { review: freshReview(), reads: { nonce: async () => 0n, over: async () => false } }, async (turn) => void turn.open());
    const asked = (demo: ReturnType<typeof renderCart>["demo"]) => demo.wallet.requests.filter((r) => r.method === "eth_signTypedData_v4" || r.method === "eth_sendTransaction").length;
    const authorize = async () => {
      await clickWhenEnabled(confirmButton);
      await act(async () => fireEvent.click(await screen.findByTestId("authorize-step-action", undefined, { timeout: 4000 })));
      return screen.findByTestId("authorize-step-warned", undefined, { timeout: 4000 });
    };
    const again = async () => {
      await act(async () => void (await new Promise((r) => setTimeout(r, 600))));
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
    };
    const WARNS = "We couldn't confirm your last try. It may still go through and allow all your MANA again, even if you turn that off later. Wait a few minutes before you try again. If it's pending in your wallet, cancel it there first.";

    it("warns before it asks for anything, and Try again authorizes once and buys", async () => {
      onTestFinished(marketplaceOn());
      await lost();
      const { demo } = renderCart({ session: "web3", lines: [MIXED[1]!] });
      expect(within(await authorize()).getByRole("alert").textContent).toBe(WARNS);
      expect(screen.getByRole("dialog", { name: "Check your last try" })).toBeTruthy();
      expect([asked(demo), demo.relay.posts.length]).toEqual([0, 0]);
      await again();
      expect(await screen.findByText("SUCCESS PAGE", undefined, { timeout: 4000 })).toBeTruthy();
      expect([demo.relay.posts.length, demo.wallet.sent.length]).toEqual([2, 0]);
    }, 15_000);

    it("closed on the warning, the next checkout starts with nothing chosen", async () => {
      onTestFinished(marketplaceOn());
      await lost();
      const { demo } = renderCart({ session: "web3", lines: [MIXED[1]!] });
      await authorize();
      await act(async () => fireEvent.click(within(screen.getByTestId("authorize-step-warned")).getByRole("button", { name: "Close" })));
      await waitFor(() => expect(screen.queryByTestId("authorize-step-warned")).toBeNull());
      const close = screen.queryByRole("button", { name: "Close" });
      if (close) await act(async () => fireEvent.click(close));
      await authorize();
      expect([asked(demo), demo.relay.posts.length]).toEqual([0, 0]);
    }, 15_000);

    it("turned down by the relay, it is paid for only once that is chosen too", async () => {
      onTestFinished(marketplaceOn());
      await lost();
      const { demo } = renderCart({ session: "web3", lines: [MIXED[1]!] });
      Object.assign(demo.relay.state, { mode: "refuse", refuseStatus: 503 });
      onTestFinished(fakeChain({}));
      await authorize();
      await again();
      const pays = await screen.findByTestId("authorize-step-pays", undefined, { timeout: 4000 });
      expect(within(pays).getByRole("alert")).toHaveTextContent("If your last try also goes through, you may pay the network fee twice.");
      expect(demo.wallet.sent).toHaveLength(0);
      await clickWhenEnabled(() => within(pays).getByRole("button", { name: "Pay the fee yourself" }));
      await waitFor(() => expect(demo.wallet.sent.length).toBeGreaterThan(0), { timeout: 4000 });
      expect(demo.wallet.sent[0]!.to.toLowerCase()).toBe(auth.contractAddress.toLowerCase());
    }, 15_000);
  });

  describe("with a payment the relay turns down for its fees", () => {
    const turnedDown = async () => {
      onTestFinished(marketplaceOn());
      onTestFinished(fakeChain({}));
      // Credits pay for the hat, then MANA for the bundle.
      const view = renderCart({ session: "web3", lines: MIXED }, (d) => void Object.assign(d.relay.state, { mode: "refuse", refuseStatus: 503 }));
      await clickWhenEnabled(confirmButton);
      return { ...view, pays: await screen.findByTestId("purchase-pays", undefined, { timeout: 4000 }) };
    };
    const asks = (demo: ReturnType<typeof createDemo>) => demo.wallet.requests.filter((r) => r.method === "eth_sendTransaction").length;

    it("shows only what that payment buys, and the wallet is asked for it once its fee is chosen", async () => {
      const { demo, pays } = await turnedDown();
      expect(within(pays).getAllByText("Rainbow Hat")).toHaveLength(1);
      expect(pays).toHaveTextContent(/Credits/);
      expect(pays).not.toHaveTextContent(/MANA/);
      expect(asks(demo)).toBe(0);
      await payTheFee(pays);
      await waitFor(() => expect(asks(demo)).toBe(1), { timeout: 4000 });
    }, 15_000);

    it("keeps the price it was confirmed at when the cart can't price it any more", async () => {
      onTestFinished(marketplaceOn());
      onTestFinished(fakeChain({}));
      let priced = true;
      const hat: DemoLine = { ...HAT_LINE, offer: (s) => (priced ? storeMint(s) : withoutCredits(storeMint(s))) };
      const { demo } = renderCart({ session: "web3", lines: [hat, BUNDLE_LINE] }, (d) => void Object.assign(d.relay.state, { mode: "refuse", refuseStatus: 503 }));
      await clickWhenEnabled(confirmButton);
      const pays = await screen.findByTestId("purchase-pays", undefined, { timeout: 4000 });
      const price = within(pays).getByText(/^\d+ Credits$/).textContent;
      expect(price).not.toBe("0 Credits");
      priced = false;
      // Another line leaving the cart has it priced again.
      await act(async () => demo.cart.remove(demo.lines[1]!.id));
      await waitFor(() => expect(screen.getAllByText(/Credits price/).length).toBeGreaterThan(0));
      expect(within(screen.getByTestId("purchase-pays")).getByText(/^\d+ Credits$/).textContent).toBe(price);
    }, 15_000);

    it("left for later after another payment went through, the cart says which one is left to pay", async () => {
      onTestFinished(marketplaceOn());
      onTestFinished(fakeChain({}));
      const { demo } = renderCart({ session: "web3", lines: MIXED }, (d) => {
        d.chain.allowances.set(`137:${BOOK.buyer.toLowerCase()}:${BOOK.marketplace.contract.toLowerCase()}`, 10n ** 30n);
        const relayed = d.services.fetchImpl!;
        let posts = 0;
        d.services.fetchImpl = (async (...args: Parameters<typeof fetch>) => {
          if (++posts > 1) Object.assign(d.relay.state, { mode: "refuse", refuseStatus: 503 });
          return relayed(...args);
        }) as typeof fetch;
      });
      await clickWhenEnabled(confirmButton);
      const pays = await screen.findByTestId("purchase-pays", undefined, { timeout: 6000 });
      const dialog = pays.closest<HTMLElement>("dialog,[role=dialog]")!;
      expect(within(dialog).getByTestId("cart-checkout-balance")).toHaveTextContent(/My MANA Balance/);
      expect(asks(demo)).toBe(0);
      await act(async () => fireEvent.click(within(pays).getByRole("button", { name: "Try again later" })));
      const left = await screen.findByTestId("cart-unfinished");
      expect(within(left).getAllByRole("listitem")).toHaveLength(2);
      expect(left).toHaveTextContent("This payment wasn't sent. Not paid yet: Party Bundle for 2 MANA on Polygon.");
      expect(left).toHaveTextContent("Another payment went through and won't be charged again.");
      expect(within(left).getByRole("button", { name: "Resume" })).toBeEnabled();
    }, 15_000);

    it.each(["Credits", "MANA"] as const)("the wallet moving to another account ends the choice, paid in %s: no failure is shown, nothing is sent and nothing stays held", async (pays) => {
      onTestFinished(marketplaceOn());
      onTestFinished(fakeChain({}));
      const { demo } = renderCart({ session: "web3", lines: [pays === "MANA" ? BUNDLE_LINE : HAT_LINE] }, (d) => {
        d.chain.allowances.set(`137:${BOOK.buyer.toLowerCase()}:${BOOK.marketplace.contract.toLowerCase()}`, 10n ** 30n);
        Object.assign(d.relay.state, { mode: "refuse", refuseStatus: 503 });
      });
      const paying = () => demo.services.locks!.request(manaPaymentLock(BOOK.buyer), { ifAvailable: true }, async (lock) => lock === null);
      await clickWhenEnabled(() => screen.queryByTestId("pay-with-mana") ?? confirmButton());
      await screen.findByTestId("purchase-pays", undefined, { timeout: 4000 });
      expect(await paying()).toBe(pays === "MANA");
      await act(async () => demo.wallet.emit("accountsChanged", [`0x${"e".repeat(40)}`]));
      await waitFor(() => expect(screen.queryByTestId("purchase-pays")).toBeNull());
      await waitFor(async () => expect([await paying(), demo.shop.log.filter((r) => r.name === "cancelCreditAuthorizations").length]).toEqual([false, pays === "MANA" ? 0 : 1]));
      expect(screen.queryByText("Oops! Something went wrong")).toBeNull();
      expect(asks(demo)).toBe(0);
    }, 15_000);

    it("left for later, the cart is back as it was, with no failure, nothing sent and its Credits given back", async () => {
      const { demo, pays } = await turnedDown();
      await act(async () => fireEvent.click(within(pays).getByRole("button", { name: "Try again later" })));
      await waitFor(() => expect(demo.shop.log.filter((r) => r.name === "cancelCreditAuthorizations")).toHaveLength(1));
      await waitFor(() => expect(screen.queryByTestId("purchase-pays")).toBeNull());
      await waitFor(() => expect(confirmButton()).toBeEnabled());
      expect(screen.queryByTestId("authorize-step-action")).toBeNull();
      expect(demo.wallet.requests.filter((r) => r.method === "eth_signTypedData_v4")).toHaveLength(1);
      expect(screen.queryByText("Oops! Something went wrong")).toBeNull();
      expect(demo.cart.getSnapshot().lines).toHaveLength(2);
      expect(asks(demo)).toBe(0);
    }, 15_000);
  });

  it("says that a payment was sent once the relay has it, whatever became of the one before it", async () => {
    onTestFinished(marketplaceOn());
    let answer = () => {};
    let taken = Promise.resolve();
    // Credits pay for the hat first, then MANA for the bundle.
    const { demo } = renderCart({ session: "web3", lines: MIXED }, (d) => {
      const relayed = d.services.fetchImpl!;
      d.services.fetchImpl = (async (...args: Parameters<typeof relayed>) => (await taken, relayed(...args))) as typeof relayed;
    });
    await clickWhenEnabled(confirmButton);
    const approve = await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 });
    expect(demo.cart.getSnapshot().checkout?.groups.map((g) => g.status)).toEqual(["confirmed", "authorizing"]);
    const request = demo.wallet.request.bind(demo.wallet);
    let signed = 0;
    demo.wallet.request = (async (args: Parameters<typeof request>[0]) => {
      if (args.method === "eth_signTypedData_v4" && ++signed === 2) demo.wallet.next = "hold";
      return request(args);
    }) as typeof demo.wallet.request;
    await act(async () => fireEvent.click(approve));
    await waitFor(() => expect(signed).toBe(2), { timeout: 5000 });
    const buying = within(screen.getByTestId("cart-checkout")).getByRole("group", { name: "Buy Party Bundle" });
    expect(buying).toHaveTextContent("Now confirm the purchase in your wallet: Party Bundle for 2 MANA.");
    taken = new Promise<void>((resolve) => (answer = resolve));
    await act(async () => demo.wallet.release());
    await waitFor(() => expect(buying).toHaveTextContent("Your purchase was sent: Party Bundle for 2 MANA."));
    await act(async () => answer());
    expect(await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 })).toBeTruthy();
  });

  it("shows each item bought on the receipt as the cart had it: its rarity's glow and its category", async () => {
    const demo = createDemo({ session: "web3", lines: [{ ...HAT_LINE, category: "wearable", wearableCategory: "mask", rarity: "epic" }] });
    render(
      <DemoShell demo={demo} routes={{ "/shop/success": <SuccessPage /> }}>
        <CartPage />
      </DemoShell>,
    );
    await clickWhenEnabled(confirmButton);
    const done = await screen.findByTestId("success-done", undefined, { timeout: 5000 });
    expect(loadReceipt()?.items).toEqual([expect.objectContaining({ name: "Rainbow Hat", category: "wearable", wearableCategory: "mask", rarity: "epic" })]);
    const [card] = within(done).getAllByRole("listitem");
    expect(card!.querySelector("[data-rarity]")).toHaveAttribute("data-rarity", "epic");
  });

  describe("when it buys new copies", () => {
    const COPIES: DemoLine = { ...HAT_LINE, category: "wearable", rarity: "epic", quantity: 2 };
    const kept = () => JSON.parse(sessionStorage.getItem("dcl-shop-bought:v1") ?? "[]") as { kind: string; tokenId?: string }[];
    const receiptPage = (demo: ReturnType<typeof createDemo>) =>
      render(
        <DemoShell demo={demo} routes={{ "/shop/success": <SuccessPage /> }}>
          <CartPage />
        </DemoShell>,
      );
    beforeEach(() => {
      resetConfirmedForTests();
      sessionStorage.clear();
    });

    it("keeps each token its receipt names for My Items, and only then says they are there", async () => {
      const demo = createDemo({ session: "web3", lines: [COPIES] });
      const { receipt } = demo.chain;
      let seen = 0;
      let answer!: () => void;
      const answered = new Promise<void>((resolve) => (answer = resolve));
      // The payment's own wait reads it first: what it made is read after.
      demo.chain.receipt = async (...asked) => {
        if (++seen > 1) await answered;
        return receipt.call(demo.chain, ...asked);
      };
      receiptPage(demo);
      await clickWhenEnabled(confirmButton);
      const done = await screen.findByTestId("success-done", undefined, { timeout: 5000 });
      expect(done).toHaveTextContent("Your purchase was successful!");
      expect(done).not.toHaveTextContent("My Items tab");
      await act(async () => answer());
      await waitFor(() => expect(done).toHaveTextContent("You can find your item in the My Items tab."));
      expect(kept().map(({ kind, tokenId }) => [kind, BigInt(tokenId!) & 0xffffn])).toEqual([["token", 1n], ["token", 2n]]);
    });

    it("keeps the token of a cart paid in MANA", async () => {
      const demo = createDemo({ session: "web3", lines: [{ ...COPIES, quantity: 1 }] });
      demo.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 21n);
      receiptPage(demo);
      await clickWhenEnabled(() => screen.getByTestId("pay-with-mana"));
      await act(async () => fireEvent.click(await screen.findByTestId("authorize-step-action")));
      const done = await screen.findByTestId("success-done", undefined, { timeout: 5000 });
      await waitFor(() => expect(done).toHaveTextContent("You can find your item in the My Items tab."));
      expect(kept()).toEqual([expect.objectContaining({ kind: "token" })]);
      expect(demo.shop.log.some((r) => r.name === "authorizeCreditBatch")).toBe(false);
    });

    it("keeps the token of each payment of a cart that pays one item with Credits and another in MANA", async () => {
      onTestFinished(marketplaceOn());
      const demo = createDemo({ session: "web3", lines: MIXED.map((line) => ({ ...line, category: "wearable" })) });
      receiptPage(demo);
      await clickWhenEnabled(confirmButton);
      await act(async () => fireEvent.click(await screen.findByTestId("authorize-step-action")));
      const done = await screen.findByTestId("success-done", undefined, { timeout: 5000 });
      await waitFor(() => expect(done).toHaveTextContent("You can find your item in the My Items tab."));
      expect(kept().map(({ kind }) => kind)).toEqual(["token", "token"]);
      // One copy each: neither payment's receipt names what the other bought.
      expect([...demo.chain.logs.values()].filter((logs) => logs.length > 1)).toEqual([]);
      expect(new Set(kept().map(({ tokenId }) => tokenId)).size).toBe(2);
    });

    it("only waits for the server's word of a payment that was already on its way when the page opened", async () => {
      const hash = `0x${"a7".repeat(32)}`;
      const demo = createDemo({
        session: "web3",
        lines: [COPIES],
        checkout: (_lines, cart) => {
          const [line] = cart.getSnapshot().lines;
          const state = newCheckout(BOOK.buyer, partitionCart([{ line: line!, offer: storeMint(web3()) }], web3()).groups, Date.now(), "earlier");
          state.groups[0] = { ...state.groups[0]!, status: "pending", txHash: hash, creditIds: ["0xabc"], attempts: 1 };
          return state;
        },
      });
      const { token } = demo.cart.getSnapshot().lines[0]!.asset;
      demo.chain.receipts.set(hash, "success");
      demo.chain.logs.set(hash, [1, 2].map((issued) => mintLog(BOOK.collection, token.kind === "item" ? token.itemId : "", BOOK.buyer, issued)));
      receiptPage(demo);
      const done = await screen.findByTestId("success-done", undefined, { timeout: 5000 });
      await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 50))));
      expect(kept().map(({ kind }) => kind)).toEqual(["copies"]);
      expect(done).not.toHaveTextContent("My Items tab");
    });
  });

  it("off the relay's chain, the step asks for the most the sale can pull, and the wallet approves exactly that before the sale", async () => {
    onTestFinished(marketplaceOn());
    // A Polygon bundle on an Amoy deployment: the relay runs Amoy only, so the buyer's wallet approves and buys.
    (window as { __SHOP_CHAIN__?: unknown }).__SHOP_CHAIN__ = { settlementChainId: 80002 };
    onTestFinished(() => void delete (window as { __SHOP_CHAIN__?: unknown }).__SHOP_CHAIN__);
    // The direct approval runs under the browser's Web Locks, which jsdom has none of.
    Object.defineProperty(navigator, "locks", { value: createFakeLocks(), configurable: true });
    onTestFinished(() => void Reflect.deleteProperty(navigator, "locks"));
    const { demo } = renderCart({ session: "web3", lines: [MIXED[1]!] }, (demo) => {
      // What the wallet sends mines: an approve sets the allowance it names.
      const request = demo.wallet.request.bind(demo.wallet);
      demo.wallet.request = async (args) => {
        const answer = await request(args);
        if (args.method === "eth_sendTransaction") {
          const tx = (args.params as [{ data: Hex }])[0];
          if (tx.data.startsWith("0x095ea7b3")) {
            const [spender, amount] = decodeFunctionData({ abi: ERC20_ABI, data: tx.data }).args as [string, bigint];
            demo.chain.allowances.set(`137:${BOOK.buyer.toLowerCase()}:${spender.toLowerCase()}`, amount);
          }
          demo.chain.receipts.set(String(answer).toLowerCase(), "success");
        }
        return answer;
      };
    });
    await clickWhenEnabled(confirmButton);
    const approve = await screen.findByTestId("authorize-step-action");
    // The bundle's price is set in US dollars: 2 MANA now, and up to 2% more at settlement.
    expect(screen.getByText("Only what this purchase needs").parentElement!.parentElement).toHaveTextContent("Up to 2.04 MANA");
    await act(async () => fireEvent.click(approve));
    await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
    const [grant, sale] = demo.wallet.sent;
    expect(decodeFunctionData({ abi: ERC20_ABI, data: grant!.data })).toMatchObject({ functionName: "approve", args: [expect.stringMatching(/^0x/), 2_040_000_000_000_000_000n] });
    expect(decodeFunctionData({ abi: MARKETPLACE_ABI, data: sale!.data }).functionName).toBe("accept");
    expect(demo.wallet.sent).toHaveLength(2);
    expect(demo.relay.posts).toHaveLength(0);
  });

  describe("a cart that changes while the wallet signs", () => {
    /** A covered Credits cart, paid; the wallet holds its signature until released. */
    async function paidAndHeld() {
      const rendered = renderCart({ session: "web3", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }] });
      const { demo } = rendered;
      await waitFor(() => expect(screen.getByTestId("pay-with-credits")).toBeEnabled());
      demo.wallet.next = "hold";
      await clickWhenEnabled(() => screen.getByTestId("pay-with-credits"));
      await waitFor(() => expect(demo.wallet.requests.some((r) => r.method === "eth_signTypedData_v4")).toBe(true), { timeout: 5000 });
      return { demo, lineId: demo.cart.getSnapshot().lines[0]!.id };
    }
    async function release(demo: ReturnType<typeof createDemo>) {
      await act(async () => {
        demo.wallet.release();
        await new Promise((r) => setTimeout(r, 50));
      });
    }

    it("a line removed before the wallet answers: nothing is relayed, and its credit goes back", async () => {
      const { demo, lineId } = await paidAndHeld();
      act(() => demo.cart.removeLines([lineId]));
      expect(demo.cart.getSnapshot().lines).toEqual([]);
      await release(demo);
      expect(demo.relay.posts).toHaveLength(0);
      expect(demo.wallet.sent).toHaveLength(0);
      expect(demo.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(true);
    });

    it("a change undone before the wallet answers doesn't bring the confirmation back: nothing is relayed", async () => {
      const { demo, lineId } = await paidAndHeld();
      act(() => demo.cart.setQuantity(lineId, 2));
      act(() => demo.cart.setQuantity(lineId, 1));
      await release(demo);
      expect(demo.relay.posts).toHaveLength(0);
      expect(demo.wallet.sent).toHaveLength(0);
    });

    it("a change undone within one batch, before the page renders again, still ends the confirmation: nothing is relayed", async () => {
      const { demo, lineId } = await paidAndHeld();
      const quantities: (number | undefined)[] = [];
      const off = demo.cart.subscribe(() => quantities.push(demo.cart.getSnapshot().lines[0]?.quantity));
      act(() => {
        demo.cart.setQuantity(lineId, 2);
        demo.cart.setQuantity(lineId, 1);
      });
      off();
      expect(quantities).toEqual([2, 1]);
      await release(demo);
      expect(demo.relay.posts).toHaveLength(0);
      expect(demo.wallet.sent).toHaveLength(0);
      expect(demo.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(true);
    });

    it("the wallet switching accounts while the sign-in stays: nothing is relayed, and the credit goes back", async () => {
      const { demo } = await paidAndHeld();
      act(() => demo.wallet.emit("accountsChanged", [BOOK.reseller]));
      await waitFor(() => expect(screen.getByText("Your wallet switched accounts")).toBeTruthy());
      await release(demo);
      expect(demo.relay.posts).toHaveLength(0);
      expect(demo.wallet.sent).toHaveLength(0);
      expect(demo.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(true);
    });

    it("a switch away and back within one batch still ends the confirmation: nothing is relayed", async () => {
      const { demo } = await paidAndHeld();
      act(() => {
        demo.wallet.emit("accountsChanged", [BOOK.reseller]);
        demo.wallet.emit("accountsChanged", [BOOK.buyer]);
      });
      await release(demo);
      expect(demo.relay.posts).toHaveLength(0);
      expect(demo.wallet.sent).toHaveLength(0);
    });

    it.each([
      ["a disconnect", false],
      ["a disconnect then a reconnect", true],
    ])("%s from the wallet, its account kept: nothing is relayed, and the credit goes back", async (_case, reconnect) => {
      const { demo } = await paidAndHeld();
      act(() => {
        demo.wallet.emit("disconnect", { code: 1011, message: "Disconnected" });
        if (reconnect) demo.wallet.emit("connect", { chainId: "0x89" });
      });
      await release(demo);
      expect(demo.relay.posts).toHaveLength(0);
      expect(demo.wallet.sent).toHaveLength(0);
      expect(demo.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(true);
    });

    it("older MetaMask's transient disconnect (1013) keeps the confirmation: the purchase is relayed", async () => {
      const { demo } = await paidAndHeld();
      act(() => demo.wallet.emit("disconnect", { code: 1013, message: "Try again later" }));
      await release(demo);
      await waitFor(() => expect(demo.relay.posts).toHaveLength(1), { timeout: 5000 });
    });

    it("a transient disconnect followed by an account change still ends the confirmation: nothing is relayed", async () => {
      const { demo } = await paidAndHeld();
      act(() => {
        demo.wallet.emit("disconnect", { code: 1013, message: "Try again later" });
        demo.wallet.emit("accountsChanged", [BOOK.reseller]);
      });
      await release(demo);
      expect(demo.relay.posts).toHaveLength(0);
      expect(demo.wallet.sent).toHaveLength(0);
      expect(demo.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(true);
    });

    it("a disconnect while no purchase runs ends nothing: the next purchase goes through", async () => {
      const { demo } = renderCart({ session: "web3", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }] });
      await waitFor(() => expect(screen.getByTestId("pay-with-credits")).toBeEnabled());
      act(() => demo.wallet.emit("disconnect", { code: 1011, message: "Disconnected" }));
      await clickWhenEnabled(() => screen.getByTestId("pay-with-credits"));
      await waitFor(() => expect(demo.relay.posts).toHaveLength(1), { timeout: 5000 });
    });

    it("the stock running out at the same price before the wallet answers: nothing is relayed, and the credit goes back", async () => {
      onTestFinished(marketplaceOn());
      let soldOut = false;
      const { demo } = renderCart({ session: "web3", lines: [MIXED[0]!] }, (d) => {
        const read = d.services.fetchOffers!;
        d.services.fetchOffers = async (ls, signal) => {
          const offers = await read(ls, signal);
          return soldOut ? Object.fromEntries(Object.entries(offers).map(([id, o]) => [id, o ? { ...o, available: 0 } : o])) : offers;
        };
      });
      await waitFor(() => expect(screen.getByTestId("pay-with-credits")).toBeEnabled());
      demo.wallet.next = "hold";
      await clickWhenEnabled(() => screen.getByTestId("pay-with-credits"));
      await waitFor(() => expect(demo.wallet.requests.some((r) => r.method === "eth_signTypedData_v4")).toBe(true), { timeout: 5000 });
      soldOut = true;
      // Another item added to the cart has the cart check its prices again; the reviewed line keeps its price.
      const other = bundleOrder(demo.session);
      act(() => demo.cart.add({ asset: other.asset, listing: { tradeId: "trade-bundle-1" }, display: { name: "Other" }, seen: other }));
      await waitFor(() => expect(screen.getByRole("article", { name: "Rainbow Hat" }).textContent).toMatch(/out of stock|only 0 left/i));
      await release(demo);
      expect(demo.relay.posts).toHaveLength(0);
      expect(demo.wallet.sent).toHaveLength(0);
      expect(demo.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(true);
    });

    it("Resume keeps the same contract: the wallet switching accounts before it answers relays nothing", async () => {
      const { demo } = renderCart({ session: "web3", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }], checkout: seeded("failed") });
      demo.wallet.next = "hold";
      await clickWhenEnabled(() => screen.getByTestId("resume-checkout"));
      await waitFor(() => expect(demo.wallet.requests.some((r) => r.method === "eth_signTypedData_v4")).toBe(true), { timeout: 5000 });
      act(() => demo.wallet.emit("accountsChanged", [BOOK.reseller]));
      await release(demo);
      expect(demo.relay.posts).toHaveLength(0);
      expect(demo.wallet.sent).toHaveLength(0);
    });

    /**
     * MIXED (a store mint and a bundle), paid from Confirm or Resume, with the bundle's listing replaced at settlement:
     * the mint's group runs alone and the wallet holds its signature. Only then does the price check that settlement
     * asked for land, and it finds the bundle gone.
     */
    async function mintHeldWhileTheStaleBundleRequotes(start: "confirm" | "resume") {
      onTestFinished(marketplaceOn());
      let settledStale = false;
      let landRequote = () => {};
      const requote = new Promise<void>((r) => (landRequote = r));
      const { demo } = renderCart(
        {
          session: "web3",
          lines: MIXED,
          ...(start === "resume" ? { checkout: seededMixed() } : {}),
          resolvers: {
            trade: async (line) => {
              if (line.listing.tradeId !== "trade-bundle-1") return null;
              settledStale = true;
              return creatorTrade({ id: "trade-bundle-2" });
            },
          },
        },
        (d) => {
          const read = d.services.fetchOffers!;
          d.services.fetchOffers = async (ls, signal) => {
            const offers = await read(ls, signal);
            if (!settledStale) return offers;
            await requote;
            return Object.fromEntries(Object.entries(offers).map(([id, o]) => [id, o && !o.bundle ? o : null]));
          };
        },
      );
      demo.wallet.next = "hold";
      await clickWhenEnabled(start === "resume" ? () => screen.getByTestId("resume-checkout") : confirmButton);
      await waitFor(() => expect(demo.wallet.requests.some((r) => r.method === "eth_signTypedData_v4")).toBe(true), { timeout: 5000 });
      await act(async () => landRequote());
      await within(screen.getByRole("article", { name: "Party Bundle" })).findByText("No longer available: sold or removed.");
      const mint = demo.cart.getSnapshot().lines.find((l) => l.display.name === "Rainbow Hat")!;
      return { demo, mintId: mint.id };
    }

    it.each(["confirm", "resume"] as const)("a line settlement leaves out doesn't end the groups that run (%s): the mint is relayed and bought", async (start) => {
      const { demo } = await mintHeldWhileTheStaleBundleRequotes(start);
      await release(demo);
      await waitFor(() => expect(demo.relay.posts).toHaveLength(1), { timeout: 5000 });
      await waitFor(() => expect(demo.cart.getSnapshot().lines.map((l) => l.display.name)).toEqual(["Party Bundle"]), { timeout: 5000 });
    });

    it("a change to the line that still runs ends the confirmation as before: nothing is relayed, and the credit goes back", async () => {
      const { demo, mintId } = await mintHeldWhileTheStaleBundleRequotes("confirm");
      act(() => demo.cart.setQuantity(mintId, 2));
      await release(demo);
      expect(demo.relay.posts).toHaveLength(0);
      expect(demo.wallet.sent).toHaveLength(0);
      expect(demo.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(true);
    });
  });

  /** MIXED's two groups, left failed by an earlier checkout. */
  function seededMixed(): DemoScenario["checkout"] {
    return (_lines, cart) => {
      const session = { kind: "web3", wallet: BOOK.buyer } as const;
      const offers = [storeMint(session), bundleOrder(session)];
      const part = partitionCart(cart.getSnapshot().lines.map((line, i) => ({ line, offer: offers[i]! })), session);
      const state = newCheckout(BOOK.buyer, part.groups, Date.now(), "earlier");
      state.groups = state.groups.map((g) => ({ ...g, status: "failed", attempts: 1, failure: { kind: "rejected", message: "The request was cancelled." } }));
      return state;
    };
  }

  it.each([
    ["shows the cart's Credits on the button while all of it is still to buy", false],
    ["shows no figure on the button when a line was already bought, and buys only the other", true],
  ])("%s", async (_, bought) => {
    const offers = [(s: Parameters<typeof creatorOrder>[0]) => creatorOrder(s), (s: Parameters<typeof storeMint>[0]) => storeMint(s, "wearable", 8n)];
    const { demo } = renderCart({
      session: "web3",
      lines: [{ offer: offers[0]!, listing: { tradeId: "trade-creator-1" }, name: "Order" }, { offer: offers[1]!, name: "Mint" }],
      checkout: bought
        ? (_lines, cart) => {
            const session = { kind: "web3", wallet: BOOK.buyer } as const;
            const part = partitionCart(cart.getSnapshot().lines.map((line, i) => ({ line, offer: offers[i]!(session) })), session);
            const state = newCheckout(BOOK.buyer, part.groups, Date.now(), "earlier");
            const order = cart.getSnapshot().lines[0]!.id;
            state.groups = state.groups.map((g) => (g.lineIds.includes(order) ? { ...g, status: "confirmed", attempts: 1, txHash: `0x${"ab".repeat(32)}` } : g));
            return state;
          }
        : undefined,
    });
    const button = () => screen.getByTestId("pay-with-credits");
    await waitFor(() => {
      expect(button()).toBeEnabled();
      expect(button()).toHaveAccessibleName(bought ? "Checkout" : "Checkout 22 Credits");
    });
    await clickWhenEnabled(button);
    await waitFor(() => expect(demo.shop.log.some((r) => r.name === "authorizeCreditBatch")).toBe(true));
    const asked = demo.shop.log.filter((r) => r.name === "authorizeCreditBatch").map((r) => JSON.stringify(r.body));
    expect(asked.some((b) => /"itemId":"?8"?/.test(b))).toBe(true);
    expect(asked.some((b) => /"itemId":"?7"?/.test(b))).toBe(!bought);
  });

  it("a covered credits cart pays from one Checkout button, and the line has no chooser", async () => {
    renderCart({ session: "web3", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }] });
    await waitFor(() => expect(screen.getByTestId("pay-with-credits")).toBeEnabled());
    expect(screen.getByTestId("pay-with-credits")).toHaveAccessibleName("Checkout 12 Credits");
    expect(within(screen.getByRole("article", { name: "Rainbow Hat" })).queryByTestId("cart-line-payment")).toBeNull();
    expect(screen.queryByText(/Your Credits/)).toBeNull();
  });

  it("quantities: a mint steps up to the server's stock", async () => {
    const { demo } = renderCart({ session: "web3", lines: MIXED });
    const mint = screen.getByRole("article", { name: "Rainbow Hat" });
    fireEvent.click(within(mint).getByRole("button", { name: "More Rainbow Hat" }));
    expect(demo.cart.getSnapshot().lines[0]!.quantity).toBe(2);
    expect(screen.getByTestId("total-credits").textContent).toContain("24");
    await walletSettled();
  });

  it("price-check outage: the choices stay, the reason is shown, nothing can be bought", async () => {
    renderCart({ session: "web3", lines: MIXED, offers: "outage" });
    expect(screen.getByRole("alert", { name: "" }).textContent ?? "").toBeDefined();
    expect(drawn("Prices can't be checked right now")).toEqual(["warning", "alert"]);
    expect(confirmButton()).toBeDisabled();
    await walletSettled();
  });

  it("no quote route and lines added from a card: the Credits line says its price is out, with a retry, never 'Checking'", () => {
    onTestFinished(marketplaceOn());
    const fromCards = [HAT_LINE, RESALE_LINE].map((l) => ({ ...l, category: "wearable", unseen: true }));
    for (const session of ["web3", "web2"] as const) {
      const { unmount } = renderCart({ session, lines: fromCards, offers: "outage" });
      expect(screen.queryByText("Checking the price…")).toBeNull();
      const mint = screen.getByRole("article", { name: "Rainbow Hat" });
      expect(within(mint).getByTestId("cart-line-payment")).toHaveTextContent(/^The Credits price is unavailable right now\. Try again in a moment\./);
      expect(within(mint).getByRole("button", { name: "Check the price again" })).toBeEnabled();
      expect(within(mint).queryByText(/MANA/)).toBeNull();
      const resale = screen.getByRole("article", { name: "Vintage Jacket" });
      expect(resale).toHaveTextContent(ON_ITS_PAGE);
      expect(within(resale).queryByTestId("cart-line-payment")).toBeNull();
      expect(confirmButton()).toBeDisabled();
      unmount();
    }
  });

  it("the quote route failing is a retryable outage, never a switch of method", async () => {
    renderCart({ session: "web3", lines: MIXED, offers: "failing" });
    await screen.findByRole("button", { name: "Try again" });
    expect(confirmButton()).toBeDisabled();
    expect(screen.queryByTestId("pay-with-mana")).toBeNull();
  });

  it("a Credits quote outage is an outage with a retry, said once per line, never a change to accept or a method to re-choose", async () => {
    const outage = (s: Parameters<typeof storeMint>[0]) => {
      const offer = storeMint(s);
      return { ...offer, quotes: offer.quotes.filter((q) => q.method !== "credits"), unavailable: [{ method: "credits" as const, missing: "manaUsdRate" as const }] };
    };
    renderCart({ session: "web2", lines: [{ offer: outage, name: "Rainbow Hat" }, MIXED[1]!] });
    await screen.findByText("The Credits price is unavailable right now");
    expect(drawn("The Credits price is unavailable right now")).toEqual(["warning", "alert"]);
    expect(screen.queryByText("Something changed since you added it")).toBeNull();
    await waitFor(() => expect(confirmButton()).toHaveAccessibleDescription("The Credits price is unavailable right now"));
    expect(document.body).not.toHaveTextContent(/Choose how to pay|Prices or availability changed|Accept the new prices/);
    const mint = screen.getByRole("article", { name: "Rainbow Hat" });
    expect(within(mint).getAllByText(/The Credits price is unavailable right now/)).toHaveLength(1);
    expect(confirmButton()).toBeDisabled();
  });

  it("stale price: the change is shown and must be accepted before confirming", async () => {
    onTestFinished(marketplaceOn());
    renderCart({ session: "web3", lines: MIXED, offers: "repriced" });
    await screen.findByRole("button", { name: "Accept the changes" });
    expect(await within(screen.getByRole("article", { name: "Rainbow Hat" })).findByText(/Price changed from 12 Credits to 14 Credits/)).toBeTruthy();
    expect(confirmButton()).toBeDisabled();
    fireEvent.click(await screen.findByRole("button", { name: "Accept the changes" }));
    await waitFor(() => expect(confirmButton()).toBeEnabled());
  });

  it("sold listing: the line says it is gone and the cart cannot be confirmed with it", async () => {
    renderCart({ session: "web3", lines: MIXED, offers: "sold" });
    await within(screen.getByRole("article", { name: "Rainbow Hat" })).findByText("No longer available: sold or removed.");
    expect(confirmButton()).toBeDisabled();
  });

  it.each<[string, DemoScenario["session"], DemoLine, boolean?]>([
    ["with a browser wallet", "web3", RESALE_LINE],
    ["with a browser wallet, before its session is read back", "web3", RESALE_LINE, true],
    ["with an email account", "web2", RESALE_LINE],
    ["signed out", "signedOut", RESALE_LINE],
    ["when it settles on Ethereum", "web3", { offer: nameResale, listing: { tradeId: "trade-name-1" }, name: "Vintage Jacket" }],
    ["when it is a classic order", "web3", { offer: (s) => legacyOrder(s), listing: { orderId: "order-1" }, name: "Vintage Jacket" }],
    ["when it is LAND", "web3", { offer: (s) => parcelResale(s), listing: { orderId: "order-1" }, name: "Vintage Jacket" }],
  ])("a resale saved in the cart before is never priced there, %s: it leads to its page, and is in the way until removed", async (_how, session, line, resolving) => {
    onTestFinished(marketplaceOn());
    const quoted: string[] = [];
    renderCart({ session, lines: [HAT_LINE, line], resolving }, (d) => {
      const read = d.services.fetchOffers!;
      d.services.fetchOffers = (lines, signal) => {
        quoted.push(...lines.map((l) => l.display.name));
        return read(lines, signal);
      };
    });
    const resale = screen.getByRole("article", { name: "Vintage Jacket" });
    expect(resale).toHaveTextContent(ON_ITS_PAGE);
    expect(within(resale).getByRole("link", { name: "Go to its page" })).toHaveAttribute("href", "/shop/items");
    expect(resale).not.toHaveTextContent(/MANA|Checking/);
    // Only the hat counts, in the units and the total.
    expect(screen.getByText(/^Total: 1 item$/)).toBeTruthy();
    expect(screen.queryByTestId(/^total-mana/)).toBeNull();
    if (session !== "signedOut") {
      const blockers = await screen.findByRole("list", { name: "Why you can't confirm yet" });
      expect(blockers).toHaveTextContent("Some items are bought on their own page, not in the cart. See the note on each item.");
    }
    // Signed out, the button only asks to sign in.
    if (session !== "signedOut") expect(confirmButton()).toBeDisabled();
    fireEvent.click(within(resale).getByRole("button", { name: "Remove Vintage Jacket" }));
    if (!resolving) await waitFor(() => expect(confirmButton()).toBeEnabled());
    expect(quoted).toContain("Rainbow Hat");
    expect(quoted).not.toContain("Vintage Jacket");
  });

  it("a resale the cart sent before it stopped taking them is still followed to the end, with its line kept as it was", async () => {
    onTestFinished(marketplaceOn());
    const session = { kind: "web3", wallet: BOOK.buyer } as const;
    const { demo } = renderCart({
      session: "web3",
      lines: [RESALE_LINE],
      checkout: (_lines, cart) => {
        const part = partitionCart(cart.getSnapshot().lines.map((line) => ({ line, offer: wearableResale(session) })), session);
        const state = newCheckout(BOOK.buyer, part.groups, Date.now(), "earlier");
        state.groups = state.groups.map((g) => ({ ...g, status: "pending", attempts: 1, txHash: `0x${"ab".repeat(32)}` }));
        return state;
      },
    });
    expect(screen.getByRole("article", { name: "Vintage Jacket" })).not.toHaveTextContent("Go to its page");
    demo.chain.receipts.set(`0x${"ab".repeat(32)}`, "success");
    await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
    expect(demo.cart.getSnapshot().lines).toEqual([]);
    expect(demo.relay.posts).toHaveLength(0);
    expect(demo.wallet.sent).toHaveLength(0);
  });

  describe("a top-up taken from the cart, resumed on an email account that can't buy all of it", () => {
    const resumed = (lines: DemoLine[], wei?: bigint) => {
      onTestFinished(marketplaceOn());
      const demo = createDemo({ session: "web2", lines });
      if (wei !== undefined) demo.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, wei);
      render(
        <ShopManaHeldContext.Provider value={wei !== undefined}>
          <DemoShell demo={demo} state={backFromTopUp(demo)} routes={{ "/shop/success": <p>SUCCESS PAGE</p> }}>
            <CartPage />
          </DemoShell>
        </ShopManaHeldContext.Provider>,
      );
      return demo;
    };
    const boughtNothing = async (demo: ReturnType<typeof createDemo>) => {
      await waitFor(() => expect(confirmButton()).toBeEnabled());
      await act(() => new Promise((r) => setTimeout(r, 300)));
      expect(screen.queryByText("SUCCESS PAGE")).toBeNull();
      expect(demo.relay.posts).toHaveLength(0);
      expect(demo.shop.log.some((r) => r.name === "authorizeCreditBatch")).toBe(false);
      expect(confirmButton()).toBeEnabled();
    };

    it("removing a resale buys nothing until the buyer presses Checkout", async () => {
      const demo = resumed([HAT_LINE, RESALE_LINE]);
      await screen.findByRole("link", { name: "Go to its page" });
      fireEvent.click(screen.getByRole("button", { name: "Remove Vintage Jacket" }));
      await boughtNothing(demo);
      await clickWhenEnabled(confirmButton);
      await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
    });

    it("too little MANA: removing the bundle buys nothing either", async () => {
      const demo = resumed(MIXED, 1n);
      await screen.findByText(/doesn't cover the items paid in MANA/);
      fireEvent.click(screen.getByRole("button", { name: "Remove Party Bundle" }));
      await boughtNothing(demo);
    });
  });

  describe("a checkout resumed on an email account holding MANA never buys part of the cart without asking for the rest", () => {
    const cartOf = (lines: DemoScenario["lines"], resolvers?: DemoScenario["resolvers"]) => {
      onTestFinished(marketplaceOn());
      const demo = createDemo({ session: "web2", lines: lines!.map((l) => ({ ...l, unseen: true })), resolvers });
      const state = backFromTopUp(createDemo({ session: "web2", lines, resolvers }));
      demo.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 21n);
      // The balance read answers once `readMana` is called.
      let readMana = () => {};
      const read = new Promise<void>((resolve) => (readMana = resolve));
      const call = demo.chain.call.bind(demo.chain);
      demo.chain.call = async (chainId, to, data) => {
        if (data.startsWith("0x70a08231")) await read;
        return call(chainId, to, data);
      };
      const page = (
        <ShopManaHeldContext.Provider value={true}>
          <DemoShell demo={demo} state={state} routes={{ "/shop/success": <p>SUCCESS PAGE</p> }}>
            <CartPage />
          </DemoShell>
        </ShopManaHeldContext.Provider>
      );
      return { demo, page, readMana };
    };

    it("waits for the MANA balance that pays the bundle", async () => {
      const { demo, page, readMana } = cartOf(MIXED);
      render(page);
      await waitFor(() => expect(within(screen.getByRole("article", { name: "Rainbow Hat" })).queryByText("Checking the price…")).toBeNull());
      await act(() => new Promise((r) => setTimeout(r, 200)));
      expect(demo.relay.posts).toHaveLength(0);
      await act(async () => readMana());
      // Both groups run, the hat's first: what matters is that the bundle's MANA is asked for.
      expect(await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 })).toBeTruthy();
      expect(screen.queryByText("SUCCESS PAGE")).toBeNull();
    });

    it("buys nothing in Credits after the bundle's MANA step is cancelled", async () => {
      const { demo, page, readMana } = cartOf([BUNDLE_LINE, HAT_LINE]);
      readMana();
      render(page);
      await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 });
      expect(demo.relay.posts).toHaveLength(0);
      fireEvent.click(within(screen.getByTestId("cart-checkout")).getByRole("button", { name: "Close" }));
      await waitFor(() => expect(screen.queryByTestId("authorize-step-action")).toBeNull());
      await act(() => new Promise((r) => setTimeout(r, 500)));
      expect(demo.relay.posts).toHaveLength(0);
      expect(screen.queryByText("SUCCESS PAGE")).toBeNull();
    });

    it("buys nothing when the last check of the prices leaves the bundle out", async () => {
      // The bundle's trade is gone by the time the resumed checkout checks it.
      const trade = vi.fn(async () => null);
      const { demo, page, readMana } = cartOf(MIXED, { trade });
      readMana();
      const startCheckout = vi.spyOn(demo.services.cart!, "startCheckout");
      render(page);
      await waitFor(() => expect(trade).toHaveBeenCalled());
      await waitFor(() => expect(confirmButton()).toBeEnabled());
      await act(() => new Promise((r) => setTimeout(r, 300)));
      expect(demo.relay.posts).toHaveLength(0);
      expect(startCheckout).not.toHaveBeenCalled();
      expect(demo.services.cart!.getSnapshot().checkout).toBeNull();
      expect(screen.queryByText("SUCCESS PAGE")).toBeNull();
    });

    it("waits for a press once the balance took more than a minute", async () => {
      const { demo, page, readMana } = cartOf(MIXED);
      const timers = vi.spyOn(globalThis, "setTimeout");
      onTestFinished(() => timers.mockRestore());
      render(page);
      await waitFor(() => expect(within(screen.getByRole("article", { name: "Rainbow Hat" })).queryByText("Checking the price…")).toBeNull());
      const minute = timers.mock.calls.filter(([, delay]) => delay === 60_000);
      expect(minute).toHaveLength(1);
      act(() => (minute[0]![0] as () => void)());
      await act(async () => readMana());
      await waitFor(() => expect(confirmButton()).toBeEnabled());
      await act(() => new Promise((r) => setTimeout(r, 300)));
      expect(demo.relay.posts).toHaveLength(0);
      expect(screen.queryByTestId("authorize-step-action")).toBeNull();
    });

    it("buys nothing while an item on Ethereum is in the way", async () => {
      const { demo, page, readMana } = cartOf([HAT_LINE, ETHEREUM_LINE]);
      readMana();
      render(page);
      expect(await screen.findByRole("list", { name: "Why you can't confirm yet" })).toHaveTextContent("Some items can't be bought in the Shop. See the note on each item.");
      await act(() => new Promise((r) => setTimeout(r, 300)));
      expect(confirmButton()).toBeDisabled();
      expect(demo.relay.posts).toHaveLength(0);
      expect(screen.queryByText("SUCCESS PAGE")).toBeNull();
    });
  });

  it("a checkout resumed with a browser wallet buys nothing beside the buyer's own listing", async () => {
    // The line counts as payable until the last check of its price.
    onTestFinished(marketplaceOn());
    const own = creatorTrade().sent[0]!;
    const trade = async () => creatorTrade({ id: "trade-bundle-1", signer: BOOK.buyer, sent: [own, { ...own, itemId: "8" }] });
    const { demo } = renderCart({ session: "web3", lines: MIXED, resolvers: { trade } }, undefined, true);
    await waitFor(() => expect(confirmButton()).toBeEnabled());
    await act(() => new Promise((r) => setTimeout(r, 600)));
    expect(demo.relay.posts).toHaveLength(0);
    expect(demo.services.cart!.getSnapshot().checkout).toBeNull();
    expect(screen.queryByText("SUCCESS PAGE")).toBeNull();
  });

  describe("a checkout resumed on the same cart buys it with no press", () => {
    const HAT: DemoScenario["lines"] = [MIXED[0]!];
    /** Where the sign-in that Checkout opens comes back to. */
    const FROM_SIGN_IN = "/shop/cart#checkout";
    afterEach(() => sessionStorage.clear());

    it.each([
      ["a sign-in", false],
      ["a top-up", true],
    ])("after %s", async (_from, toppedUp) => {
      const { demo } = renderCart({ session: "web2", lines: HAT }, (d) => {
        if (!toppedUp) stashResumeIntent({ type: "cart-checkout", cart: termsOf(d)! });
      }, toppedUp, toppedUp ? undefined : FROM_SIGN_IN);
      await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
      expect(demo.relay.posts).toHaveLength(1);
    });

    /** Checkout pressed signed out on the hat, then a sign-in to an account whose cart holds `saved`, and `hats` of that hat. */
    const signInWith = async (saved: DemoScenario["lines"], hats = 0, { offers, visitorOffers, unseen, savedMethod }: { savedMethod?: CartLine["method"]; offers?: DemoScenario["offers"]; visitorOffers?: DemoScenario["offers"]; unseen?: boolean } = {}) => {
      const demo = createDemo({ session: "web2", lines: [...HAT!.map((l) => ({ ...l, unseen })), ...saved!], offers });
      const priced = createDemo({ session: "signedOut", lines: HAT, offers: visitorOffers });
      const { cart } = demo;
      const [hat, ...own] = cart.getSnapshot().lines;
      cart.clear();
      for (const line of own) cart.add(line);
      if (hats > 0) cart.add({ ...hat!, quantity: hats });
      if (savedMethod) {
        cart.setMethod(hat!.id, savedMethod);
        demo.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 21n);
      }
      cart.scopeTo(null);
      cart.add(hat!);
      const out = render(
        <DemoShell demo={{ ...demo, host: priced.host, services: { ...demo.services, fetchOffers: priced.services.fetchOffers } }}>
          <CartPage />
        </DemoShell>,
      );
      if (unseen) await waitFor(() => expect(screen.queryByText("Checking the price…")).toBeNull());
      if (visitorOffers) await screen.findByRole("button", { name: "Accept the changes" });
      await clickWhenEnabled(confirmButton);
      expect(sessionStorage.getItem("shop:resume_after_signin")).toContain(hat!.id);
      out.unmount();
      cart.scopeTo(BOOK.buyer);
      render(
        <ShopManaHeldContext.Provider value={!!savedMethod}>
          <DemoShell demo={demo} path={FROM_SIGN_IN} routes={{ "/shop/success": <p>SUCCESS PAGE</p> }}>
            <CartPage />
          </DemoShell>
        </ShopManaHeldContext.Provider>,
      );
      return demo;
    };

    it("after a top-up's way back, which leaves nothing in the history entry for a reload to start again", async () => {
      const demo = createDemo({ session: "web2", lines: HAT, balanceCents: 1 });
      const state = () => JSON.parse(screen.getByTestId("entry-state").textContent!) as unknown;
      const Entry = () => <output data-testid="entry-state">{JSON.stringify(useLocation().state)}</output>;
      render(
        <DemoShell demo={demo} state={{ resumeCheckout: true, creditsAdded: 50 }}>
          <CartPage />
          <Entry />
        </DemoShell>,
      );
      await waitFor(() => expect(state()).toEqual({ creditsAdded: 50 }));
    });

    it.each<[string, (demo: ReturnType<typeof createDemo>) => unknown, DemoScenario["lines"]?]>([
      ["on a cart that another tab added to", (demo) => {
        const boots = demo.lines[1]!;
        demo.cart.remove(boots.id);
        const state = backFromTopUp(demo);
        demo.cart.add(boots);
        return state;
      }, [...HAT!, { offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Boots" }]],
      ["on a cart where another tab raised the quantity", (demo) => {
        const state = backFromTopUp(demo);
        demo.cart.setQuantity(demo.lines[0]!.id, 2);
        return state;
      }],
      ["on a cart another account pressed Checkout on", (demo) => {
        stashCartTopUp({ cart: termsOf(demo)!, account: BOOK.reseller });
        return { resumeCheckout: true };
      }],
      ["that says nothing of the cart", () => ({ resumeCheckout: true })],
      ["the buyer walked away from, on a later visit", (demo) => void backFromTopUp(demo)],
    ])("but not after a top-up %s", async (_what, leave, lines = HAT) => {
      const demo = createDemo({ session: "web2", lines });
      render(
        <DemoShell demo={demo} state={leave(demo)} routes={{ "/shop/success": <p>SUCCESS PAGE</p> }}>
          <CartPage />
        </DemoShell>,
      );
      await waitFor(() => expect(confirmButton()).toBeEnabled());
      await act(() => new Promise((r) => setTimeout(r, 300)));
      expect(demo.relay.posts).toHaveLength(0);
      expect(confirmButton()).toBeEnabled();
      expect(takePressedCart(BOOK.buyer)).toBeNull();
    });

    it("pressed signed out, with nothing saved in the account's cart", async () => {
      const demo = await signInWith([]);
      await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
      expect(demo.relay.posts).toHaveLength(1);
    });

    // Added from a list that gave no offer, the line's price is first shown in the cart.
    it.each([false, true])("but not at a price that moved during the sign-in, nor once it is accepted (unseen until the cart: %s)", async (unseen) => {
      const demo = await signInWith([], 0, { offers: "repriced", unseen });
      const accept = await screen.findByRole("button", { name: "Accept the changes" });
      expect(screen.getByText(/Price changed from 12 Credits to 14 Credits/)).toBeTruthy();
      fireEvent.click(accept);
      await waitFor(() => expect(confirmButton()).toBeEnabled());
      await act(() => new Promise((r) => setTimeout(r, 300)));
      expect(demo.relay.posts).toHaveLength(0);
      expect(screen.queryByText("SUCCESS PAGE")).toBeNull();
      fireEvent.click(confirmButton());
      await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
      expect(demo.relay.posts).toHaveLength(1);
    });

    it("but not at a changed price the buyer was shown and didn't accept before signing in", async () => {
      const demo = await signInWith([], 0, { offers: "repriced", visitorOffers: "repriced" });
      expect(await screen.findByRole("button", { name: "Accept the changes" })).toBeTruthy();
      await act(() => new Promise((r) => setTimeout(r, 300)));
      expect(demo.relay.posts).toHaveLength(0);
      expect(screen.queryByText("SUCCESS PAGE")).toBeNull();
    });

    it.each([
      ["with a price checked", false],
      ["before the price is checked", true],
    ])("left for a top-up %s: it comes back to finish only with a price to compare", async (_when, checking) => {
      const demo = createDemo({ session: "web2", lines: HAT!.map((l) => ({ ...l, unseen: true })) });
      if (checking) demo.services.fetchOffers = () => new Promise(() => {});
      const { result } = renderHook(() => useCheckout(), { wrapper: ({ children }) => <DemoShell demo={demo}>{children}</DemoShell> });
      await waitFor(() => expect(result.current.review.kind).toBe(checking ? "checking" : "current"));
      act(() => result.current.stashForTopUp());
      expect(!!demo.cart.getSnapshot().lines[0]!.seen).toBe(!checking);
      expect(takePressedCart(BOOK.buyer)).toBe(checking ? null : termsOf(demo));
      expect(!!takeTopUpReturn()?.confirmAgain).toBe(checking);
    });

    it.each([
      [true, "leaves nothing to resume"],
      [false, "resumes, with the price it was added at to compare"],
    ])("pressed signed out while the prices are being checked (no price shown yet: %s), %s", async (unseen) => {
      const { demo } = renderCart({ session: "signedOut", lines: HAT!.map((l) => ({ ...l, unseen })) }, (d) => {
        d.services.fetchOffers = () => new Promise(() => {});
      });
      const onSignIn = vi.spyOn(demo.host, "onSignIn");
      // An earlier press on the same cart, whose sign-in the buyer backed out of.
      stashResumeIntent({ type: "cart-checkout", cart: "an earlier press" });
      await clickWhenEnabled(confirmButton);
      expect(onSignIn).toHaveBeenCalledTimes(1);
      expect(sessionStorage.getItem("shop:resume_after_signin") === null).toBe(unseen);
    });

    it("on terms that tell one MANA price from another", () => {
      const { lines, session } = createDemo({ session: "web2", lines: [{ ...HAT![0]!, method: "mana" }] });
      const line = lines[0]!;
      const seen = line.seen!;
      const dearer = { ...seen, quotes: seen.quotes.map((q) => (q.method === "mana" ? { ...q, amount: (q.amount + 1n) as typeof q.amount } : q)) };
      const terms = (offer: typeof seen) => checkoutTerms([{ ...line, method: "mana" }], { [line.id]: offer }, session);
      expect(terms(seen)).toContain("|mana|");
      expect(terms(dearer)).not.toBe(terms(seen));
    });

    it("but not when pressed on an offer with no Credits price, though it was seen", async () => {
      const { demo } = renderCart({ session: "signedOut", lines: [{ offer: (s) => ({ ...storeMint(s), quotes: storeMint(s).quotes.filter((q) => q.method === "mana") }), name: "Rainbow Hat", method: "credits" }] }, (d) => {
        d.services.fetchOffers = () => new Promise(() => {});
      });
      expect(demo.cart.getSnapshot().lines[0]!.seen).toBeTruthy();
      await clickWhenEnabled(confirmButton);
      expect(sessionStorage.getItem("shop:resume_after_signin")).toBeNull();
    });

    it("but not after a top-up, at a price another tab accepted meanwhile", async () => {
      const demo = createDemo({ session: "web2", lines: HAT, offers: "repriced" });
      const state = backFromTopUp(demo);
      const { lines } = demo.cart.getSnapshot();
      demo.cart.markSeen(lines[0]!.id, (await demo.services.fetchOffers!(lines, new AbortController().signal))[lines[0]!.id]!);
      render(
        <DemoShell demo={demo} state={state}>
          <CartPage />
        </DemoShell>,
      );
      await waitFor(() => expect(confirmButton()).toBeEnabled());
      await act(() => new Promise((r) => setTimeout(r, 300)));
      expect(screen.queryByRole("button", { name: "Accept the changes" })).toBeNull();
      expect(demo.relay.posts).toHaveLength(0);
    });

    it("but not once another tab changed the quantity while this one waited: the cart it left is shown", async () => {
      const data = new Map<string, string>();
      const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) };
      const demo = createDemo({ session: "web2", lines: [{ ...HAT![0]!, quantity: 2 }], storage });
      const answer = demo.services.fetchOffers!;
      let priced: () => void = () => {};
      const waiting = new Promise<void>((resolve) => (priced = resolve));
      demo.services.fetchOffers = async (...args) => (await waiting, answer(...args));
      render(
        <DemoShell demo={demo} state={backFromTopUp(demo)} routes={{ "/shop/success": <p>SUCCESS PAGE</p> }}>
          <CartPage />
        </DemoShell>,
      );
      await walletSettled();
      const other = createCartStore({ storage: () => storage });
      other.scopeTo(BOOK.buyer);
      other.setQuantity(demo.lines[0]!.id, 1);
      await act(async () => priced());
      await waitFor(() => expect(demo.cart.getSnapshot().lines).toMatchObject([{ quantity: 1 }]));
      await act(() => new Promise((r) => setTimeout(r, 300)));
      expect(demo.relay.posts).toHaveLength(0);
      expect(other.getSnapshot().checkout).toBeNull();
      expect(confirmButton()).toBeEnabled();
    });

    it("but not after a top-up, when accepting a price that moved meanwhile", async () => {
      const { demo } = renderCart({ session: "web2", lines: HAT, offers: "repriced" }, undefined, true);
      fireEvent.click(await screen.findByRole("button", { name: "Accept the changes" }));
      await waitFor(() => expect(confirmButton()).toBeEnabled());
      await act(() => new Promise((r) => setTimeout(r, 300)));
      expect(demo.relay.posts).toHaveLength(0);
    });

    it("but not with a line the account had saved: both wait for the buyer's own press", async () => {
      const demo = await signInWith([{ offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Saved Boots" }]);
      await waitFor(() => expect(confirmButton()).toBeEnabled());
      await act(() => new Promise((r) => setTimeout(r, 300)));
      expect(screen.getByRole("article", { name: "Saved Boots" })).toBeTruthy();
      expect(screen.queryByText("SUCCESS PAGE")).toBeNull();
      expect(demo.relay.posts).toHaveLength(0);
      expect(confirmButton()).toBeEnabled();
    });

    it("but not with another quantity of the same line saved in the account's cart", async () => {
      const demo = await signInWith([], 3);
      await waitFor(() => expect(confirmButton()).toBeEnabled());
      await act(() => new Promise((r) => setTimeout(r, 300)));
      expect(demo.cart.getSnapshot().lines.map((l) => l.quantity)).toEqual([3]);
      expect(screen.queryByText("SUCCESS PAGE")).toBeNull();
      expect(demo.relay.posts).toHaveLength(0);
    });

    it("but not with the same line saved in the account's cart to pay in MANA", async () => {
      const demo = await signInWith([], 1, { savedMethod: "mana" });
      await waitFor(() => expect(screen.getByTestId("pay-with-mana")).toBeEnabled());
      await act(() => new Promise((r) => setTimeout(r, 300)));
      expect(screen.queryByTestId("authorize-step-action")).toBeNull();
      expect(demo.relay.posts).toHaveLength(0);
    });

    it("but not at the old price when Checkout was pressed on a new one, which went back during the sign-in", async () => {
      const demo = await signInWith([], 0, { visitorOffers: "repriced" });
      await waitFor(() => expect(confirmButton()).toBeEnabled());
      await act(() => new Promise((r) => setTimeout(r, 300)));
      expect(screen.queryByText("SUCCESS PAGE")).toBeNull();
      expect(demo.relay.posts).toHaveLength(0);
    });

    it("but not after another sign-in, made from any page once that one was left", async () => {
      const { demo } = renderCart({ session: "web2", lines: HAT }, (d) => stashResumeIntent({ type: "cart-checkout", cart: termsOf(d)! }));
      await waitFor(() => expect(confirmButton()).toBeEnabled());
      await act(() => new Promise((r) => setTimeout(r, 300)));
      expect(screen.queryByText("SUCCESS PAGE")).toBeNull();
      expect(demo.relay.posts).toHaveLength(0);
      expect(sessionStorage.getItem("shop:resume_after_signin")).toBeNull();
    });

    it("which asks to come back marked as its own, and leaves no mark for a reload", async () => {
      const visitor = createDemo({ session: "signedOut", lines: HAT });
      const onSignIn = vi.spyOn(visitor.host, "onSignIn");
      const Entry = () => <output data-testid="entry">{`${useLocation().pathname}${useLocation().hash}`}</output>;
      render(
        <DemoShell demo={visitor} path={FROM_SIGN_IN}>
          <CartPage />
          <Entry />
        </DemoShell>,
      );
      await waitFor(() => expect(screen.getByTestId("entry")).toHaveTextContent(/^\/shop\/cart$/));
      await clickWhenEnabled(confirmButton);
      expect(onSignIn).toHaveBeenCalledWith({ returnTo: expect.stringMatching(/#checkout$/) });
    });

    // The desktop app's Shop signs in without leaving the page.
    it("when the account arrives on the page Checkout was pressed on", async () => {
      const demo = createDemo({ session: "web2", lines: HAT });
      const visitor = createDemo({ session: "signedOut", lines: HAT });
      const [hat] = demo.cart.getSnapshot().lines;
      demo.cart.clear();
      demo.cart.scopeTo(null);
      demo.cart.add(hat!);
      const cart = (from: typeof demo) => (
        <DemoShell demo={{ ...demo, host: from.host, services: { ...demo.services, fetchOffers: from.services.fetchOffers } }} routes={{ "/shop/success": <p>SUCCESS PAGE</p> }}>
          <CartPage />
        </DemoShell>
      );
      const { rerender } = render(cart(visitor));
      await clickWhenEnabled(confirmButton);
      demo.cart.scopeTo(BOOK.buyer);
      rerender(cart(demo));
      await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
      expect(demo.relay.posts).toHaveLength(1);
    });

    it.each([
      ["opened again signed out", false],
      ["brought back by the browser", true],
    ])("but not from a sign-in given up, with the cart %s", async (_how, restored) => {
      const demo = createDemo({ session: "web2", lines: HAT });
      const visitor = createDemo({ session: "signedOut", lines: HAT });
      const cart = (host: typeof demo.host) => (
        <DemoShell demo={{ ...demo, host }} path={host === demo.host ? FROM_SIGN_IN : undefined} routes={{ "/shop/success": <p>SUCCESS PAGE</p> }}>
          <CartPage />
        </DemoShell>
      );
      const pressed = () => sessionStorage.getItem("shop:resume_after_signin");
      stashResumeIntent({ type: "cart-checkout", cart: termsOf(demo)! });
      const reading = render(cart({ ...visitor.host, resolving: true }));
      expect(pressed()).not.toBeNull();
      reading.unmount();
      const out = render(cart(visitor.host));
      expect(pressed()).toBeNull();
      if (restored) {
        stashResumeIntent({ type: "cart-checkout", cart: termsOf(demo)! });
        window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
        expect(pressed()).not.toBeNull();
        window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
        expect(pressed()).toBeNull();
      }
      out.unmount();
      render(cart(demo.host));
      await waitFor(() => expect(confirmButton()).toBeEnabled());
      await act(() => new Promise((r) => setTimeout(r, 300)));
      expect(screen.queryByText("SUCCESS PAGE")).toBeNull();
      expect(demo.relay.posts).toHaveLength(0);
    });

    it("but not at a price that moved during the sign-in on a line the account had saved with none", async () => {
      const demo = await signInWith([], 1, { offers: "repriced", unseen: true });
      await screen.findByRole("button", { name: "Accept the changes" });
      await act(() => new Promise((r) => setTimeout(r, 300)));
      expect(demo.relay.posts).toHaveLength(0);
    });

    it("armed from the first render, before the account's cart takes in the lines added signed out", async () => {
      const demo = createDemo({ session: "web2", lines: HAT });
      const { cart } = demo;
      const line = cart.getSnapshot().lines[0]!;
      cart.clear();
      cart.scopeTo(null);
      cart.add(line);
      // Adopting a line clears its way to pay, so the two carts are not the same to the resume.
      cart.setMethod(line.id, "credits");
      backFromTopUp(demo);
      renderHook(() => useCheckout({ autoConfirm: true }), { wrapper: ({ children }) => <DemoShell demo={demo}>{children}</DemoShell> });
      await act(async () => cart.scopeTo(BOOK.buyer));
      await waitFor(() => expect(demo.relay.posts).toHaveLength(1), { timeout: 5000 });
    });
  });

  it("signed out, a cart with a bundle asks to sign in at checkout", async () => {
    onTestFinished(marketplaceOn());
    onTestFinished(() => sessionStorage.clear());
    const { demo } = renderCart({ session: "signedOut", lines: MIXED });
    const onSignIn = vi.spyOn(demo.host, "onSignIn");
    const startCheckout = vi.spyOn(demo.services.cart!, "startCheckout");
    expect(await screen.findByText("You'll be asked to sign in first.")).toBeTruthy();
    await clickWhenEnabled(confirmButton);
    expect(onSignIn).toHaveBeenCalledTimes(1);
    expect(startCheckout).not.toHaveBeenCalled();
    await walletSettled();
  });

  it("web3 without the rollout: a resale saved earlier is not priced or bought, and blocks the checkout until removed", async () => {
    renderCart({ session: "web3", lines: [HAT_LINE, RESALE_LINE] });
    const resale = screen.getByRole("article", { name: "Vintage Jacket" });
    expect(within(resale).getByText("Resales can't be bought in the Shop right now. Remove it to continue.")).toBeTruthy();
    const blockers = await screen.findByRole("list", { name: "Why you can't confirm yet" });
    expect(blockers.textContent).toContain("Remove them to continue.");
    expect(confirmButton()).toBeDisabled();
    // Only the hat is priced: the resale counts in neither the units nor the total.
    expect(screen.getByText(/^Total: 1 item$/)).toBeTruthy();
    fireEvent.click(within(resale).getByRole("button", { name: "Remove Vintage Jacket" }));
    await waitFor(() => expect(confirmButton()).toBeEnabled());
  });

  it("the MANA rail moves the cart to MANA and checks out only once the cart has re-priced on it", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const { demo } = renderCart({ session: "web3", lines: [{ offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Order" }] }, (d) => {
      d.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 21n);
      const fetchOffers = d.services.fetchOffers!;
      // The MANA re-price waits on the test, so a checkout that does not wait for it would start first.
      d.services.fetchOffers = async (lines, signal) => {
        if (lines.some((l) => l.method === "mana")) await gate;
        return fetchOffers(lines, signal);
      };
    });
    await waitFor(() => expect(screen.getByTestId("pay-with-mana")).toBeEnabled());
    expect(screen.getByTestId("pay-with-credits")).toHaveAccessibleName("Buy with Credits 10 Credits");
    await clickWhenEnabled(() => screen.getByTestId("pay-with-mana"));
    expect(demo.cart.getSnapshot().lines[0]!.method).toBe("mana");
    expect(screen.queryByTestId("authorize-step-action")).toBeNull();
    expect(screen.getByTestId("pay-with-mana")).toBeDisabled();
    await act(async () => release());
    expect(await screen.findByTestId("authorize-step-action")).toBeTruthy();
    expect(demo.shop.log.some((r) => r.name === "authorizeCreditBatch")).toBe(false);
  });

  it("short on Credits with MANA that can pay: packs that can't be read leave the cart's MANA button to pay with", async () => {
    const { demo } = renderCart(
      {
        session: "web3",
        balanceCents: 0,
        lines: [{ offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Order" }],
        handlers: { packs: () => ({ status: 503, body: {} }) },
      },
      (d) => d.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 21n),
    );
    await clickWhenEnabled(() => screen.getByTestId("pay-with-credits-topup"));
    const dialog = await screen.findByTestId("cart-checkout");
    await within(dialog).findByTestId("packs-failed");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("cart-checkout")).toBeNull();
    await clickWhenEnabled(() => screen.getByTestId("pay-with-mana"));
    expect(await screen.findByTestId("authorize-step-action")).toBeTruthy();
    expect(demo.cart.getSnapshot().lines[0]!.method).toBe("mana");
    expect(demo.shop.log.some((r) => r.name === "createPackOrder" || r.name === "authorizeCreditBatch")).toBe(false);
  });

  it("the Credits rail on lines left on MANA re-prices them and stops: the buyer sees the Credits total before paying", async () => {
    const order = { offer: (s: Parameters<typeof creatorOrder>[0]) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Order", method: "mana" as const };
    const { demo } = renderCart({ session: "web3", lines: [order] }, (d) => d.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 21n));
    await waitFor(() => expect(screen.getByTestId("pay-with-credits")).toBeEnabled());
    await clickWhenEnabled(() => screen.getByTestId("pay-with-credits"));
    expect(demo.cart.getSnapshot().lines[0]!.method).toBe("credits");
    expect((await screen.findByTestId("cart-repriced")).closest("[data-tone]")).toHaveAttribute("data-tone", "warning");
    expect(demo.shop.log.some((r) => r.name === "authorizeCreditBatch")).toBe(false);
    // The second press pays what is now on screen.
    await clickWhenEnabled(() => screen.getByTestId("pay-with-credits"));
    await waitFor(() => expect(demo.shop.log.some((r) => r.name === "authorizeCreditBatch")).toBe(true));
  });

  it("a MANA price that moved during the rail's re-price stops the checkout on the change, with nothing authorized", async () => {
    const { demo } = renderCart({ session: "web3", lines: [{ offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Order" }] }, (d) => {
      d.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 21n);
      const fetchOffers = d.services.fetchOffers!;
      d.services.fetchOffers = async (lines, signal) => {
        const out = await fetchOffers(lines, signal);
        if (!lines.some((l) => l.method === "mana")) return out;
        return Object.fromEntries(
          Object.entries(out).map(([id, o]) => [id, o && { ...o, quotes: o.quotes.map((q) => (q.method === "mana" ? { ...q, amount: (q.amount + 10n ** 17n) as typeof q.amount } : q)) }]),
        );
      };
    });
    await clickWhenEnabled(() => screen.getByTestId("pay-with-mana"));
    expect(await screen.findByRole("button", { name: "Accept the changes" })).toBeTruthy();
    expect(screen.queryByTestId("authorize-step-action")).toBeNull();
    expect(demo.wallet.requests.some((r) => r.method === "eth_sendTransaction")).toBe(false);
  });

  it("an outage during the rail's re-price ends the wait: the outage is said and nothing is bought", async () => {
    const { demo } = renderCart({ session: "web3", lines: [{ offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Order" }] }, (d) => {
      d.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 21n);
      const fetchOffers = d.services.fetchOffers!;
      d.services.fetchOffers = async (lines, signal) => {
        if (lines.some((l) => l.method === "mana")) throw new Error("quote route unavailable");
        return fetchOffers(lines, signal);
      };
    });
    await clickWhenEnabled(() => screen.getByTestId("pay-with-mana"));
    await screen.findByRole("button", { name: "Try again" });
    // The wait is over: no button still says it is working.
    await waitFor(() => expect(screen.queryByText("Working…")).toBeNull());
    expect(screen.queryByTestId("authorize-step-action")).toBeNull();
    expect(demo.shop.log.some((r) => r.name === "authorizeCreditBatch")).toBe(false);
  });

  it("goes from its purchase sent to the success page, and never back to preparing it", async () => {
    onTestFinished(marketplaceOn());
    renderCart({ session: "web3", lines: [BUNDLE_LINE] });
    await clickWhenEnabled(confirmButton);
    const approve = await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 });
    const said: string[] = [];
    const read = () => said.push(document.body.textContent ?? "");
    const seen = new MutationObserver(read);
    seen.observe(document.body, { childList: true, subtree: true, characterData: true });
    onTestFinished(() => seen.disconnect());
    await act(async () => fireEvent.click(approve));
    await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
    const sent = said.findIndex((text) => text.includes("Your purchase was sent"));
    expect(sent).toBeGreaterThanOrEqual(0);
    expect(said.slice(sent).filter((text) => text.includes("Preparing your purchase"))).toEqual([]);
  });

  it("can be paid in MANA again after its page was left on Authorize", async () => {
    onTestFinished(marketplaceOn());
    const { demo, unmount } = renderCart({ session: "web3", lines: [BUNDLE_LINE] });
    await clickWhenEnabled(confirmButton);
    await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 });
    unmount();
    render(<DemoShell demo={demo}><CartPage /></DemoShell>);
    await clickWhenEnabled(confirmButton);
    expect(await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.queryByText(/Another tab is paying/)).toBeNull();
    expect(demo.relay.posts).toHaveLength(0);
  });

  it("MANA the wallet holds but too little of: a disabled MANA button with its reason attached", async () => {
    renderCart({ session: "web3", lines: [{ offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Order" }] }, (d) => d.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 1n));
    const disabled = await screen.findByTestId("pay-with-mana-disabled");
    // The reason is with whatever else holds the purchase, and holds only that button: Credits can still pay, once their
    // balance is read.
    await waitFor(() => expect(screen.getByTestId("pay-with-credits")).toBeEnabled());
    expect(disabled).toBeDisabled();
    expect(disabled).toHaveAccessibleDescription("Your MANA balance doesn't cover this cart.");
    expect(drawn("Your MANA balance doesn't cover this cart.")).toEqual(["info", "status"]);
    expect(screen.getByRole("list", { name: "Why you can't pay with MANA" })).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Why you can't confirm yet" })).toBeNull();
  });

  it("lists a short MANA balance with what else holds the purchase, as reasons it can't be confirmed", async () => {
    renderCart({ session: "web3", lines: [HAT_LINE, { offer: (s) => storeMint(s, "wearable", 9n), name: "Other Hat", quantity: 3 }] }, (d) => {
      d.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 1n);
      const read = d.services.fetchOffers!;
      const few = d.cart.getSnapshot().lines[1]!.id;
      d.services.fetchOffers = async (lines, signal) => Object.fromEntries(Object.entries(await read(lines, signal)).map(([id, o]) => [id, o && id === few ? { ...o, available: 2 } : o]));
    });
    const mana = "Your MANA balance doesn't cover this cart.";
    const few = "Some items can't be bought as they are. See the note on each item.";
    const reasons = await screen.findByRole("list", { name: "Why you can't confirm yet" });
    await waitFor(() => expect(within(reasons).getAllByRole("listitem").map((r) => r.textContent)).toEqual([few, mana]));
    expect(drawn(mana)).toEqual(["warning", "status"]);
    expect(screen.queryByRole("list", { name: "Why you can't pay with MANA" })).toBeNull();
    expect(screen.getByTestId("pay-with-credits")).toBeDisabled();
    expect(screen.getByTestId("pay-with-mana-disabled")).toBeDisabled();
  });

  it("gives one reason when the MANA the wallet holds covers neither the cart nor its items paid in MANA", async () => {
    renderCart({ session: "web2", lines: [HAT_LINE, BUNDLE_LINE] }, (d) => d.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 18n));
    const reason = "Your MANA balance doesn't cover the items paid in MANA.";
    await waitFor(() => expect(screen.getByTestId("pay-with-mana-disabled")).toHaveAccessibleDescription(reason));
    expect(within(screen.getByRole("list", { name: "Why you can't confirm yet" })).getAllByRole("listitem").map((r) => r.textContent)).toEqual([reason]);
  });

  it("a balance that cannot be read says so and offers no credits fallback to guess with", async () => {
    renderCart({ session: "web3", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }], handlers: { userCredits: () => ({ status: 500, body: { error: "down" } }) } });
    const reason = "Your Credits balance can't be loaded right now. Try again in a moment.";
    await screen.findByText(reason);
    expect(drawn(reason)).toEqual(["warning", "status"]);
    expect(screen.queryByTestId("pay-with-credits")).toBeNull();
    expect(screen.queryByTestId("pay-with-credits-topup")).toBeNull();
  });

  it("a cart that changes under the rail's wait ends the wait: the lines are locked while it runs, and nothing is bought", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const { demo } = renderCart({ session: "web3", lines: [{ offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Order" }] }, (d) => {
      d.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 21n);
      const fetchOffers = d.services.fetchOffers!;
      d.services.fetchOffers = async (lines, signal) => {
        if (lines.some((l) => l.method === "mana")) await gate;
        return fetchOffers(lines, signal);
      };
    });
    await clickWhenEnabled(() => screen.getByTestId("pay-with-mana"));
    expect(within(screen.getByRole("article", { name: "Order" })).getByRole("button", { name: /Remove/ })).toBeDisabled();
    // Another tab (or an account switch) changes the cart while the re-price is out.
    const id = demo.cart.getSnapshot().lines[0]!.id;
    await act(async () => demo.cart.setQuantity(id, 2));
    await waitFor(() => expect(screen.queryByText("Working…")).toBeNull());
    await act(async () => release());
    await walletSettled();
    expect(screen.queryByTestId("authorize-step-action")).toBeNull();
  });

  it("a rail pressed while a resume is armed starts one checkout, not two", async () => {
    let settled = 0;
    renderCart({
      session: "web3",
      lines: [{ offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Order" }],
      balanceCents: 30,
      resolvers: {
        trade: async () => {
          settled++;
          return creatorTrade();
        },
      },
    }, (d) => d.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 21n), true);
    await clickWhenEnabled(() => screen.getByTestId("pay-with-mana"));
    expect(await screen.findByTestId("authorize-step-action")).toBeTruthy();
    await walletSettled();
    expect(settled).toBe(1);
  });

  it("the MANA rail on lines already on MANA pays at once: the MANA total is the one on screen", async () => {
    renderCart({ session: "web3", lines: [{ offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Order", method: "mana" }] }, (d) =>
      d.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 21n),
    );
    await clickWhenEnabled(() => screen.getByTestId("pay-with-mana"));
    expect(await screen.findByTestId("authorize-step-action")).toBeTruthy();
    expect(screen.queryByTestId("cart-repriced")).toBeNull();
  });

  it("lines left on MANA with too few credits: Checkout puts them back on credits and offers the top-up, never a silent no-op", async () => {
    const { demo } = renderCart({ session: "web3", lines: [{ offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Order", method: "mana" }], balanceCents: 30 });
    // Neither balance pays: no credits rail (whatever the line is set to), no MANA held, so the fallback stays.
    await waitFor(() => expect(screen.getByTestId("pay-with-credits-topup")).toBeEnabled());
    expect(screen.queryByTestId("pay-with-credits")).toBeNull();
    expect(screen.queryByTestId("pay-with-mana")).toBeNull();
    await clickWhenEnabled(() => screen.getByTestId("pay-with-credits-topup"));
    expect(within(await screen.findByTestId("cart-checkout")).getByRole("heading", { name: "Buy Items" })).toBeTruthy();
    expect(demo.cart.getSnapshot().lines[0]!.method).toBeNull();
  });

  // A web2 (managed) account holding MANA pays it on a credits-eligible Polygon line, relayed (its in-app signer signs
  // EIP-712 data and holds no gas). A MANA-only line still asks for a web3 wallet whatever it holds.
  const HELD = (d: ReturnType<typeof createDemo>) => d.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 21n);
  const METHOD_NOT_ALLOWED = "Some items can't be paid the way they're set. See the note on each item.";
  const relayedTo = (d: ReturnType<typeof createDemo>) => d.relay.posts.map((b) => (b as { transactionData?: { params?: [string, string] } }).transactionData?.params?.[0]?.toLowerCase());
  const signedOrSent = (d: ReturnType<typeof createDemo>) =>
    d.wallet.requests.filter((r) => r.method === "eth_signTypedData_v4" || r.method === "eth_sendTransaction").length;

  const ORDER_LINE: DemoLine = { offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Order" };
  it.each([
    ["creator order", ORDER_LINE, BOOK.marketplace.contract],
    ["store mint", HAT_LINE, BOOK.store.contract],
  ])("web2 holding MANA: the MANA rail buys a Polygon %s through the relay, the allowance asked first, never from the wallet", async (_sale, line, seller) => {
    const { demo } = renderCart({ session: "web2", lines: [line] }, HELD);
    await clickWhenEnabled(() => screen.getByTestId("pay-with-mana"));
    // The in-app signer signs nothing unasked: the allowance waits on the Authorize step, as a wallet's does.
    const approve = await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 });
    expect(demo.relay.posts).toHaveLength(0);
    await act(async () => fireEvent.click(approve));
    // The purchase completes: the allowance in full to the contract that sells it, then the sale relayed to that contract.
    await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
    expect(relayedTo(demo)).toEqual([BOOK.mana.toLowerCase(), seller.toLowerCase()]);
    expect(relayedApproval(demo.relay.posts[0])).toEqual({ owner: BOOK.buyer.toLowerCase(), spender: seller.toLowerCase(), amount: maxUint256 });
    expect(demo.wallet.requests.some((r) => r.method === "eth_sendTransaction")).toBe(false);
  });

  // Each way out of the page, at each wait that comes before the sale. The account's payment lock is held through all of them.
  const WAYS_OUT: [string, (go: NavigateFunction) => void][] = [
    ["Back", (go) => go(-1)],
    ["another page of the site", (go) => go("/shop/credits")],
  ];
  const WAITS = ["while its allowance is read", "on Authorize", "while its approval confirms"] as const;
  it.each(WAYS_OUT.flatMap(([way, leave]) => WAITS.map((wait) => [wait, way, leave] as const)))("web2: a purchase in MANA left %s, by %s, lets the next one start", async (wait, _way, leave) => {
    let go!: NavigateFunction;
    const Page = ({ children }: { children: ReactNode }) => {
      go = useNavigate();
      return children;
    };
    const demo = createDemo({ session: "web2", lines: [ORDER_LINE] });
    HELD(demo);
    let held = wait === "while its allowance is read";
    let next: (() => void) | null = null;
    const call = demo.chain.call.bind(demo.chain);
    demo.chain.call = async (chainId, to, data, signal) => {
      if (!held || !data.startsWith("0xdd62ed3e")) return call(chainId, to, data, signal);
      if (wait === "while its allowance is read") throw new Error("the RPC is down");
      return `0x${"0".repeat(64)}`;
    };
    const sleep = demo.services.wait!.sleep!;
    demo.services.wait = { ...demo.services.wait, sleep: (ms) => (held ? new Promise<void>((resolve) => (next = resolve)) : sleep(ms)) };
    render(
      <DemoShell demo={demo} path="/shop" routes={{ "/shop/cart": <Page><CartPage /></Page>, "/shop/credits": <Page>CREDITS PAGE</Page>, "/shop/success": <p>SUCCESS PAGE</p> }}>
        <Page>SHOP PAGE</Page>
      </DemoShell>,
    );
    act(() => go("/shop/cart"));
    await clickWhenEnabled(() => screen.getByTestId("pay-with-mana"));
    if (wait === "while its allowance is read") await waitFor(() => expect(next).not.toBeNull());
    else {
      const authorize = await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 });
      if (wait === "while its approval confirms") {
        held = true;
        await act(async () => fireEvent.click(authorize));
        await waitFor(() => expect(relayedTo(demo)).toEqual([BOOK.mana.toLowerCase()]));
      }
    }
    act(() => leave(go));
    expect(screen.queryByTestId("pay-with-mana")).toBeNull();
    held = false;
    if (wait === "while its allowance is read") await act(async () => next!());

    act(() => go("/shop/cart"));
    // What was left says so: an approval may have been given.
    expect(await screen.findByTestId("cart-unfinished")).toHaveTextContent("The purchase was closed before it was sent, so nothing was bought.");
    await clickWhenEnabled(() => screen.getByTestId("pay-with-mana"));
    // An approval already given is on the chain by now, so nothing asks for it again.
    if (wait !== "while its approval confirms") await act(async () => fireEvent.click(await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 })));
    await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
    expect(relayedTo(demo)).toEqual([BOOK.mana.toLowerCase(), BOOK.marketplace.contract.toLowerCase()]);
  });

  it("web2: MANA whose allowance couldn't be read at first is asked for in the Authorize step, never without it", async () => {
    const { demo } = renderCart({ session: "web2", lines: [ORDER_LINE] }, (d) => {
      HELD(d);
      const call = d.chain.call.bind(d.chain);
      let down = true;
      d.chain.call = async (chainId, to, data, signal) => {
        if (down && data.startsWith("0xdd62ed3e")) {
          down = false;
          throw new Error("the RPC is down");
        }
        return call(chainId, to, data, signal);
      };
    });
    await clickWhenEnabled(() => screen.getByTestId("pay-with-mana"));
    const authorize = await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 });
    expect(signedOrSent(demo)).toBe(0);
    expect(demo.relay.posts).toHaveLength(0);
    await act(async () => fireEvent.click(authorize));
    await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
    expect(relayedTo(demo)).toEqual([BOOK.mana.toLowerCase(), BOOK.marketplace.contract.toLowerCase()]);
  });

  it.each(["web2", "web3"] as const)("%s: the Authorize step stays busy until the approval shows on the chain, and asks for one", async (session) => {
    let next = () => {};
    let behind = false;
    const { demo } = renderCart({ session, lines: [ORDER_LINE] }, (d) => {
      HELD(d);
      const call = d.chain.call.bind(d.chain);
      // A node behind the approval, once it was relayed.
      d.chain.call = async (chainId, to, data, signal) => (data.startsWith("0xdd62ed3e") && behind ? `0x${"0".repeat(64)}` : call(chainId, to, data, signal));
      const sleep = d.services.wait!.sleep!;
      d.services.wait = { ...d.services.wait, sleep: (ms) => (behind ? new Promise<void>((resolve) => (next = resolve)) : sleep(ms)) };
    });
    await clickWhenEnabled(() => screen.getByTestId("pay-with-mana"));
    const authorize = await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 });
    behind = true;
    await act(async () => fireEvent.click(authorize));
    await waitFor(() => expect(relayedTo(demo)).toEqual([BOOK.mana.toLowerCase()]));
    await act(async () => next());
    // Still there, and a second press asks for nothing more.
    await act(async () => fireEvent.click(screen.getByTestId("authorize-step-action")));
    expect(relayedTo(demo)).toEqual([BOOK.mana.toLowerCase()]);
    behind = false;
    await act(async () => next());
    await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
    expect(relayedTo(demo)).toEqual([BOOK.mana.toLowerCase(), BOOK.marketplace.contract.toLowerCase()]);
  });

  it("web2: a MANA group waits, with its reason, while the relay is off or the balance doesn't cover it or can't be read", async () => {
    const own = creatorTrade().sent[0]!;
    const whole = creatorTrade({ id: "trade-bundle-1", sent: [own, { ...own, itemId: "8" }] });
    const bundle: DemoLine = { offer: (s) => bundleOrder(s), listing: { tradeId: "trade-bundle-1" }, name: "Bundle", method: "mana" };
    const held = async (setup: (demo: ReturnType<typeof createDemo>) => void, reason: RegExp) => {
      const demo = createDemo({ session: "web2", lines: [bundle], resolvers: { trade: async () => whole } });
      setup(demo);
      backFromTopUp(demo);
      const { result } = renderHook(() => useCheckout({ autoConfirm: true }), { wrapper: ({ children }) => <DemoShell demo={demo}>{children}</DemoShell> });
      await waitFor(() => expect(result.current.blockers.some((b) => reason.test(b))).toBe(true));
      expect(result.current.canConfirm).toBe(false);
      expect(result.current.canResume).toBe(false);
      await new Promise((r) => setTimeout(r, 300));
      // nothing approved, relayed or sent
      expect(screen.queryByTestId("authorize-step-action")).toBeNull();
      expect(demo.relay.posts).toHaveLength(0);
      expect(signedOrSent(demo)).toBe(0);
    };
    // the relay off: a web2 account's signer can't pay MANA at all
    await held((d) => {
      HELD(d);
      d.services.gasless = false;
    }, /Paying in MANA isn't available/);
    // a settled zero balance
    await held(() => {}, /doesn't cover the items paid in MANA/);
    // a balance read that fails
    await held((d) => {
      const call = d.chain.call.bind(d.chain);
      d.chain.call = async (chainId, to, data) => {
        if (data.startsWith("0x70a08231")) throw new Error("rpc down");
        return call(chainId, to, data);
      };
    }, /couldn't be read/);
  });

  it("web2: the MANA groups together must fit the balance; one balance covering each alone doesn't do", async () => {
    const own = creatorTrade().sent[0]!;
    const whole = creatorTrade({ id: "trade-bundle-1", sent: [own, { ...own, itemId: "8" }] });
    // a 2 MANA bundle and a 2.3 MANA store mint: two groups, 4.3 MANA together
    const lines: DemoLine[] = [
      { offer: (s) => bundleOrder(s), listing: { tradeId: "trade-bundle-1" }, name: "Bundle", method: "mana" },
      { offer: (s) => storeMint(s), name: "Hat", method: "mana" },
    ];
    const withMana = async (wei: bigint, autoConfirm: boolean) => {
      const demo = createDemo({ session: "web2", lines, resolvers: { trade: async () => whole } });
      demo.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, wei);
      if (autoConfirm) backFromTopUp(demo);
      const { result } = renderHook(() => useCheckout({ autoConfirm }), { wrapper: ({ children }) => <DemoShell demo={demo}>{children}</DemoShell> });
      await waitFor(() => expect(result.current.manaBalance).toBe(wei));
      await waitFor(() => expect(result.current.partition?.groups.filter((g) => g.key.method === "mana")).toHaveLength(2));
      return { demo, result };
    };
    // 3 MANA covers each group alone but not both: both wait, and nothing is approved
    const short = await withMana(3n * 10n ** 18n, true);
    await waitFor(() => expect(short.result.current.blockers.some((b) => /doesn't cover the items paid in MANA/.test(b))).toBe(true));
    expect(short.result.current.canConfirm).toBe(false);
    expect(short.result.current.canResume).toBe(false);
    await new Promise((r) => setTimeout(r, 300));
    expect(screen.queryByTestId("authorize-step-action")).toBeNull();
    expect(short.demo.relay.posts).toHaveLength(0);
    // 5 MANA covers both (no automatic run here, so the confirmation stays open to read)
    const enough = await withMana(5n * 10n ** 18n, false);
    await waitFor(() => expect(enough.result.current.canConfirm).toBe(true));
    expect(enough.result.current.blockers).toEqual([]);
  });

  it("web2: MANA it can't cover leaves the Credits rail free, which buys the line in Credits with no MANA approval", async () => {
    const { demo } = renderCart({ session: "web2", lines: [{ offer: (s) => storeMint(s), name: "Hat", method: "mana" }] }, (d) => {
      d.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 18n);
    });
    // the reason shows, and the Credits rail stays pressable
    await screen.findByText(/doesn't cover the items paid in MANA/);
    await clickWhenEnabled(() => screen.getByTestId("pay-with-credits"));
    // the line moves to Credits and the cart re-prices: the new total is confirmed with a second press
    await screen.findByTestId("cart-repriced", undefined, { timeout: 5000 });
    expect(screen.queryByText(/doesn't cover the items paid in MANA/)).toBeNull();
    await clickWhenEnabled(() => screen.getByTestId("pay-with-credits"));
    await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
    expect(demo.shop.log.some((r) => r.name === "authorizeCreditBatch")).toBe(true);
    expect(screen.queryByTestId("authorize-step-action")).toBeNull();
    expect(demo.wallet.requests.some((r) => r.method === "eth_sendTransaction")).toBe(false);
  });

  it("web2 with a line whose default is MANA waits for its MANA read instead of calling it failed", async () => {
    const own = creatorTrade().sent[0]!;
    const whole = creatorTrade({ id: "trade-bundle-1", sent: [own, { ...own, itemId: "8" }] });
    // no saved method: a bundle's only way to pay, and so its default, is MANA
    const demo = createDemo({ session: "web2", lines: [{ offer: (s) => bundleOrder(s), listing: { tradeId: "trade-bundle-1" }, name: "Bundle" }], resolvers: { trade: async () => whole } });
    HELD(demo);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const call = demo.chain.call.bind(demo.chain);
    demo.chain.call = async (chainId, to, data) => {
      if (data.startsWith("0x70a08231")) await pending;
      return call(chainId, to, data);
    };
    const { result } = renderHook(() => useCheckout(), { wrapper: ({ children }) => <DemoShell demo={demo}>{children}</DemoShell> });
    await waitFor(() => expect(Object.keys(result.current.views ?? {})).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(result.current.review.kind).toBe("checking");
    expect(result.current.blockers.some((b) => /couldn't be read/.test(b))).toBe(false);
    release();
    await waitFor(() => expect(result.current.canConfirm).toBe(true));
  });

  it("web2: a resume counts only the MANA groups it can still dispatch", async () => {
    const own = creatorTrade().sent[0]!;
    const whole = creatorTrade({ id: "trade-bundle-1", sent: [own, { ...own, itemId: "8" }] });
    const session = { kind: "web2", account: BOOK.buyer } as const;
    // reloaded with the 2 MANA bundle confirmed, its line not yet removed, and the 2.3 MANA mint idle; 2.3 MANA left
    const demo = createDemo({
      session: "web2",
      lines: [
        { offer: (s) => bundleOrder(s), listing: { tradeId: "trade-bundle-1" }, name: "Bundle", method: "mana" },
        { offer: (s) => storeMint(s), name: "Hat", method: "mana" },
      ],
      resolvers: { trade: async () => whole },
      checkout: (_lines, cart) => {
        const [bundle, hat] = cart.getSnapshot().lines as [CartLine, CartLine];
        const part = partitionCart([{ line: bundle, offer: bundleOrder(session) }, { line: hat, offer: storeMint(session) }], session, { manaBalance: 10n ** 21n as never });
        const state = newCheckout(BOOK.buyer, part.groups, Date.now(), "reloaded");
        const b = state.groups.findIndex((g) => g.key.call.kind === "accept");
        state.groups[b] = { ...state.groups[b]!, status: "confirmed", txHash: `0x${"ab".repeat(32)}`, attempts: 1 };
        return state;
      },
    });
    demo.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 23n * 10n ** 17n);
    const { result } = renderHook(() => useCheckout(), { wrapper: ({ children }) => <DemoShell demo={demo}>{children}</DemoShell> });
    await waitFor(() => expect(result.current.manaBalance).toBe(23n * 10n ** 17n));
    await waitFor(() => expect(result.current.partition?.groups.filter((g) => g.key.method === "mana")).toHaveLength(2));
    // the confirmed bundle spends nothing more: the 2.3 MANA mint is covered, and nothing holds the resume for MANA
    await waitFor(() => expect(result.current.blockers.some((b) => /MANA/.test(b))).toBe(false));
    await waitFor(() => expect(result.current.canResume).toBe(true));
  });

  it("web2: a reload after the last confirmation buys nothing again, and clears the bought line", async () => {
    const own = creatorTrade().sent[0]!;
    const whole = creatorTrade({ id: "trade-bundle-1", sent: [own, { ...own, itemId: "8" }] });
    const session = { kind: "web2", account: BOOK.buyer } as const;
    const demo = createDemo({
      session: "web2",
      lines: [{ offer: (s) => bundleOrder(s), listing: { tradeId: "trade-bundle-1" }, name: "Bundle", method: "mana" }],
      resolvers: { trade: async () => whole },
      checkout: (_lines, cart) => {
        const [bundle] = cart.getSnapshot().lines as [CartLine];
        const part = partitionCart([{ line: bundle, offer: bundleOrder(session) }], session, { manaBalance: 10n ** 21n as never });
        const state = newCheckout(BOOK.buyer, part.groups, Date.now(), "reloaded");
        state.groups[0] = { ...state.groups[0]!, status: "confirmed", txHash: `0x${"cd".repeat(32)}`, attempts: 1 };
        return state;
      },
    });
    demo.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 18n);
    backFromTopUp(demo);
    renderHook(() => useCheckout({ autoConfirm: true }), { wrapper: ({ children }) => <DemoShell demo={demo}>{children}</DemoShell> });
    await waitFor(() => expect(demo.cart.getSnapshot().lines).toEqual([]));
    expect(demo.cart.getSnapshot().checkout).toBeNull();
    await new Promise((r) => setTimeout(r, 300));
    expect(screen.queryByTestId("authorize-step-action")).toBeNull();
    expect(demo.relay.posts).toHaveLength(0);
    expect(signedOrSent(demo)).toBe(0);
  });

  it("web2: a resume counts the interrupted checkout's groups alone, not a line added since", async () => {
    const own = creatorTrade().sent[0]!;
    const whole = creatorTrade({ id: "trade-bundle-1", sent: [own, { ...own, itemId: "8" }] });
    const session = { kind: "web2", account: BOOK.buyer } as const;
    // the interrupted checkout holds the 2.3 MANA mint alone; the 2 MANA bundle was added after; 2.3 MANA left
    const demo = createDemo({
      session: "web2",
      lines: [
        { offer: (s) => storeMint(s), name: "Hat", method: "mana" },
        { offer: (s) => bundleOrder(s), listing: { tradeId: "trade-bundle-1" }, name: "Bundle", method: "mana" },
      ],
      resolvers: { trade: async () => whole },
      checkout: (_lines, cart) => {
        const [hat] = cart.getSnapshot().lines as [CartLine];
        const part = partitionCart([{ line: hat, offer: storeMint(session) }], session, { manaBalance: 10n ** 21n as never });
        return newCheckout(BOOK.buyer, part.groups, Date.now(), "interrupted");
      },
    });
    demo.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 23n * 10n ** 17n);
    const { result } = renderHook(() => useCheckout(), { wrapper: ({ children }) => <DemoShell demo={demo}>{children}</DemoShell> });
    await waitFor(() => expect(result.current.partition?.groups.filter((g) => g.key.method === "mana")).toHaveLength(2));
    // the resume sends the mint alone, which the balance covers; a fresh confirmation of both doesn't fit
    await waitFor(() => expect(result.current.canResume).toBe(true));
    expect(result.current.canConfirm).toBe(false);
    expect(result.current.blockers.some((b) => /doesn't cover the items paid in MANA/.test(b))).toBe(true);
  });

  it("a resume sends the interrupted checkout's own lines, not a mint added since on the same store", async () => {
    const session = { kind: "web2", account: BOOK.buyer } as const;
    // the interrupted checkout holds mint 7 alone; mint 8, on the same store (the same settlement key), was added after
    const lines: DemoLine[] = [
      { offer: (s) => storeMint(s, "wearable", 7n), name: "Hat 7", method: "mana" },
      { offer: (s) => storeMint(s, "wearable", 8n), name: "Hat 8", method: "mana" },
    ];
    const seeded = (wei: bigint) => {
      const demo = createDemo({
        session: "web2",
        lines,
        checkout: (_lines, cart) => {
          const [seven] = cart.getSnapshot().lines as [CartLine];
          const part = partitionCart([{ line: seven, offer: storeMint(session, "wearable", 7n) }], session, { manaBalance: 10n ** 21n as never });
          return newCheckout(BOOK.buyer, part.groups, Date.now(), "interrupted");
        },
      });
      demo.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, wei);
      return demo;
    };
    // 2.3 MANA covers mint 7 alone: the resume may run, a fresh confirmation of both may not
    const exact = seeded(23n * 10n ** 17n);
    const held = renderHook(() => useCheckout(), { wrapper: ({ children }) => <DemoShell demo={exact}>{children}</DemoShell> });
    await waitFor(() => expect(held.result.current.canResume).toBe(true));
    expect(held.result.current.canConfirm).toBe(false);
    held.unmount();
    // with 5 MANA, the buyer's Resume buys mint 7 and leaves mint 8 in the cart
    const funded = seeded(5n * 10n ** 18n);
    render(<DemoShell demo={funded}><CartPage /></DemoShell>);
    await clickWhenEnabled(() => screen.getByRole("button", { name: "Resume" }));
    const approve = await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 }).catch(() => null);
    if (approve) await act(async () => fireEvent.click(approve));
    await waitFor(() => expect(funded.cart.getSnapshot().lines.map((l) => l.display.name)).toEqual(["Hat 8"]), { timeout: 8000 });
    // the relayed store sale carries item 7 alone (each id is a 32-byte word of its calldata)
    const word = (n: number) => n.toString(16).padStart(64, "0");
    const sale = funded.relay.posts
      .map((b) => (b as { transactionData?: { params?: [string, string] } }).transactionData?.params)
      .find((p) => p?.[0]?.toLowerCase() === BOOK.store.contract.toLowerCase())?.[1]
      ?.toLowerCase();
    expect(sale).toBeDefined();
    expect(sale).toContain(word(7));
    expect(sale).not.toContain(word(8));
  }, 20_000);

  it("a resume on the stored method receipts its line even after the cart moved it to another method", async () => {
    const session = { kind: "web3", wallet: BOOK.buyer } as const;
    // mint 7 interrupted on MANA, then switched to Credits in the cart: the resume runs the stored MANA sale
    const demo = createDemo({
      session: "web3",
      lines: [{ offer: (s) => storeMint(s, "wearable", 7n), name: "Hat 7", method: "mana" }],
      checkout: (_lines, cart) => {
        const [seven] = cart.getSnapshot().lines as [CartLine];
        const part = partitionCart([{ line: seven, offer: storeMint(session, "wearable", 7n) }], session);
        return newCheckout(BOOK.buyer, part.groups, Date.now(), "interrupted");
      },
    });
    demo.chain.allowances.set(`137:${BOOK.buyer.toLowerCase()}:${BOOK.store.contract.toLowerCase()}`, 10n ** 30n);
    render(<DemoShell demo={demo}><CartPage /></DemoShell>);
    const seven = demo.cart.getSnapshot().lines[0]!;
    act(() => demo.cart.setMethod(seven.id, "credits"));
    // said before the press: the cart shows this item in Credits, and Resume pays its stored MANA
    await waitFor(() => expect(within(screen.getByTestId("cart-unfinished")).getByText(/^Not paid yet/).textContent).toBe("Not paid yet: Hat 7 for 2.3 MANA on Polygon."));
    await clickWhenEnabled(() => screen.getByRole("button", { name: "Resume" }));
    // the confirmed MANA sale takes its line out of the cart, though the cart had it on Credits
    await waitFor(() => expect(demo.cart.getSnapshot().lines).toEqual([]), { timeout: 8000 });
    expect(demo.shop.log.some((r) => r.name === "authorizeCreditBatch")).toBe(false);
    // and the receipt keeps where its MANA was paid
    await waitFor(() => expect(loadReceipt()?.items).toEqual([expect.objectContaining({ name: "Hat 7", method: "mana", manaNetwork: "polygon" })]));
  }, 20_000);

  it.each([
    [0, [], "Out of stock", "None of these items are available anymore. Remove them to keep shopping."],
    [2, ["Only 2 left: lower the quantity to continue."], null, "Some items can't be bought as they are. See the note on each item."],
  ])("a line of 3 with %i left says so once", async (available, warnings, instead, reason) => {
    const demo = createDemo({ session: "web2", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat", quantity: 3 }] });
    const read = demo.services.fetchOffers!;
    demo.services.fetchOffers = async (ls, signal) => Object.fromEntries(Object.entries(await read(ls, signal)).map(([id, o]) => [id, o && { ...o, available }]));
    render(<DemoShell demo={demo}><CartPage /></DemoShell>);
    const line = await screen.findByRole("article", { name: "Rainbow Hat" });
    await within(line).findByText(instead ?? warnings[0]!);
    expect([...line.querySelectorAll("[data-tone]")].map((note) => note.textContent)).toEqual(warnings);
    expect(within(line).queryAllByText(/left|stock|quantity/i)).toHaveLength(1);
    expect(within(line).queryAllByRole("group", { name: "Quantity of Rainbow Hat" })).toHaveLength(instead ? 0 : 1);
    expect(within(screen.getByRole("list", { name: "Why you can't confirm yet" })).getAllByRole("listitem").map((r) => r.textContent)).toEqual([reason]);
  });

  it("web2: an unpriced resale line asks for a wallet only when it's a legacy order", () => {
    const resale = { ...createDemo({ session: "web2", lines: [{ offer: (s) => wearableResale(s), name: "Hat" }] }).cart.getSnapshot().lines[0]! };
    const trade = { ...resale, listing: { tradeId: "trade-1" } };
    // a trade's MANA goes through the relayed `accept`; a legacy order is the buyer's own wallet's executeOrder
    expect(lineRule(trade, { kind: "web2", account: BOOK.buyer }).guidance).toBeNull();
    expect(lineRule({ ...resale, listing: { orderId: "order-1" } }, { kind: "web2", account: BOOK.buyer }).guidance).toMatchObject({ nativeGasRequired: true });
  });

  it.each([
    ["resumes a payment the Credits cover, though they don't cover an item added since", 1, "credits", true],
    ["holds a payment the Credits don't cover", 0, "credits", false],
    ["holds a payment the Credits don't cover, though the cart pays its item in MANA now", 0, "mana", false],
  ] as const)("%s", async (_, covered, now, resumes) => {
    const session = { kind: "web2", account: BOOK.buyer } as const;
    const part = (line: CartLine) => partitionCart([{ line: { ...line, method: "credits" }, offer: storeMint(session, "wearable", 7n) }], session);
    const price = part({ id: "7", asset: storeMint(session, "wearable", 7n).asset, quantity: 1 } as CartLine).totals.credits.charged;
    const demo = createDemo({
      session: "web2",
      balanceCents: price * covered,
      lines: [
        { offer: (s) => storeMint(s, "wearable", 7n), name: "Hat 7", method: now },
        { offer: (s) => storeMint(s, "wearable", 8n), name: "Hat 8", method: now },
      ],
      checkout: (_lines, cart) => {
        const [seven] = cart.getSnapshot().lines as [CartLine];
        return newCheckout(BOOK.buyer, part(seven).groups, Date.now(), "interrupted");
      },
    });
    demo.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 50n * 10n ** 18n);
    const { result } = renderHook(() => useCheckout(), { wrapper: ({ children }) => <DemoShell demo={demo}>{children}</DemoShell> });
    await waitFor(() => expect(result.current.blocks.some((b) => b.kind === "creditsShort")).toBe(now === "credits"));
    await waitFor(() => expect(result.current.canConfirm).toBe(now === "mana"));
    await waitFor(() => expect(result.current.canResume).toBe(resumes));
    expect(result.current.unpaid.map((g) => g.held)).toEqual([!resumes]);
  });

  it.each([
    ["short", 10n ** 18n],
    ["gone", 0n],
  ])("web2: says that a resume leaves out a payment in MANA when the MANA is %s, though the cart pays its item in Credits now", async (_, left) => {
    const session = { kind: "web2", account: BOOK.buyer } as const;
    const demo = createDemo({
      session: "web2",
      lines: [
        { offer: (s) => storeMint(s, "wearable", 7n), name: "Hat 7", method: "credits" },
        { offer: (s) => storeMint(s, "wearable", 8n), name: "Hat 8", method: "credits" },
      ],
      checkout: (_lines, cart) => {
        const [seven, eight] = cart.getSnapshot().lines as [CartLine, CartLine];
        const part = partitionCart(
          [
            { line: { ...seven, method: "mana" }, offer: storeMint(session, "wearable", 7n) },
            { line: eight, offer: storeMint(session, "wearable", 8n) },
          ],
          session,
          { manaBalance: 10n ** 21n as never },
        );
        return newCheckout(BOOK.buyer, part.groups, Date.now(), "interrupted");
      },
    });
    demo.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, left);
    render(<DemoShell demo={demo}><CartPage /></DemoShell>);
    await waitFor(() => expect(screen.getByTestId("resume-checkout")).toBeEnabled());
    const says = within(screen.getByTestId("cart-unfinished")).getAllByRole("listitem").map((li) => li.textContent);
    expect(says).toHaveLength(2);
    expect(says.filter((text) => /Hat 7/.test(text!) && / on Polygon\. Resume leaves it out: it can't be paid in MANA right now\.$/.test(text!))).toHaveLength(1);
    expect(says.filter((text) => /^Not paid yet: Hat 8 for \d+ Credits\.$/.test(text!))).toHaveLength(1);
  });

  // Resume is on only while the cart can buy every item as it is set now: an item that can't be bought at all turns it off.
  it.each<[string, "credits" | "mana", (offer: PurchaseOffer) => PurchaseOffer | null, string, RegExp, boolean]>([
    ["leaves out a payment whose Credits price is missing, while the cart pays its item in MANA", "mana", withoutCredits, " Resume leaves it out: it can't be paid in Credits right now.", /MANA/, true],
    ["is off, and blames no currency, while an item is sold out", "credits", (offer) => ({ ...offer, available: 0 }), "", /Out of stock/, false],
    ["is off, and blames no currency, while an item is off sale", "credits", () => null, "", /No longer available: sold or removed\./, false],
  ])("web2: a resume %s", async (_, now, change, why, row, resumes) => {
    const session = { kind: "web2", account: BOOK.buyer } as const;
    const listed = (s: Parameters<typeof creatorOrder>[0]) => ({ ...creatorOrder(s), asset: storeMint(s, "wearable", 8n).asset });
    const demo = createDemo({
      session: "web2",
      lines: [
        { offer: (s) => storeMint(s, "wearable", 7n), name: "Hat", method: now },
        { offer: listed, listing: { tradeId: "trade-creator-2" }, name: "Listed Hat", method: "credits" },
      ],
      checkout: (_lines, cart) => {
        const [hat, still] = cart.getSnapshot().lines as [CartLine, CartLine];
        const part = partitionCart([{ line: { ...hat, method: "credits" }, offer: storeMint(session, "wearable", 7n) }, { line: still, offer: listed(session) }], session);
        expect(part.groups).toHaveLength(2);
        return newCheckout(BOOK.buyer, part.groups, Date.now(), "interrupted");
      },
    });
    const read = demo.services.fetchOffers!;
    demo.services.fetchOffers = async (asked, signal) => {
      const offers = await read(asked, signal);
      const { id } = demo.cart.getSnapshot().lines[0]!;
      return { ...offers, [id]: change(offers[id]!) };
    };
    demo.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 21n);
    render(<DemoShell demo={demo}><CartPage /></DemoShell>);
    await waitFor(() => expect(screen.getByRole("article", { name: "Hat" })).toHaveTextContent(row));
    await waitFor(() => expect((screen.getByTestId("resume-checkout") as HTMLButtonElement).disabled).toBe(!resumes));
    const says = within(screen.getByTestId("cart-unfinished")).getAllByRole("listitem").map((li) => li.textContent);
    expect(says).toEqual([`Not paid yet: Hat, to be paid in Credits.${why}`, "Not paid yet: Listed Hat for 10 Credits."]);
  });

  it("web2: a resume leaves out an item its creator sells another way now, which the cart can still buy", async () => {
    const session = { kind: "web2", account: BOOK.buyer } as const;
    // Two payments in Credits: one through the collection's store, one through the creator's listing in the Marketplace.
    const listed = (s: Parameters<typeof creatorOrder>[0]) => ({ ...creatorOrder(s), asset: storeMint(s, "wearable", 8n).asset });
    const demo = createDemo({
      session: "web2",
      lines: [
        { offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Moved Hat" },
        { offer: listed, listing: { tradeId: "trade-creator-2" }, name: "Listed Hat" },
      ],
      checkout: (_lines, cart) => {
        const [moved, still] = cart.getSnapshot().lines as [CartLine, CartLine];
        const part = partitionCart([{ line: moved, offer: storeMint(session) }, { line: still, offer: listed(session) }], session);
        expect(part.groups).toHaveLength(2);
        return newCheckout(BOOK.buyer, part.groups, Date.now(), "interrupted");
      },
    });
    render(<DemoShell demo={demo}><CartPage /></DemoShell>);
    await waitFor(() => expect(screen.getByTestId("resume-checkout")).toBeEnabled());
    const says = within(screen.getByTestId("cart-unfinished")).getAllByRole("listitem").map((li) => li.textContent);
    expect(says).toEqual(["Not paid yet: Moved Hat, to be paid in Credits. Resume leaves it out: the way it's sold has changed.", "Not paid yet: Listed Hat for 10 Credits."]);
    expect(await screen.findByTestId("pay-with-credits")).toBeEnabled();
  });

  it.each(["credits", "mana"] as const)("web2: says why Resume is off when the only item, to be paid in %s, is sold another way now", async (method) => {
    const session = { kind: "web2", account: BOOK.buyer } as const;
    const demo = createDemo({
      session: "web2",
      lines: [{ offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Moved Hat", method }],
      checkout: (_lines, cart) => {
        const [moved] = cart.getSnapshot().lines as [CartLine];
        const part = partitionCart([{ line: moved, offer: storeMint(session) }], session, { manaBalance: 10n ** 21n as never });
        expect(part.groups).toHaveLength(1);
        return newCheckout(BOOK.buyer, part.groups, Date.now(), "interrupted");
      },
    });
    demo.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 21n);
    render(<DemoShell demo={demo}><CartPage /></DemoShell>);
    const notice = await screen.findByTestId("cart-unfinished");
    await waitFor(() => expect(notice).toHaveTextContent(/Not paid yet: Moved Hat, to be paid in .*\. Resume can't pay for it: the way it's sold has changed\./));
    expect(screen.getByTestId("resume-checkout")).toBeDisabled();
  });

  it("web2: says why Resume is off when the MANA it was to be paid with is all gone", async () => {
    const session = { kind: "web2", account: BOOK.buyer } as const;
    const demo = createDemo({
      session: "web2",
      lines: [{ offer: (s) => storeMint(s), name: "Hat", method: "mana" }],
      checkout: (_lines, cart) => {
        const [hat] = cart.getSnapshot().lines as [CartLine];
        return newCheckout(BOOK.buyer, partitionCart([{ line: hat, offer: storeMint(session) }], session, { manaBalance: 10n ** 21n as never }).groups, Date.now(), "interrupted");
      },
    });
    demo.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 0n);
    render(<DemoShell demo={demo}><CartPage /></DemoShell>);
    const notice = await screen.findByTestId("cart-unfinished");
    await waitFor(() => expect(notice).toHaveTextContent(/Not paid yet: Hat, to be paid in .*\. It can't be paid in MANA right now\./));
    expect(screen.getByTestId("resume-checkout")).toBeDisabled();
  });

  it("web2: a resume that sends no MANA isn't held by the relay or the MANA balance", async () => {
    const session = { kind: "web2", account: BOOK.buyer } as const;
    const own = creatorTrade().sent[0]!;
    const whole = creatorTrade({ id: "trade-bundle-1", sent: [own, { ...own, itemId: "8" }] });
    // the interrupted checkout's only group pays Credits; a MANA-only bundle outside it is held (relay off)
    const demo = createDemo({
      session: "web2",
      lines: [
        { offer: (s) => storeMint(s), name: "Hat", method: "credits" },
        { offer: (s) => bundleOrder(s), listing: { tradeId: "trade-bundle-1" }, name: "Bundle" },
      ],
      resolvers: { trade: async () => whole },
      checkout: (_lines, cart) => {
        const [hat] = cart.getSnapshot().lines as [CartLine];
        const part = partitionCart([{ line: hat, offer: storeMint(session) }], session);
        return newCheckout(BOOK.buyer, part.groups, Date.now(), "interrupted");
      },
    });
    demo.services.gasless = false;
    const { result } = renderHook(() => useCheckout(), { wrapper: ({ children }) => <DemoShell demo={demo}>{children}</DemoShell> });
    await waitFor(() => expect(result.current.blocks.some((b) => b.kind === "manaHeld")).toBe(true));
    await waitFor(() => expect(result.current.canResume).toBe(true));
  });

  it("web2: a resume leaves room for MANA a sale in flight is about to spend", async () => {
    const own = creatorTrade().sent[0]!;
    const whole = creatorTrade({ id: "trade-bundle-1", sent: [own, { ...own, itemId: "8" }] });
    const session = { kind: "web2", account: BOOK.buyer } as const;
    // the 2 MANA bundle is in flight (submitted) and the 2.3 MANA mint unfinished
    const seeded = (wei: bigint) => {
      const demo = createDemo({
        session: "web2",
        lines: [
          { offer: (s) => bundleOrder(s), listing: { tradeId: "trade-bundle-1" }, name: "Bundle", method: "mana" },
          { offer: (s) => storeMint(s), name: "Hat", method: "mana" },
        ],
        resolvers: { trade: async () => whole },
        checkout: (_lines, cart) => {
          const [bundle, hat] = cart.getSnapshot().lines as [CartLine, CartLine];
          const part = partitionCart([{ line: bundle, offer: bundleOrder(session) }, { line: hat, offer: storeMint(session) }], session, { manaBalance: 10n ** 21n as never });
          const state = newCheckout(BOOK.buyer, part.groups, Date.now(), "in flight");
          const b = state.groups.findIndex((g) => g.key.call.kind === "accept");
          state.groups[b] = { ...state.groups[b]!, status: "submitted", txHash: `0x${"aa".repeat(32)}`, attempts: 1 };
          return state;
        },
      });
      demo.services.wait = { timeoutMs: 60_000, pollMs: 60_000 };
      demo.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, wei);
      return demo;
    };
    // 4 MANA read, 2 of it about to go: the mint's 2.3 doesn't fit
    const tight = seeded(4n * 10n ** 18n);
    const a = renderHook(() => useCheckout(), { wrapper: ({ children }) => <DemoShell demo={tight}>{children}</DemoShell> });
    await waitFor(() => expect(a.result.current.manaBalance).toBe(4n * 10n ** 18n));
    await new Promise((r) => setTimeout(r, 300));
    expect(a.result.current.canResume).toBe(false);
    a.unmount();
    // 5 MANA leaves the 2.3 after the 2 in flight
    const room = seeded(5n * 10n ** 18n);
    const b = renderHook(() => useCheckout(), { wrapper: ({ children }) => <DemoShell demo={room}>{children}</DemoShell> });
    await waitFor(() => expect(b.result.current.manaBalance).toBe(5n * 10n ** 18n));
    await waitFor(() => expect(b.result.current.canResume).toBe(true));
  });

  it("a line confirmed in an earlier run isn't bought again after its method changes", async () => {
    const session = { kind: "web3", wallet: BOOK.buyer } as const;
    // mint 7 confirmed on MANA, mint 8 unfinished on Credits; then mint 7 is switched to Credits
    const demo = createDemo({
      session: "web3",
      lines: [
        { offer: (s) => storeMint(s, "wearable", 7n), name: "Hat 7", method: "mana" },
        { offer: (s) => storeMint(s, "wearable", 8n), name: "Hat 8", method: "credits" },
      ],
      checkout: (_lines, cart) => {
        const [seven, eight] = cart.getSnapshot().lines as [CartLine, CartLine];
        const part = partitionCart([{ line: seven, offer: storeMint(session, "wearable", 7n) }, { line: eight, offer: storeMint(session, "wearable", 8n) }], session);
        const state = newCheckout(BOOK.buyer, part.groups, Date.now(), "earlier");
        const m = state.groups.findIndex((g) => g.key.method === "mana");
        state.groups[m] = { ...state.groups[m]!, status: "confirmed", txHash: `0x${"ef".repeat(32)}`, attempts: 1 };
        return state;
      },
    });
    const { result } = renderHook(() => useCheckout(), { wrapper: ({ children }) => <DemoShell demo={demo}>{children}</DemoShell> });
    await waitFor(() => expect(result.current.partition).not.toBeNull());
    const seven = demo.cart.getSnapshot().lines.find((l) => l.display.name === "Hat 7")!;
    act(() => result.current.setMethod(seven.id, "credits"));
    await waitFor(() => expect(result.current.canConfirm).toBe(true));
    await act(async () => void (await result.current.confirm()));
    const auth = demo.shop.log.find((r) => r.name === "authorizeCreditBatch")!;
    expect((auth.body as { items: { itemId: string }[] }).items.map((i) => i.itemId)).toEqual(["8"]);
  });

  it("web2: MANA held on a line whose default is Credits leaves the Checkout fallback free for the top-up", async () => {
    renderCart({ session: "web2", balanceCents: 30, lines: [{ offer: (s) => storeMint(s), name: "Hat", method: "mana" }] }, (d) => {
      d.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 18n);
    });
    await screen.findByText(/doesn't cover the items paid in MANA/);
    expect(drawn(/doesn't cover the items paid in MANA/)).toEqual(["warning", "status"]);
    await waitFor(() => expect(confirmButton()).toBeEnabled());
  });

  it("web2: a mixed cart already on its defaults with MANA held leaves no Checkout fallback that would do nothing", async () => {
    const own = creatorTrade().sent[0]!;
    const whole = creatorTrade({ id: "trade-bundle-1", sent: [own, { ...own, itemId: "8" }] });
    // a Credits-eligible mint and a MANA-only bundle, both on their defaults; 1 MANA, Credits enough for the mint
    renderCart({ session: "web2", lines: [{ offer: (s) => storeMint(s), name: "Hat" }, { offer: (s) => bundleOrder(s), listing: { tradeId: "trade-bundle-1" }, name: "Bundle" }], resolvers: { trade: async () => whole } }, (d) => {
      d.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 10n ** 18n);
    });
    await screen.findByText(/doesn't cover the items paid in MANA/);
    await waitFor(() => expect(confirmButton()).toBeDisabled());
  });

  it("web2 with the relay off: no MANA button and no Checkout fallback for a line only MANA pays", async () => {
    const own = creatorTrade().sent[0]!;
    const whole = creatorTrade({ id: "trade-bundle-1", sent: [own, { ...own, itemId: "8" }] });
    renderCart({ session: "web2", lines: [{ offer: (s) => bundleOrder(s), listing: { tradeId: "trade-bundle-1" }, name: "Bundle", method: "mana" }], resolvers: { trade: async () => whole } }, (d) => {
      HELD(d);
      d.services.gasless = false;
    });
    await screen.findByText(/Paying in MANA isn't available/);
    expect(screen.queryByTestId("pay-with-mana")).toBeNull();
    for (const id of ["pay-with-credits", "pay-with-credits-topup"]) {
      const button = screen.queryByTestId(id) as HTMLButtonElement | null;
      if (button) expect(button.disabled, id).toBe(true);
    }
  });

  it("web2 with a categorized bundle waits for its MANA read too", async () => {
    const own = creatorTrade().sent[0]!;
    const whole = creatorTrade({ id: "trade-bundle-1", sent: [own, { ...own, itemId: "8" }] });
    // the bundle's category reads as a wearable mint, which the line alone would put on Credits; its offer says MANA
    const demo = createDemo({ session: "web2", lines: [{ offer: (s) => bundleOrder(s), listing: { tradeId: "trade-bundle-1" }, name: "Bundle", category: "wearable" }], resolvers: { trade: async () => whole } });
    HELD(demo);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const call = demo.chain.call.bind(demo.chain);
    demo.chain.call = async (chainId, to, data) => {
      if (data.startsWith("0x70a08231")) await pending;
      return call(chainId, to, data);
    };
    const { result } = renderHook(() => useCheckout(), { wrapper: ({ children }) => <DemoShell demo={demo}>{children}</DemoShell> });
    await waitFor(() => expect(Object.keys(result.current.views ?? {})).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(result.current.review.kind).toBe("checking");
    expect(result.current.blockers.some((b) => /couldn't be read/.test(b))).toBe(false);
    release();
    await waitFor(() => expect(result.current.canConfirm).toBe(true));
  });

  it("web2 holding MANA: a Polygon bundle's MANA group can be confirmed, as an eligible mint's can", async () => {
    const own = creatorTrade().sent[0]!;
    const whole = creatorTrade({ id: "trade-bundle-1", sent: [own, { ...own, itemId: "8" }] });
    const checkoutOf = async (line: DemoLine) => {
      const demo = createDemo({ session: "web2", lines: [line], resolvers: { trade: async () => whole } });
      HELD(demo);
      const { result } = renderHook(() => useCheckout(), { wrapper: ({ children }) => <DemoShell demo={demo}>{children}</DemoShell> });
      await waitFor(() => expect(result.current.partition?.groups.some((g) => g.key.method === "mana")).toBe(true));
      await waitFor(() => expect(result.current.manaBalance).toBe(10n ** 21n));
      return { demo, result };
    };
    // MANA only, settling on Polygon: the in-app signer pays it through the relay, so no wallet is needed
    const bundle = await checkoutOf({ offer: (s) => bundleOrder(s), listing: { tradeId: "trade-bundle-1" }, name: "Bundle", method: "mana" });
    await waitFor(() => expect(bundle.result.current.canConfirm).toBe(true));
    expect(bundle.demo.relay.posts).toHaveLength(0);
    expect(signedOrSent(bundle.demo)).toBe(0);
    const mint = await checkoutOf({ offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Order", method: "mana" });
    await waitFor(() => expect(mint.result.current.canConfirm).toBe(true));
  });

  it("web2 with a saved MANA choice waits for its MANA read: the cart is checking, not refusing the line, then it pays", async () => {
    const demo = createDemo({ session: "web2", lines: [{ offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Order", method: "mana" }] });
    HELD(demo);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const call = demo.chain.call.bind(demo.chain);
    // balanceOf(address): the MANA read, held until released
    demo.chain.call = async (chainId, to, data) => {
      if (data.startsWith("0x70a08231")) await held;
      return call(chainId, to, data);
    };
    const { result } = renderHook(() => useCheckout(), { wrapper: ({ children }) => <DemoShell demo={demo}>{children}</DemoShell> });
    // the offers are back (the demo answers at once), the MANA read is not
    await waitFor(() => expect(Object.keys(result.current.views ?? {})).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(result.current.manaBalance).toBeNull();
    expect(result.current.review.kind).toBe("checking");
    // neither the line nor the summary asks to pay another way meanwhile, and nothing can be confirmed
    expect(result.current.refusedByLine).toEqual({});
    expect(result.current.blockers).not.toContain(METHOD_NOT_ALLOWED);
    expect(result.current.canConfirm).toBe(false);
    release();
    await waitFor(() => expect(result.current.manaBalance).toBe(10n ** 21n));
    await waitFor(() => expect(result.current.review.kind).toBe("current"));
    expect(result.current.partition!.refused).toEqual([]);
  });

  it("web2 with a saved MANA choice that holds none, or whose read fails, is asked to pay another way", async () => {
    const order: DemoLine = { offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Order", method: "mana" };
    const asked = async (demo: ReturnType<typeof createDemo>) => {
      const { result } = renderHook(() => useCheckout(), { wrapper: ({ children }) => <DemoShell demo={demo}>{children}</DemoShell> });
      await waitFor(() => expect(result.current.blockers).toContain(METHOD_NOT_ALLOWED));
      expect(Object.values(result.current.refusedByLine).map((r) => r.code)).toEqual(["methodNotAllowed"]);
    };
    // a zero balance (none set)
    await asked(createDemo({ session: "web2", lines: [order] }));
    // a read that fails
    const failing = createDemo({ session: "web2", lines: [order] });
    const call = failing.chain.call.bind(failing.chain);
    failing.chain.call = async (chainId, to, data) => {
      if (data.startsWith("0x70a08231")) throw new Error("rpc down");
      return call(chainId, to, data);
    };
    await asked(failing);
  });

  it("web2 with the deployment's relay off (no services override) is shown no MANA, a saved MANA choice included, and Credits stay", async () => {
    vi.stubEnv("VITE_SHOP_GASLESS", "false");
    onTestFinished(() => void vi.unstubAllEnvs());
    renderCart({ session: "web2", lines: [{ offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Order", method: "mana" }] }, (d) => {
      HELD(d);
      d.services.gasless = undefined;
    });
    const order = screen.getByRole("article", { name: "Order" });
    await waitFor(() => expect(within(order).getByRole("button", { name: "Pay with Credits" })).toBeTruthy());
    expect(within(order).queryByText(/MANA/)).toBeNull();
    expect(screen.queryByTestId("pay-with-mana")).toBeNull();
    expect(screen.queryByTestId("pay-with-mana-disabled")).toBeNull();
  });

  it("web2 with the relay off is shown no MANA, whatever it holds, and Credits still pay", async () => {
    renderCart({ session: "web2", lines: [{ offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Order" }] }, (d) => {
      HELD(d);
      d.services.gasless = false;
    });
    await waitFor(() => expect(screen.getByTestId("pay-with-credits")).toBeEnabled());
    expect(screen.queryByTestId("pay-with-mana")).toBeNull();
    expect(screen.queryByTestId("pay-with-mana-disabled")).toBeNull();
  });

  it("web2 with nothing to sign: the blocker asks to sign in again, with its button, never for a web3 wallet", async () => {
    const onSignIn = vi.fn();
    renderCart({ session: "web2", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }], noSigner: true }, (d) => {
      d.host.onSignIn = onSignIn;
    });
    const blockers = await screen.findByRole("list", { name: "Why you can't confirm yet" });
    await waitFor(() => expect(blockers.textContent).toContain("Your sign-in can't confirm purchases right now. Sign in again to continue."));
    expect(blockers.textContent).not.toMatch(/wallet/i);
    expect(confirmButton()).toBeDisabled();
    fireEvent.click(within(blockers.closest<HTMLElement>("[role=status]")!).getByRole("button", { name: "Sign in" }));
    expect(onSignIn).toHaveBeenCalledTimes(1);
    // It comes back to the cart as it is: no purchase starts by itself.
    expect(onSignIn).toHaveBeenCalledWith();
    expect(screen.getByRole("article", { name: "Rainbow Hat" })).toBeTruthy();
  });

  it.each([
    ["a wallet to connect again", { session: "web3", noSigner: true }],
    ["an email account that can sign", { session: "web2" }],
  ] as const)("%s is offered no Sign in", async (_who, who) => {
    renderCart({ session: who.session, noSigner: "noSigner" in who, lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }] });
    await waitFor(() => ("noSigner" in who ? expect(screen.getByText("Connect your wallet again to sign the purchase.")).toBeTruthy() : expect(confirmButton()).toBeEnabled()));
    expect(screen.queryByTestId("cart-sign-in-again")).toBeNull();
  });

  it("insufficient credits: upstream's checkout dialog with the shortfall, the cart's lines and the packs that close the gap", async () => {
    const { demo } = renderCart({ session: "web3", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat", quantity: 5 }], balanceCents: 30 });
    // As upstream: no inline shortfall; Checkout stays enabled and opens the dialog.
    await waitFor(() => expect(screen.getByTestId("pay-with-credits-topup")).toBeEnabled());
    expect(screen.queryByText(/57 Credits/)).toBeNull();
    expect(screen.queryByText(/doesn't cover the Credits part/)).toBeNull();
    await clickWhenEnabled(() => screen.getByTestId("pay-with-credits-topup"));
    const dialog = await screen.findByRole("dialog", { name: "Buy Items" });
    expect(within(dialog).getByRole("heading", { name: "Buy Items" })).toBeTruthy();
    expect(within(dialog).getByTestId("cart-checkout-balance")).toHaveTextContent("My Credits Balance:3");
    expect(within(dialog).getByTestId("cart-checkout-insufficient")).toHaveTextContent(/^Insufficient Funds\. You will need to buy 57 Credits to purchase these items\.$/);
    // The line, its units and what they cost: 5 at 12 Credits.
    // The name and its units on one line, the units kept whole when the name is cut.
    expect(within(within(dialog).getByTestId("dialog-lines")).getByText("Rainbow Hat").parentElement!.textContent).toBe("Rainbow Hat× 5");
    expect(within(dialog).getByTestId("dialog-lines")).toHaveTextContent("60");
    const packs = within(within(dialog).getByTestId("credit-packs")).getAllByRole("radio");
    expect(packs).toHaveLength(3);
    // jsdom's computation drops the space a browser keeps between the figure and its unit.
    [100, 260, 540].forEach((credits, i) => expect(packs[i]).toHaveAccessibleName(new RegExp(`^${credits}\\s*Credits$`)));
    expect(demo.cart.getSnapshot().lines[0]!.method).toBeNull();
    expect(dialog.textContent).not.toMatch(/MANA/);
    // Cancel closes it, and the cart is as it was.
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByTestId("cart-checkout")).toBeNull());
    expect(demo.cart.getSnapshot().lines).toHaveLength(1);
  });

  it("the top-up's way back is bound to the pack order it created: that order's grant returns to the cart, another's never", async () => {
    const { demo } = renderCart({ session: "web3", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat", quantity: 5 }], balanceCents: 30 });
    demo.services.openExternal = () => {};
    await clickWhenEnabled(() => screen.getByTestId("pay-with-credits-topup"));
    const dialog = await screen.findByTestId("cart-checkout");
    await act(async () => fireEvent.click(within(dialog).getByTestId("cart-checkout-topup")));
    await waitFor(() => expect(demo.shop.log.some((r) => r.name === "createPackOrder")).toBe(true));
    const order = `order-${(demo.shop.log.find((r) => r.name === "createPackOrder")!.body as { packId: string }).packId}`;
    const raw = sessionStorage.getItem("dcl-shop-topup-return:v1");
    expect(takeTopUpReturn(Date.now(), "order-other")).toBeNull();
    sessionStorage.setItem("dcl-shop-topup-return:v1", raw!);
    expect(takeTopUpReturn(Date.now(), order)).toMatchObject({ path: "/shop/cart", orderId: order });
  });

  it("a pack checkout that does not start says so and drops the cart's hand-off, so no later top-up pays this basket", async () => {
    renderCart({
      session: "web3",
      lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat", quantity: 5 }],
      balanceCents: 30,
      handlers: { createPackOrder: () => ({ status: 500, body: { error: "down" } }) },
    });
    await clickWhenEnabled(() => screen.getByTestId("pay-with-credits-topup"));
    const dialog = await screen.findByTestId("cart-checkout");
    await act(async () => fireEvent.click(within(dialog).getByTestId("cart-checkout-topup")));
    expect(await within(dialog).findByRole("alert")).toBeTruthy();
    expect(takePressedCart(BOOK.buyer)).toBeNull();
    expect(takeTopUpReturn()).toBeNull();
  });

  it("the packs dialog lists the lines the Credits pay: a bundle paid in MANA is not short of Credits", async () => {
    onTestFinished(marketplaceOn());
    renderCart({
      session: "web3",
      lines: [
        { offer: (s) => storeMint(s), name: "Rainbow Hat", quantity: 5 },
        BUNDLE_LINE,
      ],
      balanceCents: 30,
    });
    await clickWhenEnabled(() => screen.getByTestId("pay-with-credits-topup"));
    const dialog = await screen.findByTestId("cart-checkout", undefined, { timeout: 5000 });
    const lines = within(dialog).getByTestId("dialog-lines");
    expect(lines).toHaveTextContent("Rainbow Hat");
    expect(lines).not.toHaveTextContent("Party Bundle");
    expect(within(dialog).getByTestId("cart-checkout-insufficient")).toHaveTextContent("to purchase these items.");
  });

  it("in the app's web view, where Credits are not sold here, the dialog says where to get them", async () => {
    window.history.replaceState({}, "", "/?view=mobile-iap");
    resetIapModeCache();
    onTestFinished(() => {
      window.history.replaceState({}, "", "/");
      resetIapModeCache();
    });
    renderCart({ session: "web3", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }], balanceCents: 30 });
    await clickWhenEnabled(() => screen.getByTestId("pay-with-credits-topup"));
    const dialog = await screen.findByTestId("cart-checkout");
    expect(within(dialog).getByTestId("cart-checkout-insufficient")).toHaveTextContent("Get Credits in the Decentraland app, then come back to finish this purchase.");
    expect(within(dialog).queryByTestId("credit-packs")).toBeNull();
    expect(within(dialog).queryByRole("link", { name: "Learn More" })).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeTruthy();
  });

  it("a balance a few cents short says the whole Credits the buyer must add, rounded up", async () => {
    renderCart({ session: "web3", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }], balanceCents: 115 });
    await clickWhenEnabled(() => screen.getByTestId("pay-with-credits-topup"));
    expect(await screen.findByTestId("cart-checkout-insufficient")).toHaveTextContent("You will need to buy 1 Credits to purchase this item.");
  });

  it("wallet rejection: the group fails as cancelled, nothing is bought, and the checkout can resume", async () => {
    const { demo } = renderCart({ session: "web3", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }] });
    demo.wallet.next = "reject";
    await clickWhenEnabled(confirmButton);
    // Upstream's failure panel says why; closed, the cart's banner keeps the way to resume.
    const dialog = await screen.findByTestId("cart-checkout", undefined, { timeout: 5000 });
    expect(within(dialog).getByTestId("buy-error")).toHaveTextContent("We couldn't complete your purchase this time. The request was cancelled.");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByTestId("cart-checkout")).toBeNull());
    expect(demo.cart.getSnapshot().lines).toHaveLength(1);
    expect(drawn("A purchase from this cart didn't finish")).toEqual(["error", "status"]);
    expect(screen.getByTestId("cart-unfinished")).toHaveTextContent("The request was cancelled.");
    expect(demo.shop.log.some((r) => r.name === "cancelCreditAuthorizations")).toBe(true);
    await act(async () => fireEvent.click(screen.getByTestId("resume-checkout")));
    await screen.findByText("SUCCESS PAGE");
  });

  it("a revert (sold between review and settlement) fails the group without taking the line out", async () => {
    const { demo } = renderCart({ session: "web3", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }], confirm: "reverted" });
    await clickWhenEnabled(confirmButton);
    expect(within(await screen.findByTestId("cart-checkout", undefined, { timeout: 5000 })).getByTestId("buy-error")).toHaveTextContent(/The transaction failed on-chain/);
    expect(demo.cart.getSnapshot().lines).toHaveLength(1);
  });

  it("says that only the discount ended, in the failure panel and in the cart", async () => {
    const ENDED = "This discount has ended, so nothing was bought. Refresh the page to see the current price.";
    const manager = getCouponManagerForTrade(creatorTrade())!;
    const coupon = { id: "sale-1", signer: BOOK.creator, couponManager: manager, couponAddress: CREATOR_COUPON_ADDRESS, checks: creatorTrade().checks, discountType: 1, discount: 100_000, root: `0x${"00".repeat(32)}`, signature: `0x${"bb".repeat(65)}`, proof: [] } as unknown as ListingCoupon;
    const { demo } = renderCart({ session: "web3", lines: [{ offer: (s) => creatorOrder(s, "wearable", 100_000), listing: { tradeId: "trade-creator-1" }, name: "Rainbow Hat" }], resolvers: { coupon: async () => coupon } });
    demo.chain.signatures.push({ functionName: "cancelledSignatures", contract: manager, result: true });
    await clickWhenEnabled(confirmButton);
    const dialog = await screen.findByTestId("cart-checkout", undefined, { timeout: 5000 });
    expect(await within(dialog).findByTestId("buy-error", undefined, { timeout: 5000 })).toHaveTextContent(ENDED);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(await screen.findByTestId("cart-unfinished")).toHaveTextContent(ENDED);
    expect(demo.cart.getSnapshot().lines).toHaveLength(1);
    expect(demo.relay.posts).toHaveLength(0);
  });

  it("keeps the earlier text for a discount that ended once another item of the cart was bought", async () => {
    const GONE = "This item is no longer available, so nothing was bought.";
    const manager = getCouponManagerForTrade(creatorTrade())!;
    const coupon = { id: "sale-1", signer: BOOK.creator, couponManager: manager, couponAddress: CREATOR_COUPON_ADDRESS, checks: creatorTrade().checks, discountType: 1, discount: 100_000, root: `0x${"00".repeat(32)}`, signature: `0x${"bb".repeat(65)}`, proof: [] } as unknown as ListingCoupon;
    const { demo } = renderCart({
      session: "web3",
      lines: [
        { offer: (s) => storeMint(s), name: "Rainbow Hat" },
        { offer: (s) => creatorOrder(s, "wearable", 100_000), listing: { tradeId: "trade-creator-1" }, name: "Order" },
      ],
      resolvers: { coupon: async () => coupon },
    });
    demo.chain.signatures.push({ functionName: "cancelledSignatures", contract: manager, result: true });
    await clickWhenEnabled(confirmButton);
    const dialog = await screen.findByTestId("cart-checkout", undefined, { timeout: 5000 });
    expect(await within(dialog).findByTestId("buy-error", undefined, { timeout: 5000 })).toHaveTextContent(GONE);
    expect(demo.cart.getSnapshot().lines.map((l) => l.display.name)).toEqual(["Order"]);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    const notice = await screen.findByTestId("cart-unfinished");
    expect(notice).toHaveTextContent(GONE);
    expect(notice).toHaveTextContent(/Another payment went through/);
    expect(notice).not.toHaveTextContent("This discount has ended");
  });

  it("the failure panel's Try again runs again only what didn't complete", async () => {
    const { demo } = renderCart({ session: "web3", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }] });
    demo.wallet.next = "reject";
    await clickWhenEnabled(confirmButton);
    const dialog = await screen.findByTestId("cart-checkout", undefined, { timeout: 5000 });
    await within(dialog).findByTestId("buy-error", undefined, { timeout: 5000 });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Try again" })));
    await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
  });

  it("Try again on a run that half completed sends only what failed: the item already bought is not bought twice", async () => {
    const { demo } = renderCart({
      session: "web3",
      lines: [
        { offer: (s) => storeMint(s), name: "Rainbow Hat" },
        { offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Order" },
      ],
    });
    // One signature declined: one group fails, the other completes.
    demo.wallet.next = "reject";
    await clickWhenEnabled(confirmButton);
    const dialog = await screen.findByTestId("cart-checkout", undefined, { timeout: 5000 });
    await within(dialog).findByTestId("buy-error", undefined, { timeout: 5000 });
    const sentBefore = demo.relay.posts.length + demo.wallet.sent.length;
    expect(sentBefore).toBe(1);
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Try again" })));
    await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
    // One more purchase sent, for the group that failed; the completed one was not sent again.
    expect(demo.relay.posts.length + demo.wallet.sent.length).toBe(sentBefore + 1);
  });

  it("a failure while something else holds the cart offers no Try again that would do nothing", async () => {
    const { demo } = renderCart({ session: "web3", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }] });
    demo.wallet.next = "reject";
    await clickWhenEnabled(confirmButton);
    const dialog = await screen.findByTestId("cart-checkout", undefined, { timeout: 5000 });
    await within(dialog).findByTestId("buy-error", undefined, { timeout: 5000 });
    // The wallet moves to another account: nothing can run again until that is sorted out.
    act(() => demo.wallet.emit("accountsChanged", [BOOK.reseller]));
    await waitFor(() => expect(within(screen.getByTestId("cart-checkout")).queryByRole("button", { name: "Try again" })).toBeNull());
    expect(within(screen.getByTestId("cart-checkout")).getByRole("button", { name: "Cancel" })).toBeTruthy();
  });

  it("closed, the cart's dialog gives focus back to the Checkout that opened it", async () => {
    renderCart({ session: "web3", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat", quantity: 5 }], balanceCents: 30 });
    // Once the cart is first priced, the wallet's account and chain price it again (wallet.revision), and Checkout is
    // disabled until that check returns: waiting only for an enabled Checkout can press it disabled, and nothing opens.
    await walletSettled();
    await waitFor(() => expect(screen.getByTestId("pay-with-credits-topup")).toBeEnabled());
    const checkout = screen.getByTestId("pay-with-credits-topup");
    checkout.focus();
    fireEvent.click(checkout);
    const dialog = await screen.findByTestId("cart-checkout");
    expect(document.activeElement).toBe(dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByTestId("cart-checkout")).toBeNull());
    expect(document.activeElement).toBe(screen.getByTestId("pay-with-credits-topup"));
  });

  it("while the purchase runs the dialog says so and cannot be closed; it goes when the purchase ends", async () => {
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    renderCart({
      session: "web3",
      lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }],
      // The Credits are reserved only once released: the purchase is held running until then.
      handlers: { authorizeCreditBatch: async ({ body }) => (await gate, batchAuthorization((body as { items: { usdPriceCents: number }[] }).items)) },
    });
    await clickWhenEnabled(confirmButton);
    const dialog = await screen.findByTestId("cart-checkout");
    expect(within(dialog).getByRole("heading", { name: "Buy Items" })).toBeTruthy();
    expect(dialog).toHaveTextContent("Preparing your purchase…");
    // Read out through the shell's status region, once: the bar names itself but is no live region.
    await waitFor(() => expect(within(dialog).getByTestId("cart-checkout-status")).toHaveTextContent("Preparing your purchase…"));
    expect(within(dialog).getAllByText("Preparing your purchase…")).toHaveLength(2);
    expect(within(dialog).queryByRole("button", { name: "Close" })).toBeNull();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.getByTestId("cart-checkout")).toBeTruthy();
    // Leaving the page now makes the browser ask first; once the purchase is done it lets go.
    expect(leaving()).toBe(true);
    await act(async () => release());
    await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
    // It ends in an effect, which runs just after the page is drawn.
    await waitFor(() => expect(leaving()).toBe(false));
  });

  it("process death: a reloaded cart finds its pending group, watches it, and a late receipt completes it", async () => {
    const hash = `0x${"e".repeat(64)}`;
    let clock = 0;
    let gaveUp!: () => void;
    const watchGaveUp = new Promise<void>((resolve) => (gaveUp = resolve));
    const wait = {
      timeoutMs: 40,
      pollMs: 10,
      now: () => {
        if (clock >= 40) gaveUp();
        return clock;
      },
      sleep: async (ms: number) => {
        clock += ms;
      },
    };
    const { demo } = renderCart({
      session: "web3",
      lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }],
      checkout: (lines, cart) => {
        const offer = storeMint({ kind: "web3", wallet: BOOK.buyer });
        const part = partitionCart([{ line: cart.getSnapshot().lines[0]!, offer }], { kind: "web3", wallet: BOOK.buyer });
        const state = newCheckout(BOOK.buyer, part.groups, Date.now(), "reloaded");
        state.groups[0] = { ...state.groups[0]!, status: "pending", txHash: hash, creditIds: ["0xabc"], attempts: 1 };
        void lines;
        return state;
      },
    }, (d) => {
      d.services.wait = wait;
    });
    expect(screen.getByText("A purchase from this cart is still being confirmed")).toBeTruthy();
    await act(() => watchGaveUp);
    // There is nothing to do but wait: the notice doesn't warn, and links the transaction.
    expect(drawn("A purchase from this cart is still being confirmed")).toEqual(["info", "status"]);
    expect(screen.getByTestId("cart-unfinished")).toHaveTextContent("Waiting for the network to confirm it. This can take a few minutes. View transaction");
    expect(screen.getByRole("link", { name: "View transaction (opens in a new tab)" })).toHaveAttribute("href", expect.stringContaining(hash));
    expect(demo.cart.getSnapshot().checkout!.groups[0]!.status).toBe("pending");
    expect(screen.queryByRole("button", { name: "Dismiss" }), "a broadcast group can never be discarded").toBeNull();
    demo.chain.receipts.set(hash, "success");
    await act(async () => fireEvent.click(screen.getByTestId("resume-checkout")));
    await waitFor(() => expect(demo.cart.getSnapshot().lines).toHaveLength(0));
    expect(demo.relay.posts).toHaveLength(0);
  });

  it("web2: CHECK AGAIN removes a confirmed sale's lines even when the sale no longer prices (its listing gone)", async () => {
    const hash = `0x${"f".repeat(64)}`;
    let clock = 0;
    let gaveUp!: () => void;
    const watchGaveUp = new Promise<void>((resolve) => (gaveUp = resolve));
    const wait = {
      timeoutMs: 40,
      pollMs: 10,
      now: () => {
        if (clock >= 40) gaveUp();
        return clock;
      },
      sleep: async (ms: number) => {
        clock += ms;
      },
    };
    const own = creatorTrade().sent[0]!;
    const whole = creatorTrade({ id: "trade-bundle-1", sent: [own, { ...own, itemId: "8" }] });
    const session = { kind: "web2", account: BOOK.buyer } as const;
    const { demo } = renderCart(
      {
        session: "web2",
        lines: [
          { offer: (s) => bundleOrder(s), listing: { tradeId: "trade-bundle-1" }, name: "Bundle", method: "mana" },
          { offer: (s) => storeMint(s), name: "Hat", method: "credits" },
        ],
        resolvers: { trade: async () => whole },
        // the bundle's listing reads as gone now (its own sale took it), so its group no longer prices
        offers: "sold",
        // the bundle's MANA sale was relayed and isn't mined yet; the Credits mint is still to pay
        checkout: (_lines, cart) => {
          const [bundle, hat] = cart.getSnapshot().lines as [CartLine, CartLine];
          const part = partitionCart([{ line: bundle, offer: bundleOrder(session) }, { line: hat, offer: storeMint(session) }], session, { manaBalance: 10n ** 21n as never });
          const state = newCheckout(BOOK.buyer, part.groups, Date.now(), "earlier");
          const b = state.groups.findIndex((g) => g.key.call.kind === "accept");
          state.groups[b] = { ...state.groups[b]!, status: "pending", txHash: hash, attempts: 1 };
          return state;
        },
      },
      (d) => {
        d.services.wait = wait;
      },
    );
    await act(() => watchGaveUp);
    demo.chain.receipts.set(hash, "success");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check again" })));
    // the bundle is bought: out of the cart, so nothing can buy it again; the mint stays to pay
    await waitFor(() => expect(demo.cart.getSnapshot().lines.map((l) => l.display.name)).toEqual(["Hat"]));
  });

  it("web2: RESUME removes the lines of a sale it watched to confirmation, though that sale no longer prices", async () => {
    const hash = `0x${"d".repeat(64)}`;
    let clock = 0;
    let gaveUp!: () => void;
    const watchGaveUp = new Promise<void>((resolve) => (gaveUp = resolve));
    const wait = {
      timeoutMs: 40,
      pollMs: 10,
      now: () => {
        if (clock >= 40) gaveUp();
        return clock;
      },
      sleep: async (ms: number) => {
        clock += ms;
      },
    };
    const own = creatorTrade().sent[0]!;
    const whole = creatorTrade({ id: "trade-bundle-1", sent: [own, { ...own, itemId: "8" }] });
    const session = { kind: "web2", account: BOOK.buyer } as const;
    const { demo } = renderCart(
      {
        session: "web2",
        lines: [
          { offer: (s) => bundleOrder(s), listing: { tradeId: "trade-bundle-1" }, name: "Bundle", method: "mana" },
          { offer: (s) => storeMint(s), name: "Hat", method: "credits" },
        ],
        resolvers: { trade: async () => whole },
        // the bundle's listing reads as gone now (its own sale took it), so its group no longer prices
        offers: "sold",
        // the bundle's MANA sale was relayed and isn't mined yet; the Credits mint is still to pay
        checkout: (_lines, cart) => {
          const [bundle, hat] = cart.getSnapshot().lines as [CartLine, CartLine];
          const part = partitionCart([{ line: bundle, offer: bundleOrder(session) }, { line: hat, offer: storeMint(session) }], session, { manaBalance: 10n ** 21n as never });
          const state = newCheckout(BOOK.buyer, part.groups, Date.now(), "earlier");
          const b = state.groups.findIndex((g) => g.key.call.kind === "accept");
          state.groups[b] = { ...state.groups[b]!, status: "pending", txHash: hash, attempts: 1 };
          return state;
        },
      },
      (d) => {
        d.services.wait = wait;
      },
    );
    await act(() => watchGaveUp);
    demo.chain.receipts.set(hash, "success");
    // the resume watches the bundle's sale to its end
    await clickWhenEnabled(() => screen.getByTestId("resume-checkout"));
    await waitFor(() => expect(demo.cart.getSnapshot().checkout?.groups.find((g) => g.key.call.kind === "accept")?.status).toBe("confirmed"), { timeout: 8000 });
    // the watched bundle's line goes, so nothing can buy it again once the checkout ends; the mint stays
    await waitFor(() => expect(demo.cart.getSnapshot().lines.map((l) => l.display.name)).toEqual(["Hat"]), { timeout: 8000 });
  }, 20_000);

  it("a sale the cart's watcher sees confirmed, with nothing running, ends the checkout with its receipt", async () => {
    const hash = `0x${"c".repeat(64)}`;
    const session = { kind: "web3", wallet: BOOK.buyer } as const;
    const demo = createDemo({
      session: "web3",
      lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }],
      checkout: (_lines, cart) => {
        const [hat] = cart.getSnapshot().lines as [CartLine];
        const part = partitionCart([{ line: hat, offer: storeMint(session) }], session);
        const state = newCheckout(BOOK.buyer, part.groups, Date.now(), "earlier");
        state.groups[0] = { ...state.groups[0]!, status: "pending", txHash: hash, attempts: 1 };
        return state;
      },
    });
    // mined while the page was away: the watcher started on load confirms it
    demo.chain.receipts.set(hash, "success");
    const onComplete = vi.fn();
    renderHook(() => useCheckout({ onComplete }), { wrapper: ({ children }) => <DemoShell demo={demo}>{children}</DemoShell> });
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    const [purchased, , groups] = onComplete.mock.calls[0]!;
    expect(purchased.map((p: { name: string }) => p.name)).toEqual(["Rainbow Hat"]);
    expect(groups.map((g: { key: { call: { kind: string } } }) => g.key.call.kind)).toEqual(["storeBuy"]);
    expect(demo.cart.getSnapshot().lines).toEqual([]);
    expect(demo.cart.getSnapshot().checkout).toBeNull();
  });

  describe("a checkout with one group confirmed and another failed, the confirmed lines still in the cart", () => {
    const session = { kind: "web3", wallet: BOOK.buyer } as const;
    const scenario = (): DemoScenario => ({
      session: "web3",
      lines: [
        { offer: (s) => storeMint(s), name: "Rainbow Hat" },
        { offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Order" },
      ],
      // the order's MANA sale confirmed; the hat's Credits failed before anything went out; a reload between the
      // order's confirmation and the end of the run kept the order's line in the cart
      checkout: (_lines, cart) => {
        const [hat, order] = cart.getSnapshot().lines as [CartLine, CartLine];
        const part = partitionCart([{ line: hat, offer: storeMint(session) }, { line: order, offer: creatorOrder(session) }], session);
        const state = newCheckout(BOOK.buyer, part.groups, Date.now(), "earlier");
        const a = state.groups.findIndex((g) => g.key.call.kind === "accept");
        const b = state.groups.findIndex((g) => g.key.call.kind === "storeBuy");
        state.groups[a] = { ...state.groups[a]!, status: "confirmed", txHash: `0x${"a".repeat(64)}`, attempts: 1 };
        state.groups[b] = { ...state.groups[b]!, status: "failed", failure: { kind: "rejected", message: "declined" } as never, attempts: 1 };
        return state;
      },
    });
    const names = (demo: { cart: { getSnapshot(): { lines: CartLine[] } } }) => demo.cart.getSnapshot().lines.map((l) => l.display.name);

    it("buying the rest ends the checkout with the confirmed group's lines gone and receipted, never bought again", async () => {
      const { demo } = renderCart(scenario());
      await clickWhenEnabled(confirmButton);
      await waitFor(() => expect(demo.cart.getSnapshot().checkout).toBeNull(), { timeout: 8000 });
      expect(names(demo)).toEqual([]);
      // the order was not sent again: only the hat's Credits ran
      expect(demo.relay.posts.filter((p) => JSON.stringify(p).toLowerCase().includes("accept"))).toHaveLength(0);
      // the receipt names both: the order confirmed in the earlier run, and the hat bought now
      expect(loadReceipt()?.items.map((i) => i.name).sort()).toEqual(["Order", "Rainbow Hat"]);
    }, 20_000);

    it("Dismiss takes the confirmed group's lines out with the record, so they can't be bought again", async () => {
      const { demo } = renderCart(scenario());
      await clickWhenEnabled(() => screen.getByRole("button", { name: "Dismiss" }));
      await waitFor(() => expect(demo.cart.getSnapshot().checkout).toBeNull());
      expect(names(demo)).toEqual(["Rainbow Hat"]);
    });
  });

  it("CHECK AGAIN only checks: a payment held behind one in flight starts on the buyer's own Resume, not on the check", async () => {
    const hash = `0x${"e".repeat(64)}`;
    let clock = 0;
    let gaveUp!: () => void;
    const watchGaveUp = new Promise<void>((resolve) => (gaveUp = resolve));
    const wait = {
      timeoutMs: 40,
      pollMs: 10,
      now: () => {
        if (clock >= 40) gaveUp();
        return clock;
      },
      sleep: async (ms: number) => {
        clock += ms;
      },
    };
    const session = { kind: "web3" as const, wallet: BOOK.buyer };
    const { demo } = renderCart(
      {
        session: "web3",
        lines: [
          { offer: (s) => storeMint(s), name: "Rainbow Hat" },
          { offer: (s) => creatorOrder(s), listing: { tradeId: "trade-creator-1" }, name: "Order" },
        ],
        // A (the store's mint) was relayed and isn't mined yet; B (the creator's order) waited on it.
        checkout: (_lines, cart) => {
          const [hat, order] = cart.getSnapshot().lines as [CartLine, CartLine];
          const part = partitionCart([{ line: hat, offer: storeMint(session) }, { line: order, offer: creatorOrder(session) }], session);
          const state = newCheckout(BOOK.buyer, part.groups, Date.now(), "earlier");
          const a = state.groups.findIndex((g) => g.key.call.kind === "storeBuy");
          state.groups[a] = { ...state.groups[a]!, status: "pending", txHash: hash, creditIds: ["0xabc"], attempts: 1 };
          return state;
        },
      },
      (d) => {
        d.services.wait = wait;
      },
    );
    const statusOf = (call: string) => demo.cart.getSnapshot().checkout!.groups.find((g) => g.key.call.kind === call)!.status;
    expect(screen.getByText("A purchase from this cart is still being confirmed")).toBeTruthy();
    await act(() => watchGaveUp);
    expect(statusOf("storeBuy")).toBe("pending");
    // A's receipt lands just before the buyer checks again.
    demo.chain.receipts.set(hash, "success");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Check again" })));
    await waitFor(() => expect(statusOf("storeBuy")).toBe("confirmed"));
    await act(async () => {});
    // The check confirmed A and started nothing: B is still idle, with no credit and no signature for it.
    expect(statusOf("accept")).toBe("idle");
    expect(demo.shop.log.some((r) => r.name === "authorizeCreditBatch")).toBe(false);
    expect(demo.relay.posts).toHaveLength(0);
    // B starts from the buyer's own Resume.
    await clickWhenEnabled(() => screen.getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(demo.shop.log.filter((r) => r.name === "authorizeCreditBatch")).toHaveLength(1), { timeout: 5000 });
  });

  function seeded(status: "failed" | "authorizing", creditIds: string[] = []): DemoScenario["checkout"] {
    return (_lines, cart) => {
      const offer = storeMint({ kind: "web3", wallet: BOOK.buyer });
      const part = partitionCart([{ line: cart.getSnapshot().lines[0]!, offer }], { kind: "web3", wallet: BOOK.buyer });
      const state = newCheckout(BOOK.buyer, part.groups, Date.now(), "earlier");
      state.groups[0] = {
        ...state.groups[0]!,
        status,
        creditIds,
        attempts: 1,
        failure: status === "failed" ? { kind: "rejected", message: "The request was cancelled." } : null,
      };
      return state;
    };
  }

  it("resume runs no group at a price the buyer has not accepted", async () => {
    const { demo } = renderCart({ session: "web3", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }], offers: "repriced", checkout: seeded("failed") });
    await walletSettled();
    await screen.findByText("Something changed since you added it");
    expect(drawn("Something changed since you added it")).toEqual(["warning", "status"]);
    expect(screen.getByTestId("resume-checkout")).toBeDisabled();
    await act(async () => fireEvent.click(screen.getByTestId("resume-checkout")));
    expect(demo.shop.log.some((r) => r.name === "authorizeCreditBatch")).toBe(false);
    fireEvent.click(await screen.findByRole("button", { name: "Accept the changes" }));
    await clickWhenEnabled(() => screen.getByTestId("resume-checkout"));
    await screen.findByText("SUCCESS PAGE", {}, { timeout: 5000 });
    const auth = demo.shop.log.find((r) => r.name === "authorizeCreditBatch")!;
    expect((auth.body as { items: { usdPriceCents: number }[] }).items[0]!.usdPriceCents).toBe(135);
  });

  it("resume is refused while the wallet is on another account than the signed session", async () => {
    const { demo } = renderCart({ session: "web3", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }], walletAccount: BOOK.reseller, checkout: seeded("failed") });
    await screen.findByText("Your wallet switched accounts");
    expect(drawn("Your wallet switched accounts")).toEqual(["warning", "alert"]);
    expect(screen.getByText(/^You're signed in as/)).toHaveTextContent(`You're signed in as ${shortAddress(BOOK.buyer)}, but your wallet is on ${shortAddress(BOOK.reseller)}.`);
    expect(screen.getByTestId("resume-checkout")).toBeDisabled();
    await act(async () => fireEvent.click(screen.getByTestId("resume-checkout")));
    expect(demo.shop.log.some((r) => r.name === "authorizeCreditBatch")).toBe(false);
    expect(demo.relay.posts).toHaveLength(0);
  });

  it("asks one nobody knows how it signed in to sign in again, and says nothing of the wallet here, which isn't its own", async () => {
    const signIn = vi.fn();
    renderCart({ session: "web3", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }], walletAccount: BOOK.reseller }, (d) => void Object.assign(d.host, { web3Usable: false, onSignIn: signIn }));
    await screen.findByText("Sign in again to continue");
    expect(drawn("Sign in again to continue")).toEqual(["warning", "alert"]);
    expect(document.body).not.toHaveTextContent(/your wallet|this wallet/i);
    fireEvent.click(within(screen.getByText("Sign in again to continue").closest<HTMLElement>("[role=alert]")!).getByRole("button", { name: "Sign in" }));
    expect(signIn).toHaveBeenCalledOnce();
  });

  it("Dismiss gives back a credit left authorizing, without saying it comes back: another tab may still sign it", async () => {
    const ended = vi.fn();
    onTestFinished(subscribeEndedCredits(ended));
    const { demo } = renderCart({ session: "web3", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }], checkout: seeded("authorizing", ["0xold"]) });
    await clickWhenEnabled(() => screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(demo.cart.getSnapshot().checkout).toBeNull());
    expect(demo.shop.log.filter((l) => l.name === "cancelCreditAuthorizations")).toHaveLength(1);
    expect(ended).not.toHaveBeenCalled();
  });

  it("confirming over a group left authorizing cancels its reserved credit before authorizing a new one", async () => {
    const { demo } = renderCart({ session: "web3", lines: [{ offer: (s) => storeMint(s), name: "Rainbow Hat" }], checkout: seeded("authorizing", ["0xold"]) });
    await clickWhenEnabled(confirmButton);
    await screen.findByText("SUCCESS PAGE", {}, { timeout: 5000 });
    const names = demo.shop.log.map((r) => r.name);
    const cancel = demo.shop.log.find((r) => r.name === "cancelCreditAuthorizations");
    expect((cancel?.body as { salts: string[] } | undefined)?.salts).toEqual(["0xold"]);
    expect(names.indexOf("cancelCreditAuthorizations")).toBeLessThan(names.indexOf("authorizeCreditBatch"));
  });

  it("account change mid-flow: a wallet on another account blocks confirming until it is resolved", async () => {
    renderCart({ session: "web3", lines: MIXED, walletAccount: BOOK.reseller });
    await screen.findByText("Your wallet switched accounts");
    expect(confirmButton()).toBeDisabled();
  });

  it.each<[string, DemoScenario["session"], boolean]>([
    ["with a browser wallet", "web3", true],
    ["with an email account", "web2", true],
    ["with the Marketplace off", "web3", false],
  ])("an item on Ethereum saved in the cart before is never priced there, %s: it says so, and is in the way until removed", async (_how, session, marketplace) => {
    if (marketplace) onTestFinished(marketplaceOn());
    const quoted: string[] = [];
    renderCart({ session, lines: [HAT_LINE, ETHEREUM_LINE] }, (d) => {
      const read = d.services.fetchOffers!;
      d.services.fetchOffers = (lines, signal) => {
        quoted.push(...lines.map((l) => l.display.name));
        return read(lines, signal);
      };
    });
    const item = screen.getByRole("article", { name: "First Edition Hat" });
    expect(item).toHaveTextContent(NOT_SOLD);
    expect(within(item).queryByRole("link", { name: "Go to its page" })).toBeNull();
    expect(item).not.toHaveTextContent(/MANA|wallet|Checking/);
    expect(await screen.findByRole("list", { name: "Why you can't confirm yet" })).toHaveTextContent("Some items can't be bought in the Shop. See the note on each item.");
    expect(confirmButton()).toBeDisabled();
    fireEvent.click(within(item).getByRole("button", { name: /remove/i }));
    await waitFor(() => expect(confirmButton()).toBeEnabled());
    expect(quoted.length).toBeGreaterThan(0);
    expect(quoted).not.toContain("First Edition Hat");
    await walletSettled();
  });

  it.each<[DemoScenario["session"], boolean]>([
    ["web2", false],
    ["signedOut", true],
  ])("a cart with nothing but such an item gives one reason not to check out (%s)", async (session, gone) => {
    onTestFinished(marketplaceOn());
    renderCart({ session, lines: [ETHEREUM_LINE] });
    const reasons = () => [screen.queryByText("Some items can't be bought in the Shop. See the note on each item."), screen.queryByText(/None of these items are available anymore/)].map((r) => !!r);
    await waitFor(() => expect(reasons()).toEqual([!gone, gone]));
    expect(screen.getByRole("article", { name: "First Edition Hat" })).toHaveTextContent(NOT_SOLD);
    await walletSettled();
  });

  it.each<[DemoScenario["session"], string]>([
    ["web2", "Your balance doesn't cover it."],
    ["signedOut", "You need MANA on Polygon to pay for it."],
  ])("a bundle says what a buyer without MANA lacks, never a web3 wallet (%s)", async (session, lack) => {
    onTestFinished(marketplaceOn());
    renderCart({ session, lines: [BUNDLE_LINE] });
    const note = await screen.findByTestId("cart-line-payment");
    await waitFor(() => expect(note).toHaveTextContent(lack));
    expect(note).toHaveAttribute("data-tone", "warning");
    expect(document.body).not.toHaveTextContent(/web3 wallet/i);
    await walletSettled();
  });
});

describe("an email account's cart, signed through its in-app wallet only against what the buyer confirmed", () => {
  // The in-app wallet signs through its bound entry, which refuses any purchase call the confirmed lines don't hold. So a
  // purchase that completes here was held to the intent Confirm or Resume built, and one built from the wrong groups,
  // or none, would sign nothing.
  const bind = (d: ReturnType<typeof createDemo>) => {
    const signBound = vi.fn(async () => `0x${"11".repeat(64)}1b`);
    d.host.provider = () => d.wallet;
    registerBoundSigner(d.wallet, signBound);
    return signBound;
  };
  const purchaseSignedByWallet = (d: ReturnType<typeof createDemo>) => d.wallet.requests.some((r) => r.method === "eth_signTypedData_v4");

  it("Confirm: the cart's lines, signed through the bound entry", async () => {
    let signBound = vi.fn();
    const { demo } = renderCart({ session: "web2", lines: [MIXED[0]!] }, (d) => (signBound = bind(d)));
    await clickWhenEnabled(confirmButton);
    await screen.findByText("SUCCESS PAGE", undefined, { timeout: 5000 });
    expect(signBound).toHaveBeenCalledTimes(1);
    expect(purchaseSignedByWallet(demo)).toBe(false);
    expect(demo.relay.posts).toHaveLength(1);
  });

  for (const session of ["web3", "web2"] as const) {
    it(`a mint re-priced since the review, paid with Credits, stops at settlement before any wallet is asked (${session})`, async () => {
      // The store asks 2.4 MANA for the Hat its Credits offer was quoted at 2.3 MANA for.
      const store = vi.fn(async () => ({ priceWei: (2_400n * 10n ** 15n).toString(), available: 10 }));
      let signBound = vi.fn();
      const { demo } = renderCart({ session, lines: [MIXED[0]!], resolvers: { store } }, (d) => {
        if (session === "web2") signBound = bind(d);
      });
      await clickWhenEnabled(confirmButton);
      await waitFor(() => expect(store).toHaveBeenCalled());
      await waitFor(() => expect(confirmButton()).toBeEnabled());
      expect(demo.shop.log.some((r) => r.name === "authorizeCreditBatch")).toBe(false);
      expect(signBound).not.toHaveBeenCalled();
      expect(purchaseSignedByWallet(demo)).toBe(false);
      expect(demo.relay.posts).toHaveLength(0);
    });
  }

  it("Resume: the interrupted checkout's own groups, which a fresh confirmation could not pay", async () => {
    const session = { kind: "web2", account: BOOK.buyer } as const;
    const demo = createDemo({
      session: "web2",
      lines: [
        { offer: (s) => storeMint(s, "wearable", 7n), name: "Hat 7", method: "mana" },
        { offer: (s) => storeMint(s, "wearable", 8n), name: "Hat 8", method: "mana" },
      ],
      checkout: (_lines, cart) => {
        const [seven] = cart.getSnapshot().lines as [CartLine];
        const part = partitionCart([{ line: seven, offer: storeMint(session, "wearable", 7n) }], session, { manaBalance: 10n ** 21n as never });
        return newCheckout(BOOK.buyer, part.groups, Date.now(), "interrupted");
      },
    });
    // 2.3 MANA covers mint 7 alone: the cart's two mints can't be confirmed, and the interrupted one can be resumed.
    demo.chain.manaBalances.set(`137:${BOOK.buyer.toLowerCase()}`, 23n * 10n ** 17n);
    const signBound = bind(demo);
    render(<DemoShell demo={demo}><CartPage /></DemoShell>);
    await clickWhenEnabled(() => screen.getByRole("button", { name: "Resume" }));
    const approve = await screen.findByTestId("authorize-step-action", undefined, { timeout: 5000 }).catch(() => null);
    if (approve) await act(async () => fireEvent.click(approve));
    await waitFor(() => expect(demo.cart.getSnapshot().lines.map((l) => l.display.name)).toEqual(["Hat 8"]), { timeout: 8000 });
    expect(signBound).toHaveBeenCalledTimes(1);
  }, 20_000);
});
