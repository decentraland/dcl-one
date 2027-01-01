// Buy MANA, or the ETH a network fee takes, by card with Transak: the introduction, Transak's widget in a frame (it asks for the amount), then the order
// followed to its end. The node holds the partner key and makes the widget URL; the order is read signed, since only its
// wallet may read it, and only that read says how the order goes: the widget's messages are hints.
// from: decentraland-dapps@965326d:src/containers/BuyManaWithFiatModal (the flow) and src/modules/gateway/transak
// (the widget's events and the order statuses). decentraland-dapps: Apache-2.0, Copyright Decentraland Foundation.

import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { QueryClientContext } from "@tanstack/react-query";

import { ShopBuyManaDialog, type ShopBuyManaOutcome, type ShopBuyManaStep } from "@dcl/one-ui";
import { isShopApiError } from "@shop/api/client";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { selectEthereumChain, selectSettlementChain } from "@shop/checkout/chain/selection";
import { fetchTransakOrder, fetchTransakWidgetUrl, type TransakOrderStatus } from "@shop/checkout/lib/api";
import {
  TRANSAK_FOLLOW_MS,
  TRANSAK_MAX_BACKOFF_POLLS,
  readTransakMessage,
  type TransakCurrency,
  type TransakNetwork,
  type TransakOrderEvent,
} from "@shop/checkout/lib/transak";
import { shopChainEnvironment } from "@web-core/shop-chain-env";

import { sitesShopClient } from "@/data/lib/auth/shop-client";
import { invalidateAfterManaDelivered } from "@/data/lib/shop/transak";

import { reportManaPurchaseEnded, reportManaPurchaseStarted } from "../../account/accountEvents";
import { reportBuyManaOpened, reportManaCardPurchase, reportManaCardPurchaseStarted } from "../market/lib/funnelEvents";
import { followOutcome, followTransakOrder, manaLandedOn, mergeRead, type TransakFollowHint, type TransakOrderRead } from "./followTransakOrder";
import {
  PENDING_KEEP_MS,
  PENDING_POLL_MS,
  claimManaFollow,
  clearPendingManaOrder,
  releaseManaFollow,
  useCountedBuyManaDialog,
  writePendingManaOrder,
  type PendingManaOrder,
} from "./pendingManaOrder";

/** How often an order on its way is read again. */
export const ORDER_POLL_MS = 5_000;

/**
 * An order this dialog opens on, rather than on the introduction: the page's notice hands over the order it follows.
 * Without `end`, the dialog follows the order until `startedAt` plus the follow window, as if it had never closed. With
 * `end`, it shows how the order ended, which the notice already read.
 */
export type BuyManaResume = PendingManaOrder & {
  end?: { outcome: Exclude<ShopBuyManaOutcome, "pending">; read: TransakOrderRead; reason: string | null };
};

/** The dialog's state. `widget` and `status` keep the network Transak was opened with. */
type Phase =
  | { kind: "intro"; busy: boolean; error: string | null }
  | { kind: "widget"; url: string | null; network: TransakNetwork; waiting?: string }
  | {
      kind: "status";
      outcome: ShopBuyManaOutcome;
      order: TransakOrderEvent | null;
      read: TransakOrderRead;
      reason: string | null;
      network: TransakNetwork;
      /** What the widget's message said when it named the order: a failure or a cancellation, or null (success, a close). */
      hint: TransakFollowHint;
    };

/** One order's events read together: a later event's known fields over the earlier ones, a field it omits kept. */
function mergeOrder(known: TransakOrderEvent | null, next: TransakOrderEvent): TransakOrderEvent {
  if (!known || known.id !== next.id) return next;
  const merged: TransakOrderEvent = { ...known };
  if (next.status !== undefined) merged.status = next.status;
  if (next.cryptoAmount !== undefined) merged.cryptoAmount = next.cryptoAmount;
  if (next.network !== undefined) merged.network = next.network;
  return merged;
}

/** The delivery on the network's explorer; `explorerTxUrl` builds it only for a well-formed 0x hash. */
function explorerFor(network: TransakNetwork, hash: string | null | undefined): string | null {
  if (!hash) return null;
  const environment = shopChainEnvironment();
  return explorerTxUrl(network === "ethereum" ? selectEthereumChain(environment) : selectSettlementChain(environment), hash);
}

