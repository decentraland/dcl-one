// from: shop@3a322cf9:app/src/components/BuyModal/BuyModal.tsx (the phases, the copy, AssetRow, buyCreditsAndItem's hand-off,
//       the resume), app/src/components/CreditPackPicker/CreditPackPicker.tsx, app/src/components/Icons/{CloseIcon,
//       WarningTriangleIcon,SuccessCheckIcon}.tsx, app/src/intl/en.json (buyModal, cartCheckout)
// Buy now on the detail page, signed in: upstream's dialog over the page instead of a payment choice on it. It is the
// cart's own checkout (useCheckout: review, rails, approvals, the executor) run over a cart of its own holding this one
// line, so the purchase is priced, approved and settled exactly as the cart would, without touching the buyer's cart.
// That cart lives in this tab's session storage, one per account and item, and outlives the dialog: a purchase still
// being settled when the dialog closes or the page reloads is still there, watched and unrepeatable, when Buy now opens
// again. What the dialog adds is upstream's screens:
//   - loading while the line is priced and the balance read;
//   - "Buy Credits and Item" when the Credits do not cover it and no MANA can: the shortfall, the item, the packs that
//     finish the purchase and the Stripe hand-off. Back from it with the record of what the buyer confirmed
//     (credits/returns.ts), the dialog finishes on its own, for the same account, at that price or less;
//   - "Buy Item" when the Credits cover it; a buyer holding MANA chooses how to pay first;
//   - "Buy Item" with the price in MANA for a resale, which nothing else pays: no Credits, no packs and nothing to choose;
//   - the approval a self-custody wallet grants, the progress, a purchase still being confirmed, "Purchase complete!"
//     and the error.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";

import { groupSent } from "@shop/cart/machine";
import { removeSentToken } from "@shop/cart/sentToken";
import { cartLineId, type CartAddInput, type CartStorage, type CartStore } from "@shop/cart/store";
import { createCartStore, noteSpent, useShopWallet } from "@dcl/one-ui/apps/shop/wallet-account";
import {
  CompleteBody,
  DialogAsset,
  DialogBody,
  DialogButton,
  DialogCtas,
  DialogLinkButton,
  DialogShell,
  DialogTextButton,
  DialogWarning,
  ManaShortWarning,
  ErrorBody,
  LoadingBody,
  NoFundsBody,
  PendingBody,
  ProcessingBody,
  useLeaveHold,
  type DialogBalance,
} from "../../checkout/components/CheckoutDialog";
import { FeeChoiceBody } from "../../checkout/feeChoice";
import { CreditsOnHoldNotice, CreditsOnHoldText } from "../../checkout/components/CreditsOnHold";
import { useReturningCredits } from "../../credits/hooks";
import { authorizationOf, paymentSent, PurchaseStepsBody, stepsTitle, usePurchaseSteps } from "../../checkout/components/PurchaseSteps";
import { EnsureQueryClient, ShopServicesProvider, useShopServices } from "../../checkout/services";
import { useReviewAttempts } from "@dcl/one-ui/apps/shop/checkout/useReviewAttempts";
import { mayStillBuy, stoppedText } from "../../checkout/stoppedText";
import { useCheckout, type Blocker, type BlockerKind, type PurchasedLine } from "../../checkout/useCheckout";
import { buyNowNamespace } from "@shop/checkout/persistenceKeys";
import { useQueryClient } from "@tanstack/react-query";
import { manaNetworkOf } from "../../market/components/kit";
import { readBoughtToken } from "../../market/lib/arrivals";
import { confirmBought, copiesInMyItems, followSent, inMyItems, startBuying, stopBuying, usePurchases } from "../../market/lib/confirmed-sales";
import { CHECKING_SELLER, SELLER_STOP, useSellerPermission } from "../../market/purchase/useSellerPermission";
import { unanswered, UNANSWERED_TEXT } from "../../checkout/unanswered";
import { readSellerPermission } from "@dcl/one-ui/apps/shop/checkout/lib/sellerPermission";
import { GONE_AFTER_TRY, heldByBuyer, listedTokens } from "@dcl/one-ui/apps/shop/checkout/purchase/sellerCheck";
import { isIapMode } from "@dcl/one-ui/apps/shop/iap";
import { bindBuyNowTopUp, dropBuyNowTopUp, stashBuyNowTopUp, type BuyNowReturn } from "../../credits/returns";
import { Alert, GeneralVerified, JumpInCTA, ShopManaText } from "@dcl/one-ui";
import { chainLabel } from "@shop/model/chain";
import { creditsCeil, creditsFloor, manaWei, ZERO_CENTS, ZERO_MANA } from "@shop/model/money";
import type { CartLineDisplay } from "@shop/model/purchase";
import { belowRelayMinimum, manaChainOf } from "@shop/payment/rule";
import { SHOP_BASE } from "@shop/route-aliases";
import { purchaseStopped } from "../reportedToken";
import { backpackDeepLink, jumpUrl } from "../lib/jump";
import styles from "./BuyModal.module.css";
import { splitAuthorization, useCombinedBuy } from "./CombinedBuy";
import PaymentMethodStep, { type StepRail, type StepRails } from "./PaymentMethodStep";
import { funnelLineOf, reportPayWithManaClicked, useBuyWindowOpened } from "../../market/lib/funnelEvents";