/** The dialog's first state: the introduction, or the order it resumes. */
function initialPhase(resume: BuyManaResume | undefined): Phase {
  if (!resume) return { kind: "intro", busy: false, error: null };
  const order = { id: resume.orderId };
  return resume.end
    ? { kind: "status", outcome: resume.end.outcome, order, read: resume.end.read, reason: resume.end.reason, network: resume.network, hint: resume.hint }
    : { kind: "status", outcome: "pending", order, read: {}, reason: null, network: resume.network, hint: resume.hint };
}

/**
 * The Buy MANA dialog for `account`, which receives the MANA, opening Transak on `network` (the LAND notice's Ethereum,
 * a wallet card's own). It starts on the introduction; Continue opens Transak, which asks for the amount. Closing
 * Transak without a purchase closes the dialog. An order it follows is kept in this browser (`pendingManaOrder`), so
 * closing the dialog hands the order to the page's notice; whoever sees the order end forgets it.
 *
 * With `currency` ETH it sells ETH on Ethereum. What an order bought is then shown only when the node's read says it is
 * ETH: a node that doesn't sell it ignores the request and sells MANA.
 */
export default function BuyManaModal({
  account,
  currency = "MANA",
  network,
  onClose,
  onViewBalance,
  resume,
  unpaidToIntro = false,
  stopped = false,
  returnFocusRef,
  returnFocusFallbackRef,
  returnFocusLanded,
  pollMs = ORDER_POLL_MS,
  followMs = TRANSAK_FOLLOW_MS,
  slowPollMs = PENDING_POLL_MS,
}: {
  account: string;
  currency?: TransakCurrency;
  network: TransakNetwork;
  onClose: () => void;
  /** Where "You're all set!" sends the buyer to see the MANA; without it the dialog offers only Continue shopping. */
  onViewBalance?: () => void;
  /** An order to open on (the notice's View status, or the end it saw), instead of the introduction. */
  resume?: BuyManaResume;
  /**
   * A resumed order that was never paid leads to the introduction, not to a closed dialog: for a button that says View
   * status to whoever left Transak without paying, and has to do something when pressed.
   */
  unpaidToIntro?: boolean;
  /** No new order is opened: the introduction closes, also while Transak is being opened. An opened one stays. */
  stopped?: boolean;
  /** Where focus goes when the dialog closes, instead of the control that opened it. */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** Where focus goes when that control left the page while the dialog was open. */
  returnFocusFallbackRef?: RefObject<HTMLElement | null>;
  /**
   * Instead of `returnFocusFallbackRef`, one control per network: the fallback is the one for the network the MANA went
   * to, as the dialog last knew it when it closed (its own reads included), or the network it opened on.
   */
  returnFocusLanded?: Partial<Record<TransakNetwork, RefObject<HTMLElement | null>>>;
  /** How often an order on its way is read again (tests shorten it). */
  pollMs?: number;
  /** How long one order is followed before the dialog stops checking (tests shorten it). */
  followMs?: number;
  /** The wait between reads once the order is past that window. */
  slowPollMs?: number;
}) {
  const queryClient = useContext(QueryClientContext);
  const [phase, setPhase] = useState<Phase>(() => initialPhase(resume));
  useCountedBuyManaDialog();
  // When the followed order's follow started: a resumed order keeps its own, so its window never restarts.
  const startedRef = useRef<{ orderId: string; at: number } | null>(resume ? { orderId: resume.orderId, at: resume.startedAt } : null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  // The order the widget created, kept apart from the phase: its successful and failed events may not repeat the id.
  const orderRef = useRef<TransakOrderEvent | null>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });
  // Whether this dialog is still on screen. Both entries unmount it when it closes, so a read that returns after that
  // belongs to a dialog that is gone, and must not close or change a dialog opened since. Set in the setup too, not only
  // by the initial value, so a development double mount (mount, unmount, mount) leaves it true.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const opensFresh = useRef(!resume && currency === "MANA");
  useEffect(() => {
    if (opensFresh.current) void reportBuyManaOpened();
    opensFresh.current = false;
  }, []);

  const atIntro = phase.kind === "intro";
  const stoppedRef = useRef(stopped);
  useLayoutEffect(() => {
    stoppedRef.current = stopped;
    if (stopped && atIntro) onCloseRef.current();
  }, [stopped, atIntro]);

  const open = async () => {
    orderRef.current = null;
    setPhase({ kind: "intro", busy: true, error: null });
    try {
      const url = await fetchTransakWidgetUrl(
        { walletAddress: account, defaultNetwork: network, productsAvailed: "BUY", ...(currency === "ETH" ? { cryptoCurrencyCode: "ETH" } : null) },
        sitesShopClient(),
      );
      if (stoppedRef.current) return;
      setPhase({ kind: "widget", url, network });
    } catch (error) {
      // The node answers 503 without the Transak settings. Anything else is worth one more try: no amount is sent, so
      // there is nothing Transak could keep refusing.
      const off = isShopApiError(error) && error.status === 503;
      setPhase({
        kind: "intro",
        busy: false,
        error: off ? "Card purchases aren't available right now." : "Transak couldn't open its checkout. Try again in a moment.",
      });
    }
  };

  // Another try after an order that ended without a delivery: back to the introduction.
  const retry = () => {
    orderRef.current = null;
    setPhase({ kind: "intro", busy: false, error: null });
  };
  const unpaidRef = useRef(unpaidToIntro);
  useEffect(() => {
    unpaidRef.current = unpaidToIntro;
  });

  // No purchase was made: the dialog closes, as the old marketplace's did when its widget closed.
  const noPurchase = () => {
    orderRef.current = null;
    onCloseRef.current();
  };

  // A signed read can settle the order both on widget close and during the follow.
  const applyRead = useCallback(
    (now: Extract<Phase, { kind: "status" }>, order: TransakOrderStatus, outcome: ShopBuyManaOutcome) => {
      const read = mergeRead(now.read, order);
      if (outcome !== "pending" && now.order) clearPendingManaOrder(account, now.order.id, currency);
      if (outcome === "completed" && currency === "MANA" && now.order) void reportManaCardPurchase({ id: now.order.id, amount: read.cryptoAmount ?? null, network: manaLandedOn(read, now.network, now.order.network), txHash: read.transactionHash ?? null });
      if (currency === "MANA" && now.order) void reportManaPurchaseEnded(outcome, { id: now.order.id, amount: read.cryptoAmount ?? null, network: manaLandedOn(read, now.network, now.order.network), txHash: read.transactionHash ?? null });
      if (outcome === "completed" && queryClient && currency === "MANA") {
        invalidateAfterManaDelivered(queryClient, account, manaLandedOn(read, now.network, now.order?.network));
      }
      return { ...now, read, outcome, reason: outcome === "pending" ? now.reason : order.errorMessage ?? null };
    },
    [account, currency, queryClient],
  );

  // The widget's messages, only from its own frame and origin. A layout effect, so the listener is in place in the same
  // commit that puts the frame in the page: there is no moment when the frame exists and nothing hears it.
  const widgetUrl = phase.kind === "widget" ? phase.url : null;
  const widgetNetwork = phase.kind === "widget" ? phase.network : network;
  useLayoutEffect(() => {
    if (!widgetUrl) return;
    const origin = new URL(widgetUrl).origin;
    const opened = widgetNetwork;
    const follow = (order: TransakOrderEvent, hint: TransakFollowHint = null) =>
      setPhase({ kind: "status", outcome: "pending", order, read: {}, reason: null, network: opened, hint });
    // Remove the frame while the signed read runs. Only a pending order or an unavailable read needs a follow.
    const settleClose = async (order: TransakOrderEvent) => {
      setPhase({ kind: "widget", url: null, network: opened, waiting: "Checking your order" });
      let read: TransakOrderStatus;
      try {
        read = await fetchTransakOrder(order.id, sitesShopClient());
      } catch {
        if (alive.current) follow(order);
        return;
      }
      // Closed while the read ran: the answer is for a dialog that is gone (its onClose would close a newer one).
      if (!alive.current) return;
      const outcome = followOutcome(read.status, "closed");
      if (outcome === "none") return noPurchase();
      setPhase(applyRead({ kind: "status", outcome, order, read: {}, reason: null, network: opened, hint: null }, read, outcome));
    };
    const listen = (event: MessageEvent) => {
      if (event.origin !== origin || !frameRef.current || event.source !== frameRef.current.contentWindow) return;
      const read = readTransakMessage(event.data);
      if (!read) return;
      if (read.kind === "closed") {
        // Closed from inside the widget before any order: no purchase. With an order, the node decides.
        if (orderRef.current) void settleClose(orderRef.current);
        else noPurchase();
        return;
      }
      const order = read.order ? mergeOrder(orderRef.current, read.order) : orderRef.current;
      orderRef.current = order;
      if (order && currency === "MANA") {
        void reportManaCardPurchaseStarted({ id: order.id, network: opened });
        void reportManaPurchaseStarted({ id: order.id, network: opened });
      }
      if (read.kind === "order-created") return;
      // Success, failure and cancellation alike are hints: an order the widget named is followed, and the node's read
      // ends it. A failure or cancellation is kept, so a read that still awaits payment ends on it (see the follow).
      // An event about an order it never named can't be read: say so rather than spin.
      if (order) {
        follow(order, read.kind === "order-failed" ? "failed" : read.kind === "order-cancelled" ? "cancelled" : null);
        return;
      }
      const outcome: ShopBuyManaOutcome =
        read.kind === "order-successful" ? "untracked" : read.kind === "order-failed" ? "failed" : "cancelled";
      setPhase({ kind: "status", outcome, order: null, read: {}, reason: null, network: opened, hint: null });
    };
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `noPurchase` reads stable refs
  }, [widgetUrl, widgetNetwork, applyRead]);

  const phaseRef = useRef(phase);
  useEffect(() => {
    phaseRef.current = phase;
  });

  // The dialog goes away while Transak's widget knows an order: its X, its own close while that read runs, a wallet
  // switch, the page left. The buyer may have paid, so the order is kept for the page's notice, under the wallet this
  // dialog was for, marked `closed`: nobody saw the payment, so a read that says it still awaits one ends it as no
  // purchase (`followOutcome`), wherever that read is made. Nothing is read here: the buyer has left the dialog, and
  // the notice's first read settles it. A followed order is kept already; an ended one has nothing to keep.
  const accountRef = useRef(account);
  useEffect(() => {
    accountRef.current = account;
  });
  useEffect(
    () => () => {
      const order = orderRef.current;
      const now = phaseRef.current;
      if (!order || now.kind !== "widget") return;
      const owner = accountRef.current;
      writePendingManaOrder(owner, { orderId: order.id, network: now.network, startedAt: Date.now(), hint: "closed" }, currency);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only as it goes away; a dialog sells one currency
    [],
  );

  // Where focus falls back to, per network, resolved when the dialog closes. It must be one ref object for the dialog's
  // whole life: the Modal's open and close effect lists its fallback ref in its deps, so a new object would run that
  // effect again, hiding and reopening the dialog. A getter reads the network as the dialog last knew it instead.
  const landedRefs = useRef(returnFocusLanded);
  const landedNow = useRef<TransakNetwork>(network);
  useEffect(() => {
    landedRefs.current = returnFocusLanded;
    landedNow.current =
      phase.kind === "status" ? manaLandedOn(phase.read, phase.network, phase.order?.network) : phase.kind === "widget" ? phase.network : network;
  });
  const [landedFallback] = useState<RefObject<HTMLElement | null>>(() => ({
    get current() {
      return landedRefs.current?.[landedNow.current]?.current ?? null;
    },
  }));

  // An order on its way is read again until it ends, less often once `followMs` has passed, for up to a day. When the node
  // refuses to read it, the dialog says it stopped checking: the MANA may still arrive. Each read keeps what it says (the amount, the network,
  // the transaction). The follow keys on the order alone, so storing a read neither restarts it nor resets its cap.
  const following = phase.kind === "status" && phase.outcome === "pending" && phase.order ? phase.order.id : null;
  // When `orderId`'s follow started: the first time it is asked, unless the order came resumed with its own.
  const startedAt = (orderId: string) => {
    if (startedRef.current?.orderId !== orderId) startedRef.current = { orderId, at: Date.now() };
    return startedRef.current.at;
  };
  // The order is kept from the moment it is followed, not only on close, so a reload while this dialog follows still
  // finds it; with the widget's hint, so whoever reads it next ends it the same way.
  const followNetwork = phase.kind === "status" ? phase.network : network;
  const followHint = phase.kind === "status" ? phase.hint : null;
  useEffect(() => {
    if (!following) return;
    writePendingManaOrder(account, { orderId: following, network: followNetwork, startedAt: startedAt(following), hint: followHint }, currency);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `startedAt` reads a ref
  }, [account, currency, following, followNetwork, followHint]);
  useEffect(() => {
    if (!following) return;
    const update = (change: (now: Extract<Phase, { kind: "status" }>) => Phase) =>
      setPhase((now) => (now.kind === "status" && now.order?.id === following ? change(now) : now));
    const stop = followTransakOrder({
      orderId: following,
      // Past its window an order is only slow: it is read less often while the buyer watches, and its record stays, so
      // closing this offers no second purchase.
      until: startedAt(following) + PENDING_KEEP_MS,
      pollMs,
      slow: { after: startedAt(following) + followMs, pollMs: slowPollMs },
      // The buyer is watching this dialog: it always reads, and other tabs' notices hold off while it does. A read has
      // no bound here and the node's can run near a minute when Transak is slow (a timed-out call retried, a token
      // wait), so its claim holds for the longest backoff plus a poll, 13 polls (65 s). That bound is best effort, and
      // accepted: a read that outlasts it lets another tab's notice take the lapsed lease, and both may then act on the
      // same end. `keep` renews the lease over each wait; a tab closed on the dialog leaves it until then.
      mayRead: () => claimManaFollow(account, following, "dialog", pollMs * (TRANSAK_MAX_BACKOFF_POLLS + 1), { currency }),
      keep: (holdMs) => claimManaFollow(account, following, "dialog", holdMs, { currency }),
      // The buyer watches this dialog, so it acts on the end it read: it takes the lease back first, so a notice that
      // took a lapsed lease meanwhile finds it gone after its own read and leaves the end to this dialog.
      holds: () => claimManaFollow(account, following, "dialog", pollMs * (TRANSAK_MAX_BACKOFF_POLLS + 1), { currency }),
      // Nobody paid an order that still awaits it past its window: no purchase, as for one the buyer closed.
      hint: () => (phaseRef.current.kind === "status" ? phaseRef.current.hint : null) ?? (Date.now() >= startedAt(following) + followMs ? "closed" : null),
      onRead: (order, outcome) => {
        // A closed-on order (resumed from the notice) still awaiting payment: no purchase, as when the widget closes.
        if (outcome === "none") {
          clearPendingManaOrder(account, following, currency);
          // Nobody closed this one: its time ran out, so the dialog says why it ends.
          if (phaseRef.current.kind === "status" && phaseRef.current.hint === null) return update((now) => ({ ...now, outcome: "cancelled", reason: "No payment arrived for this order." }));
          if (unpaidRef.current) retry();
          else onCloseRef.current();
          return;
        }
        const now = phaseRef.current;
        if (now.kind !== "status" || now.order?.id !== following) return;
        const next = applyRead(now, order, outcome);
        update(() => next);
      },
      onStop: () => {
        clearPendingManaOrder(account, following, currency);
        update((now) => ({ ...now, outcome: "untracked" }));
      },
    });
    return () => {
      stop();
      releaseManaFollow(account, following, "dialog", { currency });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `retry` only sets state
  }, [following, account, currency, applyRead, pollMs, slowPollMs, followMs]);

  let step: ShopBuyManaStep;
  if (phase.kind === "intro") {
    step = { kind: "intro", onContinue: () => void open(), busy: phase.busy, error: phase.error };
  } else if (phase.kind === "widget") {
    step = { kind: "widget", url: phase.url, waiting: phase.waiting, frameRef };
  } else {
    const delivered = manaLandedOn(phase.read, phase.network, phase.order?.network);
    const asAsked = currency === "MANA" || phase.read.cryptoCurrency === currency;
    step = {
      kind: "status",
      outcome: phase.outcome === "completed" && !asAsked ? "unconfirmed" : phase.outcome,
      network: delivered,
      amount: asAsked ? phase.read.cryptoAmount : undefined,
      txHref: explorerFor(delivered, phase.read.transactionHash),
      reason: phase.reason,
      onViewBalance,
      // No new purchase while this one may still deliver.
      onRetry: phase.outcome === "pending" || phase.outcome === "completed" || phase.outcome === "untracked" ? undefined : retry,
    };
  }
  return (
    <ShopBuyManaDialog
      currency={currency}
      step={step}
      onClose={onClose}
      returnFocusRef={returnFocusRef}
      returnFocusFallbackRef={returnFocusLanded ? landedFallback : returnFocusFallbackRef}
    />
  );
}