const TEXT = {
  titleBuy: "Buy Item",
  titleNoFunds: "Buy Item",
  titleComplete: "Purchase complete!",
  titleError: "Oops! Something went wrong",
  close: "Close",
  cancel: "Cancel",
  buy: "Buy",
  tryAgain: "Try again",
  completing: "Completing transaction...",
  completingResume: "Completing Purchase…",
  stillConfirming: "Your purchase is still being confirmed. It can take a few minutes; nothing is charged twice.",
  checkAgain: "Check again",
  connectWallet: "Connect wallet",
  signIn: "Sign in",
  switchAccount: "Sign in with this wallet",
  unbuyable: "This item can't be bought as it is right now.",
  success: "Your purchase was successful! You can find it in My Items.",
  /** A copy bought from its owner whose transaction isn't known here: My items has it once the server does. */
  successAlone: "Your purchase was successful!",
  continueShopping: "Continue shopping",
  tryInWorld: "Try in world",
  goToBackpack: "Go to backpack",
  outage: "Prices can't be checked right now. Try again in a moment.",
  gone: "This item is no longer available.",
  itemFallback: "Item",
  priceChanged: "The price for this item changed while you were here. Check the new amount and confirm to continue.",
  quoting: "Checking prices and availability…",
} as const;

/** How long the page's offer stands on screen with Buy waiting before the dialog says it is still checking. */
const SLOW_QUOTE_MS = 1_500;

/**
 * The checkout's reasons Buy waits that the dialog shows: the wallet's, with the way back the cart offers, and the
 * item's, in the dialog's own words where the cart's point at controls it does not have ("the note on each item"). The
 * rest have a screen or a notice of their own: the price being checked, a purchase running, the Credits falling short,
 * a new price to accept, prices that cannot be checked.
 */
const HELD: Partial<Record<BlockerKind, { text?: string; action?: "signInWithWallet" | "connectWallet" }>> = {
  accountMismatch: { action: "signInWithWallet" },
  reconnect: { action: "connectWallet" },
  quoteOutage: {},
  offMarket: { text: TEXT.unbuyable },
  itemsChanged: { text: TEXT.unbuyable },
  refused: { text: TEXT.unbuyable },
  methodNotAllowed: { text: TEXT.unbuyable },
  manaHeld: {},
};

/** The checkout's reasons about the line itself, which hold for the split too. */
const LINE_BLOCKERS: BlockerKind[] = ["offMarket", "itemsChanged", "refused", "methodNotAllowed", "quoteOutage"];

/**
 * Why the split cannot be bought now, or null. It settles outside the checkout (CombinedBuy), so the checkout's own
 * readiness says nothing of its wallet, but the checkout's word on the line itself (gone, refused, not priced) holds.
 */
export function splitReason(walletBlocked: string | null, accountMismatch: boolean, blocks: readonly Blocker[]): Blocker | null {
  if (walletBlocked) return { kind: accountMismatch ? "accountMismatch" : "reconnect", text: walletBlocked };
  return blocks.find((b) => LINE_BLOCKERS.includes(b.kind)) ?? null;
}

/** One namespace per item in this tab's session storage, so each dialog's cart and checkout are its own. */
function sessionStorageFor(namespace: string): () => CartStorage | null {
  return () => {
    let s: Storage;
    try {
      if (typeof sessionStorage === "undefined") return null;
      s = sessionStorage;
    } catch {
      return null;
    }
    return {
      getItem: (k) => s.getItem(`${namespace}${k}`),
      setItem: (k, v) => s.setItem(`${namespace}${k}`, v),
      removeItem: (k) => s.removeItem(`${namespace}${k}`),
    };
  };
}

// The dialogs' carts, one per account and item for this tab, kept for the tab's life: one let go while a purchase is
// being priced or sent could be created again beside it, unaware of that purchase. A store of purchase state, not a
// cache of server state: the same kind as the cart's own module-level store (cart/store.ts shopCart), which
// docs/web-app-standards.md allows; it holds only the items Buy now was opened on.
const stores = new Map<string, CartStore>();

const storeKey = (account: string | null, lineId: string) => `${account?.toLowerCase() ?? "anonymous"}:${lineId}`;
const settlingIn = (cart: CartStore) =>
  !!cart.getSnapshot().checkout?.groups.some((g) => g.status === "authorizing" || g.status === "submitted" || g.status === "pending");

/**
 * The dialog's cart for this account and item: created once and kept while it holds a purchase in flight, so that one
 * survives the dialog (and, through session storage, a reload).
 */
function buyNowCart(account: string | null, lineId: string): CartStore {
  const key = storeKey(account, lineId);
  let cart = stores.get(key);
  if (!cart) {
    cart = createCartStore({ storage: sessionStorageFor(buyNowNamespace(lineId)), onSpent: noteSpent });
    cart.scopeTo(account);
    stores.set(key, cart);
  }
  return cart;
}

/** The line goes in once however often the dialog renders or opens; a held one takes the offer the page now shows. */
function holdLine(cart: CartStore, line: CartAddInput): void {
  const id = cartLineId(line.asset, line.listing);
  const held = cart.getSnapshot().lines.some((l) => l.id === id);
  if (!held) cart.add({ ...line, quantity: 1 });
  else if (!settlingIn(cart) && line.seen) cart.markSeen(id, line.seen);
}

/** The dialogs' carts `clearWhenSent` listens to already. */
const watched = new WeakSet<CartStore>();

/**
 * Takes the token off the buyer's own cart once the dialog's purchase of it went out, which may be after the buyer left
 * the page: the dialog's cart outlives it, so this listens for as long as that cart does. What the wallet sends counts
 * from its hash on, since the wallet may still decline it before.
 */
function clearWhenSent(cart: CartStore, buyerCart: CartStore, buyer: string | null, asset: CartAddInput["asset"]): void {
  if (asset.token.kind !== "token" || watched.has(cart)) return;
  watched.add(cart);
  const token = { chainId: asset.chainId, contractAddress: asset.contract, tokenId: asset.token.tokenId };
  cart.subscribe(() => {
    if (cart.getSnapshot().checkout?.groups.some(groupSent)) removeSentToken(buyerCart, buyer, token);
  });
}

/** For tests: forget every dialog's cart. */
export function resetBuyNowCarts(): void {
  stores.clear();
}

export type BuyModalProps = {
  /** The item as the page adds it to a cart: its listing, what it shows, the offer the buyer saw. */
  line: CartAddInput;
  /** The detail page to come back to from a credits top-up, which then finishes the purchase. */
  returnPath: string;
  /** Back from that top-up with its record: the account, the line and the Credits price the buyer confirmed. */
  resume?: Pick<BuyNowReturn, "account" | "lineId" | "credits"> | null;
  /** The dialog took the resume (paid with it, or set it aside for a press): the page drops it, so no remount reuses it. */
  onResumeUsed?(): void;
  onClose(): void;
  /** The purchase went out: it is confirmed, or still confirming. The stock and the copies the page shows are no longer so. */
  onSent?(): void;
  /** The page moved to another asset or listing since this dialog opened: it asks for review again instead of buying. */
  changed?: boolean;
  /** The token was reported as stolen: nothing more is asked for either. */
  reported?: boolean;
};

export default function BuyModal(props: BuyModalProps) {
  const { account } = useShopWallet();
  const lineId = cartLineId(props.line.asset, props.line.listing);
  // Per account and line, not per render: the page hands a fresh line object on every render.
  const cart = useMemo(() => buyNowCart(account, lineId), [account, lineId]);
  const lineRef = useRef(props.line);
  lineRef.current = props.line;
  useEffect(() => holdLine(cart, lineRef.current), [cart]);
  const services = useMemo(() => ({ cart }), [cart]);
  // The buyer's own cart, which the dialog's stands in for below.
  const { cart: buyerCart } = useShopServices();
  useEffect(() => clearWhenSent(cart, buyerCart, account, lineRef.current.asset), [cart, buyerCart, account]);
  // The window opening is the checkout's start, whichever way it was opened.
  const { asset, listing, display, provenance, seen } = props.line;
  useBuyWindowOpened(funnelLineOf({ asset, listing: listing ?? {}, display, provenance: provenance ?? {}, quantity: 1, seen: seen ?? null }));
  if (typeof document === "undefined") return null;
  return createPortal(
    <EnsureQueryClient>
      <ShopServicesProvider value={services}>
        <BuyDialog key={account ?? "anonymous"} {...props} buyerCart={buyerCart} />
      </ShopServicesProvider>
    </EnsureQueryClient>,
    document.body,
  );
}

type Phase = "loading" | "nofunds" | "ready" | "processing" | "pending" | "complete" | "error";

function BuyDialog({ line, returnPath, resume: given = null, onResumeUsed, onClose, onSent, changed: listingChanged = false, reported = false, buyerCart }: BuyModalProps & { buyerCart: CartStore }) {
  const changed = listingChanged || reported;
  // The resume this dialog opened with, kept for its life: the page drops its own copy once it is used (so a dialog
  // mounted again never reuses it), but this one still owes the buyer the price-change notice it implies.
  const [resume] = useState(given);
  const navigate = useNavigate();
  const services = useShopServices();
  const [purchased, setPurchased] = useState<PurchasedLine[] | null>(null);
  // The resume confirms on its own (below), once and only at the agreed price: never the hook's standing auto-confirm.
  // Each confirmation runs on a review token of its own, revoked for good by the first change of the listing (`changed`)
  // and when the dialog goes: nothing more of it is signed for or sent, even if the page comes back to the same listing.
  const co = useCheckout({ onComplete: (lines) => setPurchased(lines), claimsCartResume: false, shopCheckout: "buy_now", takesResales: true, changed });
  const confirm = () => {
    const { chainId, contract: contractAddress, token } = line.asset;
    if (token.kind === "token" && co.account) startBuying({ chainId, contractAddress, tokenId: token.tokenId }, co.account);
    void co.confirm();
  };
  // The pack checkout's own confirmation, on the same terms.
  const packs = useReviewAttempts(changed);
  const display: CartLineDisplay = line.display;

  const cartLine = co.lines[0] ?? null;
  const view = cartLine ? (co.views[cartLine.id] ?? null) : null;
  const credits = view?.options.find((o) => o.method === "credits") ?? null;
  const mana = view?.options.find((o) => o.method === "mana") ?? null;
  const results = Object.values(co.results);
  const result = results[0] ?? null;
  const creditsQuote = credits?.quote?.method === "credits" ? credits.quote : null;
  const priceCredits = creditsQuote ? creditsCeil(creditsQuote.quoted) : (display.priceCredits ?? 0);
  // A buyer holding MANA chooses how to pay, as upstream's method step: MANA alone, or the Credits first and MANA for
  // the rest, may cover what the Credits do not. The MANA option is there only for a buyer shown it (a web2 account
  // holding MANA too, `offersMana`), so holding some decides.
  const holdsMana = (co.railManaBalance ?? 0n) > 0n && !!mana;
  const manaPays = holdsMana && mana?.state.kind === "ready";
  const mixed = holdsMana ? (mana?.mixed ?? null) : null;
  const manaRail = manaPays || !!mixed;
  const priceManaWei = mana?.quote?.method === "mana" ? mana.quote.amount : ZERO_MANA;
  // A resale is paid in MANA only. Before it is priced, the line says so: it sells a token someone owns, not an item's copy.
  const manaOnly = view ? view.manaOnly : line.asset.token.kind !== "item";
  const pricedOffer = cartLine ? (co.offers[cartLine.id] ?? null) : null;
  const manaChain = pricedOffer ? manaChainOf(pricedOffer) : line.asset.chainId;
  const manaNetwork = manaNetworkOf(manaChain);
  const manaShort = manaOnly && mana?.state.kind === "insufficientMana" ? mana.state : null;
  const creditsShort = credits?.state.kind === "topUpRequired" ? creditsCeil(credits.state.short) : null;
  // An earlier try whose answer was lost, found to have bought the token once its seller doesn't hold it any more.
  const [boughtBefore, setBoughtBefore] = useState(false);
  const earlierTry = () => !!cartLine && services.cart.maybeSent([cartLine.id]);
  // The split settles in one transaction of its own (CombinedBuy's), shown on this dialog's screens, on the offer the
  // checkout has just priced.
  const combined = useCombinedBuy({ line, offer: cartLine ? (co.offers[cartLine.id] ?? null) : null, mixed, changed, earlierTry });
  const run = combined.phase;
  const fee = combined.fee ?? co.fee;
  // A split sent earlier and not known to be confirmed (CombinedBuy's record): shown as still confirming, never a second.
  const splitSent = run.kind === "pending" || combined.remembered;

  // A price the review found changed since the page, or one above what the buyer confirmed before a top-up: shown, and
  // agreed to by pressing Buy.
  const resumeRepriced = !!resume && priceCredits > resume.credits;
  const reviewRepriced = co.reviewChanges.some((c) => c.kind === "priceChanged");
  const priceChanged = reviewRepriced || resumeRepriced;
  const settling = !!co.summary && co.summary.submitted + co.summary.pending > 0;
  const confirmed = results.length > 0 && results.every((r) => r.status === "confirmed");
  // No price to charge: the whole check failed, or the Credits price is out and no MANA the buyer holds can pay instead.
  const outage = co.review.kind === "outage" || (credits?.state.kind === "unavailable" && !manaPays) || (manaOnly && mana?.state.kind === "unavailable");
  // Sold or withdrawn since the page showed it: nothing left to price, which the failure panel says.
  const gone = !!cartLine && co.review.kind !== "checking" && co.reviewChanges.some((c) => c.lineId === cartLine.id && c.kind === "unavailable");
  // Loading is the first check only: a re-price after the buyer picks how to pay keeps the screen, with Buy held until
  // the new price is in (the checkout's own blocker). The offer the page showed moments ago shows the screen at once;
  // a check that finds it changed turns to the price-change notice, and Buy waits for the check either way.
  const [priced, setPriced] = useState(false);
  const checked = !!view && co.review.kind !== "checking";
  const shown = checked || (!!view && co.review.kind === "checking" && co.review.seenRecently);
  useEffect(() => {
    if (shown) setPriced(true);
  }, [shown]);
  // The page's offer is on screen while the new quote runs: past a moment, the dialog says why Buy waits.
  const quoting = shown && !checked;
  const [slowQuote, setSlowQuote] = useState(false);
  useEffect(() => {
    if (!quoting) {
      setSlowQuote(false);
      return;
    }
    const timer = setTimeout(() => setSlowQuote(true), SLOW_QUOTE_MS);
    return () => clearTimeout(timer);
  }, [quoting]);

  // The split's approval counts as its purchase running, as the checkout's own does: nothing closes the dialog under it.
  const phase: Phase =
    run.kind === "success"
      ? "complete"
      : run.kind === "working" || run.kind === "approve"
        ? "processing"
        : run.kind === "pending"
          ? "pending"
          : run.kind === "error"
            ? "error"
            : purchased || confirmed || boughtBefore
              ? "complete"
              : co.running
                ? "processing"
                : settling || result?.status === "pending" || combined.remembered
                  ? "pending"
                  : result?.status === "failed" && !result.topUp
                    ? "error"
                    : outage || gone
                      ? "error"
                      : !view || (!priced && !shown) || (!manaOnly && co.balance === undefined && !co.balanceError)
                        ? "loading"
                        : !manaOnly && (creditsShort !== null || co.topUp) && !manaRail
                          ? "nofunds"
                          : "ready";
  // Upstream's method step: for a buyer whose MANA pays (alone or with the Credits), or who holds MANA that does not, so
  // the step says so instead of the option going missing.
  const methodMode = phase === "ready" && !manaOnly && (manaRail || (holdsMana && priceManaWei > 0n));

  // Sent, or it may have been.
  const sent = phase === "complete" || phase === "pending";
  // This dialog's for its whole life: another account's is another one (its `key`).
  const buyer = co.account;
  // A token's copy is gone from sale; an item's mint stays in the cart, which may hold another copy of it. This covers one
  // that may have been sent, with no answer to say so, and `clearWhenSent` one sent after the dialog is gone.
  const { chainId: tokenChain, contract: tokenContract } = line.asset;
  const tokenId = line.asset.token.kind === "token" ? line.asset.token.tokenId : null;
  useEffect(() => {
    if (sent && tokenId !== null) removeSentToken(buyerCart, buyer, { chainId: tokenChain, contractAddress: tokenContract, tokenId });
  }, [sent, buyerCart, buyer, tokenChain, tokenContract, tokenId]);
  // A token is its seller's until it is sold, and they may have stopped letting the marketplace take it.
  const seller = useSellerPermission(tokenId === null || !cartLine ? null : [tokenChain, tokenContract, tokenId, line.listing?.tradeId ?? ""], async () => {
    const trade = await services.resolvers.trade(cartLine!);
    const answer = trade ? await readSellerPermission(trade.chainId as typeof tokenChain, listedTokens(trade), services.reader) : "moved";
    if (answer === "moved" && buyer && earlierTry()) setBoughtBefore(await heldByBuyer({ reader: services.reader, buyer }, tokenChain, [{ contractAddress: tokenContract, tokenId: tokenId! }]));
    return answer;
  });
  const stopped = changed ? null : seller.stop;
  // A copy bought from its owner: My items shows it at once, from what this dialog saw.
  const qc = useQueryClient();
  const tradeId = line.listing?.tradeId ?? null;
  const boughtIn = phase === "complete" && tokenId !== null && buyer ? (result?.status === "confirmed" ? result.txHash : null) : undefined;
  // One this page didn't send, found done after a reload, may still be missing from My items, or have been sold since.
  const [kept, setKept] = useState<string | null>(null);
  const purchases = usePurchases();
  const token = { chainId: tokenChain, contractAddress: tokenContract, tokenId: tokenId ?? "" };
  const itemId = line.asset.token.kind === "item" ? line.asset.token.itemId : null;
  const promised = itemId !== null ? !!buyer && copiesInMyItems(purchases, { chainId: tokenChain, contractAddress: tokenContract, itemId }, buyer) : boughtIn === undefined || (boughtIn !== null && kept === boughtIn && !!buyer && inMyItems(purchases, token, buyer));
  const success = promised ? TEXT.success : TEXT.successAlone;
  // Where new copies are is known a moment after they are bought: it is added to the text, and not read out again.
  const saidDone = itemId !== null ? TEXT.successAlone : success;
  // Before the finished screen paints, so it is read out once.
  useLayoutEffect(() => {
    if (boughtIn === undefined || !buyer || tokenId === null) return;
    if (!confirmBought({ kind: "token", contractAddress: tokenContract, tokenId, hash: boughtIn, tradeId }, buyer, tokenChain) || !boughtIn) return;
    setKept(boughtIn);
    readBoughtToken(qc, buyer, { chainId: tokenChain, contractAddress: tokenContract, tokenId });
  }, [boughtIn, buyer, tokenChain, tokenContract, tokenId, tradeId, qc]);
  useEffect(() => {
    if (phase === "error" && buyer && tokenId !== null) stopBuying({ chainId: tokenChain, contractAddress: tokenContract, tokenId }, buyer);
  }, [phase, buyer, tokenChain, tokenContract, tokenId]);
  const pendingIn = phase === "pending" && result?.status === "pending" ? result.txHash : null;
  useEffect(() => {
    if (pendingIn && buyer && tokenId !== null) followSent({ chainId: tokenChain, contractAddress: tokenContract, tokenId }, pendingIn, buyer);
  }, [pendingIn, buyer, tokenChain, tokenContract, tokenId]);
  const tellSent = useRef(onSent);
  tellSent.current = onSent;
  useEffect(() => {
    if (sent) tellSent.current?.();
  }, [sent]);

  const returning = useReturningCredits(co.account);
  // What failed was a try paid in Credits, all of it or a part, that can't buy any more: not a price that couldn't be read,
  // an item gone, nor another purchase still confirming.
  const triedCredits = (run.kind === "error" && !!run.tried) || (result?.status === "failed" && !mayStillBuy(result.failure) && co.checkout?.groups[0]?.key.method === "credits");
  const busy = phase === "processing";
  // Closing drops this dialog's top-up hand-off: a top-up finished later must not come back and buy this item. So does
  // any other way the dialog goes, except leaving for the pack checkout it started.
  const attempt = useRef<string | null>(null);
  const leaving = useRef(false);
  useEffect(() => {
    // Back from Stripe through the page cache, the buyer did not leave after all: closing again drops the hand-off.
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) leaving.current = false;
    };
    window.addEventListener("pageshow", onShow);
    return () => {
      window.removeEventListener("pageshow", onShow);
      if (attempt.current && !leaving.current) dropBuyNowTopUp(attempt.current);
    };
  }, []);
  const close = () => {
    if (busy) return;
    if (attempt.current) {
      dropBuyNowTopUp(attempt.current);
      attempt.current = null;
    }
    onClose();
  };
  // The browser asking before leaving a purchase being sent, held through its steps too.
  useLeaveHold(busy);

  // Back from a top-up: the buyer already confirmed, so the purchase goes on as soon as it is priced, once, if it is the
  // same line at no more than the price they agreed to. Anything else waits for a press.
  const resumed = useRef(false);
  useEffect(() => {
    if (!resume || resumed.current || phase !== "ready" || !cartLine || !co.canConfirm) return;
    resumed.current = true;
    onResumeUsed?.();
    // A listing the page has moved from since the top-up started is never paid for on its own, nor one only MANA pays:
    // the buyer agreed to a price in Credits.
    if (changed || manaOnly || resume.account !== co.account?.toLowerCase() || cartLine.id !== resume.lineId || priceChanged || cartLine.method) return;
    confirm();
  }, [resume, phase, cartLine, co, priceChanged, onResumeUsed, changed, manaOnly]);

  // The page moved to another listing while an approval step was open: none is started and none goes on. The split goes
  // back to its method step, the checkout's approval is refused.
  useEffect(() => {
    if (!changed) return;
    if (run.kind === "approve") combined.declined();
    co.approval?.resolve(false);
    fee?.later();
  }, [changed, run.kind, combined, co.approval, fee]);

  const selected = cartLine?.method ?? view?.primary ?? "credits";
  // Why Buy waits (HELD). Not while a new price is what Buy waits for: pressing it agrees to that price. A price that rose
  // since a top-up is only a notice, so a wallet gone in the meantime is still said. Too little MANA for the one price has
  // its own line.
  const reason = !co.canConfirm && !reviewRepriced && checked && !co.running ? (co.blocks.find((b) => HELD[b.kind] !== undefined && !(manaShort && b.kind === "manaHeld")) ?? null) : null;
  // A sign-in that can't sign here (an email account's, or one nobody recorded): signing in again takes the place of Buy.
  // A listing that changed can't be bought from here even so, and its notice is all there is to say.
  const signedOff = !!reason && (co.wallet.signInUnknown ? HELD[reason.kind]?.action !== undefined : reason.kind === "reconnect" && co.session.kind === "web2");
  const held = signedOff && changed ? null : reason;
  const signInAgain = signedOff && !changed ? co.wallet.host?.onSignIn : undefined;
  const pay = () => {
    if (changed) return;
    if (reviewRepriced) {
      // The new price is on screen now; this press agrees to it, and the next one pays.
      co.acceptChanges();
      return;
    }
    confirm();
  };

  // The method step's pick. Credits or MANA alone is the line's own method, which the checkout prices and pays; the
  // split is CombinedBuy's, and leaves the line as it is.
  const [rail, setRail] = useState<StepRail | null>(null);
  const pick = (next: StepRail | null) => {
    setRail(next);
    if (!cartLine || !view || (next !== "credits" && next !== "mana")) return;
    const method = next === view.primary ? null : next;
    if ((cartLine.method ?? null) !== method) co.setMethod(cartLine.id, method);
  };
  const rails: StepRails = {
    credits: credits?.state.kind === "ready" ? { credits: priceCredits } : null,
    mana: manaPays && mana?.quote?.method === "mana" ? { manaWei: mana.quote.amount } : null,
    combined: mixed,
  };
  // Buy waits until the pick is the checkout's (and priced), or, for the split, until there is a wallet to send it.
  const splitHeld = rail === "combined" ? splitReason(combined.blocked, co.wallet.accountMismatch, co.blocks) : null;
  const stepReady = rail === "combined" ? !splitHeld && checked && !!mixed : rail !== null && selected === rail && (co.canConfirm || reviewRepriced);
  const stepHeld: Blocker | null = rail === "combined" ? splitHeld : held;
  const buyWith = (chosen: StepRail) => {
    if (changed) return;
    if (reviewRepriced) {
      co.acceptChanges();
      return;
    }
    if (chosen === "mana") void reportPayWithManaClicked({ contract: tokenContract, itemId, tokenId, category: display.category ?? null });
    if (chosen === "combined") void combined.start();
    else if (chosen === selected) confirm();
  };

  // MANA the purchase's contract may not take yet: Authorize, then Buy. The page moving to another listing ends the first.
  const name = display.name || TEXT.itemFallback;
  const asked = changed ? null : (splitAuthorization(combined, name) ?? (co.approval && authorizationOf(co.approval, co.partition?.groups ?? [], () => name)));
  const underWay = usePurchaseSteps(asked, () => busy, co.session.kind === "web2");
  const steps = fee ? null : underWay;

  const payingMana = manaOnly || (run.kind !== "working" && selected === "mana");
  const leaveFee = () => {
    fee?.later();
    onClose();
  };

  // What stopped it can't be tried again now: only closing is offered.
  const ended = run.kind === "error" ? !!run.final : !outage && !gone && result?.status === "failed" && !!result.failure.final;
  const title = steps ? stepsTitle(steps) : phase === "complete" ? TEXT.titleComplete : phase === "error" ? TEXT.titleError : phase === "nofunds" ? TEXT.titleNoFunds : TEXT.titleBuy;
  const processingText = resume ? TEXT.completingResume : TEXT.completing;
  const lost = unanswered(co.checkout?.groups[0], !!services.locks);
  const pendingText = splitSent ? combined.unsent || TEXT.stillConfirming : lost ? UNANSWERED_TEXT[lost] : TEXT.stillConfirming;
  // What is read out as the purchase moves, through the shell's status region (kept from the first render): the
  // purchase on its way, still confirming, then done. Failures, notices and a moved price announce where they are drawn.
  // The steps read out their own.
  const status = steps || fee ? "" : phase === "processing" ? processingText : phase === "pending" ? pendingText : phase === "complete" ? saidDone : phase === "ready" && seller.reading ? CHECKING_SELLER : "";
  const spendable = co.balanceError ? null : creditsFloor(co.creditsBalance ?? ZERO_CENTS);
  const balance: DialogBalance =
    steps || manaOnly || (fee && payingMana)
      ? { mana: co.railManaBalance === null ? null : manaWei(co.railManaBalance), network: steps ? manaNetworkOf(steps.asked.auth.chainId) : manaNetwork }
      : { credits: spendable };
  return (
    <DialogShell
      title={title}
      titleIcon={phase === "complete" ? <GeneralVerified size={32} /> : undefined}
      subject={name}
      titled={!!steps}
      balance={balance}
      testId="buy-modal"
      busy={fee ? false : steps ? steps.busy : busy}
      onClose={fee ? leaveFee : steps ? steps.asked.onCancel : close}
      closeOnBackdrop={!steps && !fee}
      closeOnEscape={!steps && !fee}
      tall={!steps && !fee && (phase === "processing" || phase === "loading")}
      wide={phase === "nofunds"}
      phase={fee ? "fee" : (steps?.at ?? phase)}
      method={methodMode}
      status={status}
    >
        {methodMode ? (
          <PaymentMethodStep
            display={display}
            priceCredits={priceCredits}
            rails={rails}
            priceManaWei={priceManaWei}
            balanceCredits={spendable}
            manaBalanceWei={co.railManaBalance === null ? ZERO_MANA : manaWei(co.railManaBalance)}
            onPick={pick}
            initial={rail}
            ready={stepReady && !changed}
            onBuy={buyWith}
            onSignIn={signInAgain && (() => signInAgain())}
            onClose={close}
            header={false}
            notice={
              priceChanged || stepHeld || slowQuote || changed ? (
                <span className={styles.notes}>
                  {changed ? <span data-testid="purchase-changed">{purchaseStopped(reported)}</span> : null}
                  {priceChanged ? <span data-testid="price-changed">{TEXT.priceChanged}</span> : null}
                  {stepHeld ? (
                    <span data-testid="buy-modal-held">
                      <HeldText block={stepHeld} wallet={co.wallet} web3={co.session.kind === "web3"} />
                    </span>
                  ) : null}
                  {slowQuote ? <span data-testid="buy-modal-quoting">{TEXT.quoting}</span> : null}
                </span>
              ) : null
            }
            info={creditsShort !== null && returning ? <span data-testid="credits-on-hold"><CreditsOnHoldText {...returning} /></span> : null}
          />
        ) : null}

        {phase === "loading" ? <LoadingBody /> : null}

        {phase === "error" ? (
          <ErrorBody
            message={run.kind === "error" ? run.message : outage ? TEXT.outage : gone ? (earlierTry() ? GONE_AFTER_TRY : TEXT.gone) : result?.status === "failed" ? stoppedText(result.failure) : null}
            link={run.kind === "error" && run.held ? { href: run.held.href, label: `Open ${run.held.name}` } : undefined}
            notice={triedCredits ? <CreditsOnHoldNotice /> : null}
            closeLabel={ended ? TEXT.close : undefined}
            onClose={close}
            onRetry={ended ? undefined : () => {
              // The split's failure goes back to the method step; the checkout's own retries in its place.
              if (run.kind === "error") combined.reset();
              else if (outage || gone) co.revalidate();
              else {
                seller.again();
                void co.discardCheckout();
              }
            }}
          />
        ) : null}

        {phase === "nofunds" ? (
          <NoFundsBody
            testId="buy-modal"
            units={1}
            items={<DialogAsset display={display} priceCredits={priceCredits} testId="buy-modal-asset" />}
            shortfall={Math.max(1, creditsShort ?? (co.topUp ? creditsCeil(co.topUp.shortCents) : priceCredits - (spendable ?? 0)))}
            // A listing the page has moved from buys no pack: the button stays off, and no checkout is created.
            checking={!checked || changed}
            notice={
              changed ? (
                <DialogWarning testId="purchase-changed">
                  {purchaseStopped(reported)}
                </DialogWarning>
              ) : slowQuote ? (
                <DialogWarning testId="buy-modal-quoting">
                  {TEXT.quoting}
                </DialogWarning>
              ) : null
            }
            // Begun at the click; read before the order is created and once it is (a late answer included).
            review={() => packs.begin()}
            onLeave={() => {
              // No top-up is started for a listing the page has moved from.
              if (changed || !co.account || !cartLine) return null;
              attempt.current = stashBuyNowTopUp({ path: returnPath, account: co.account, lineId: cartLine.id, credits: priceCredits });
              return attempt.current;
            }}
            onFailed={(failed) => {
              if (!failed) return;
              dropBuyNowTopUp(failed);
              if (attempt.current === failed) attempt.current = null;
            }}
            onCancel={close}
            onCheckout={(session) => {
              // Only this order's grant may bring the buyer back to finish: an abandoned top-up never is.
              if (attempt.current) bindBuyNowTopUp(attempt.current, session.orderId);
              leaving.current = true;
              if (session.url) services.openExternal(session.url);
              else navigate(`${SHOP_BASE}/credits?order=${encodeURIComponent(session.orderId)}`);
            }}
          />
        ) : null}

        {phase === "ready" && !methodMode ? (
          <DialogBody>
            {priceChanged ? (
              <DialogWarning testId="price-changed">
                {TEXT.priceChanged}
              </DialogWarning>
            ) : null}
            <DialogAsset
              display={display}
              priceCredits={priceCredits}
              priceMana={manaOnly ? { network: manaNetwork, wei: priceManaWei } : undefined}
              testId="buy-modal-asset"
            />
            {stopped ? <DialogWarning testId="seller-permission">{stopped === "moved" && earlierTry() ? GONE_AFTER_TRY : SELLER_STOP[stopped]}</DialogWarning> : null}
            {stopped ? null : manaShort ? (
              <ManaShortWarning balance={manaShort.balance} chainId={manaChain} />
            ) : manaOnly ? (
              <Alert tone="info">
                Paid with <ShopManaText network={manaNetwork} /> on <b>{chainLabel(manaChain)}</b>.
                {co.session.kind === "web2" ? " There's no network fee." : pricedOffer && belowRelayMinimum(pricedOffer) ? " Your wallet also pays the network fee." : ""}
              </Alert>
            ) : null}
            {held && !stopped ? (
              <DialogWarning testId="buy-modal-held">
                <HeldText block={held} wallet={co.wallet} web3={co.session.kind === "web3"} />
              </DialogWarning>
            ) : null}
            {slowQuote ? (
              <DialogWarning testId="buy-modal-quoting">
                {TEXT.quoting}
              </DialogWarning>
            ) : null}
            {changed ? (
              <DialogWarning testId="purchase-changed">
                {purchaseStopped(reported)}
              </DialogWarning>
            ) : null}
            <DialogCtas>
              <DialogButton variant="secondary" onClick={close}>
                {stopped === "off" || stopped === "moved" ? TEXT.close : TEXT.cancel}
              </DialogButton>
              {stopped === "off" || stopped === "moved" ? null : stopped === "unread" ? (
                <DialogButton variant="primary" onClick={seller.again} data-testid="order-check-again">
                  {TEXT.tryAgain}
                </DialogButton>
              ) : signInAgain ? (
                <DialogButton variant="primary" onClick={() => signInAgain()} data-testid="buy-modal-sign-in">
                  {TEXT.signIn}
                </DialogButton>
              ) : (
                <DialogButton variant="primary" onClick={pay} loading={seller.reading} disabled={changed || !!manaShort || (!co.canConfirm && !reviewRepriced)} data-testid="buy-modal-buy">
                  {TEXT.buy}
                </DialogButton>
              )}
            </DialogCtas>
          </DialogBody>
        ) : null}

        {fee ? (
          <FeeChoiceBody choice={fee} onLater={onClose}>
            <DialogAsset display={display} priceCredits={priceCredits} priceMana={payingMana ? { network: manaNetwork, wei: priceManaWei } : undefined} testId="buy-modal-asset" />
          </FeeChoiceBody>
        ) : steps ? (
          <PurchaseStepsBody steps={steps} sent={(run.kind === "working" && !!run.sent) || !!co.checkout?.groups.some(paymentSent)} managed={co.session.kind === "web2"} />
        ) : phase === "processing" ? (
          <ProcessingBody text={processingText} />
        ) : null}

        {phase === "pending" ? (
          <PendingBody text={pendingText} wait={result?.status === "pending" ? result.wait : undefined} testId="buy-modal-pending">
            {splitSent && combined.notice ? (
              <p role="status" data-testid="buy-modal-check-notice">
                {combined.notice}
              </p>
            ) : null}
            <DialogCtas>
              <DialogButton variant="secondary" onClick={close}>
                {TEXT.close}
              </DialogButton>
              {/* A split is checked by its own receipt (none to read before its purchase went out); the checkout's by the checkout. */}
              <DialogButton
                variant="primary"
                onClick={() => void (splitSent ? combined.checkAgain() : co.resume())}
                disabled={splitSent ? combined.checking || !combined.checkable : co.running}
              >
                {TEXT.checkAgain}
              </DialogButton>
            </DialogCtas>
          </PendingBody>
        ) : null}

        {phase === "complete" ? (
          <CompleteBody
            testId="buy-modal-complete"
            lines={[{ key: display.urn || "item", display, quantity: purchased?.reduce((n, l) => n + l.quantity, 0) || 1 }]}
            ctas={
              <DialogCtas stack>
                <DialogButton variant="secondary" onClick={close}>
                  {TEXT.continueShopping}
                </DialogButton>
                {isIapMode() ? (
                  <DialogLinkButton variant="primary" href={backpackDeepLink(purchased ?? [{ urn: display.urn }])} onClick={onClose}>
                    {TEXT.goToBackpack}
                  </DialogLinkButton>
                ) : (
                  <JumpInCTA size="lg" viewport="responsive" label={TEXT.tryInWorld} href={jumpUrl()} target="_blank" rel="noreferrer" onClick={onClose} />
                )}
              </DialogCtas>
            }
          >
            {success}
          </CompleteBody>
        ) : null}
    </DialogShell>
  );
}

/** Why Buy waits, and the way back when it is what signs: sign in again, with the wallet's account, or connect the wallet. */
function HeldText({ block, wallet, web3 }: { block: Blocker; wallet: ReturnType<typeof useCheckout>["wallet"]; web3: boolean }) {
  const how = HELD[block.kind] ?? {};
  const host = wallet.host;
  const action =
    // One nobody recorded signs in again with the dialog's own button.
    wallet.signInUnknown
      ? null
      : how.action === "signInWithWallet" && host?.onSwitchAccount
        ? { label: TEXT.switchAccount, run: host.onSwitchAccount }
        : how.action === "connectWallet" && web3 && host?.onConnectWallet
          ? { label: TEXT.connectWallet, run: host.onConnectWallet }
          : null;
  return (
    <>
      {how.text ?? block.text}
      {action ? (
        <>
          {" "}
          <DialogTextButton onClick={action.run}>{action.label}</DialogTextButton>
        </>
      ) : null}
    </>
  );
}
