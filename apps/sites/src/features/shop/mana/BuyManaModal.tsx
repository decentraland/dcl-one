// Buy MANA by card with Transak: the introduction, Transak's widget in a frame (it asks for the amount), then the order
// followed to its end. The node holds the partner key and makes the widget URL; the order is read signed, since only its
// wallet may read it, and only that read says how the order goes: the widget's messages are hints.
// from: decentraland-dapps@965326d:src/containers/BuyManaWithFiatModal (the flow) and src/modules/gateway/transak
// (the widget's events and the order statuses). decentraland-dapps: Apache-2.0, Copyright Decentraland Foundation.

import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";

import { ShopBuyManaDialog, type ShopBuyManaOutcome, type ShopBuyManaStep } from "@dcl/one-ui";
import { isShopApiError } from "@shop/api/client";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { selectEthereumChain, selectSettlementChain } from "@shop/checkout/chain/selection";
import { fetchTransakOrder, fetchTransakWidgetUrl, type TransakOrderStatus } from "@shop/checkout/lib/api";
import {
  TRANSAK_FOLLOW_MS,
  isTransakAwaitingPayment,
  readTransakMessage,
  transakOrderReadRetry,
  transakOutcome,
  type TransakNetwork,
  type TransakOrderEvent,
} from "@shop/checkout/lib/transak";
import { shopChainEnvironment } from "@web-core/shop-chain-env";

import { sitesShopClient } from "@/data/lib/auth/shop-client";
import { invalidateAfterManaDelivered } from "@/data/lib/shop/transak";

/** How often an order on its way is read again. */
export const ORDER_POLL_MS = 5_000;

/** What the node's signed order read has said so far: the dialog shows only this. */
type OrderRead = Pick<TransakOrderStatus, "cryptoAmount" | "network" | "transactionHash">;

/** The dialog's state. `widget` and `status` keep the network Transak was opened with. */
type Phase =
  | { kind: "intro"; busy: boolean; error: string | null }
  | { kind: "widget"; url: string | null; network: TransakNetwork; waiting?: string }
  | {
      kind: "status";
      outcome: ShopBuyManaOutcome;
      order: TransakOrderEvent | null;
      read: OrderRead;
      reason: string | null;
      network: TransakNetwork;
      /** What the widget's message said when it named the order: a failure or a cancellation, or null (success, a close). */
      hint: "failed" | "cancelled" | null;
    };

/**
 * Where the MANA lands: the node's order read once it says it, else the widget's hint (the buyer may switch networks
 * inside Transak), else the network Transak was opened with. It picks the mark, the explorer and the balances refreshed.
 */
function deliveredNetwork(read: OrderRead, order: TransakOrderEvent | null, opened: TransakNetwork): TransakNetwork {
  if (read.network) return read.network;
  return order?.network === "ethereum" || order?.network === "polygon" ? order.network : opened;
}

/** One order's events read together: a later event's known fields over the earlier ones, a field it omits kept. */
function mergeOrder(known: TransakOrderEvent | null, next: TransakOrderEvent): TransakOrderEvent {
  if (!known || known.id !== next.id) return next;
  const merged: TransakOrderEvent = { ...known };
  if (next.status !== undefined) merged.status = next.status;
  if (next.cryptoAmount !== undefined) merged.cryptoAmount = next.cryptoAmount;
  if (next.network !== undefined) merged.network = next.network;
  return merged;
}

/** A later read's known fields over the earlier ones; a field it omits is kept. */
function mergeRead(known: OrderRead, next: TransakOrderStatus): OrderRead {
  return {
    cryptoAmount: next.cryptoAmount ?? known.cryptoAmount,
    network: next.network ?? known.network,
    transactionHash: next.transactionHash ?? known.transactionHash,
  };
}

/** The delivery on the network's explorer; `explorerTxUrl` builds it only for a well-formed 0x hash. */
function explorerFor(network: TransakNetwork, hash: string | null | undefined): string | null {
  if (!hash) return null;
  const environment = shopChainEnvironment();
  return explorerTxUrl(network === "ethereum" ? selectEthereumChain(environment) : selectSettlementChain(environment), hash);
}

/**
 * The Buy MANA dialog for `account`, which receives the MANA, opening Transak on `network` (the LAND notice's Ethereum,
 * a wallet card's own). It starts on the introduction; Continue opens Transak, which asks for the amount. Closing
 * Transak without a purchase closes the dialog. Close stops following an order; the MANA still arrives, and the
 * balances show it on their next read.
 */
export default function BuyManaModal({
  account,
  network,
  onClose,
  onViewBalance,
  pollMs = ORDER_POLL_MS,
  followMs = TRANSAK_FOLLOW_MS,
}: {
  account: string;
  network: TransakNetwork;
  onClose: () => void;
  /** Where "You're all set!" sends the buyer to see the MANA; without it the dialog offers only Continue shopping. */
  onViewBalance?: () => void;
  /** How often an order on its way is read again (tests shorten it). */
  pollMs?: number;
  /** How long one order is followed before the dialog stops checking (tests shorten it). */
  followMs?: number;
}) {
  const queryClient = useContext(QueryClientContext);
  const [phase, setPhase] = useState<Phase>({ kind: "intro", busy: false, error: null });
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

  const open = async () => {
    orderRef.current = null;
    setPhase({ kind: "intro", busy: true, error: null });
    try {
      const url = await fetchTransakWidgetUrl(
        { walletAddress: account, defaultNetwork: network, productsAvailed: "BUY" },
        sitesShopClient(),
      );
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

  // No purchase was made: the dialog closes, as the old marketplace's did when its widget closed.
  const noPurchase = () => {
    orderRef.current = null;
    onCloseRef.current();
  };

  // The widget's messages, only from its own frame and origin. A layout effect, so the listener is in place in the same
  // commit that puts the frame in the page: there is no moment when the frame exists and nothing hears it.
  const widgetUrl = phase.kind === "widget" ? phase.url : null;
  const widgetNetwork = phase.kind === "widget" ? phase.network : network;
  useLayoutEffect(() => {
    if (!widgetUrl) return;
    const origin = new URL(widgetUrl).origin;
    const opened = widgetNetwork;
    const follow = (order: TransakOrderEvent, hint: "failed" | "cancelled" | null = null) =>
      setPhase({ kind: "status", outcome: "pending", order, read: {}, reason: null, network: opened, hint });
    // The widget closed on an order it named: only the node knows whether it was paid (the widget may close before it
    // reports a payment), so one signed read decides. Waiting for payment is no purchase. Anything else, a read that
    // failed included, is followed, so a paid order never offers a second purchase. While the read runs, the frame
    // leaves (its listener with it), so a second close can't start a second read.
    const settleClose = async (order: TransakOrderEvent) => {
      setPhase({ kind: "widget", url: null, network: opened, waiting: "Checking your order" });
      let awaiting = false;
      try {
        awaiting = isTransakAwaitingPayment((await fetchTransakOrder(order.id, sitesShopClient())).status);
      } catch {
        awaiting = false;
      }
      // Closed while the read ran: the answer is for a dialog that is gone (its onClose would close a newer one).
      if (!alive.current) return;
      if (awaiting) noPurchase();
      else follow(order);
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
  }, [widgetUrl, widgetNetwork]);

  // An order on its way is read again until it ends, the node refuses to read it, or `followMs` passes. Then the
  // dialog says it stopped checking: the MANA may still arrive. Each read keeps what it says (the amount, the network,
  // the transaction). The follow keys on the order alone, so storing a read neither restarts it nor resets its cap.
  const following = phase.kind === "status" && phase.outcome === "pending" && phase.order ? phase.order.id : null;
  const phaseRef = useRef(phase);
  useEffect(() => {
    phaseRef.current = phase;
  });
  useEffect(() => {
    if (!following) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    const until = Date.now() + followMs;
    const update = (change: (now: Extract<Phase, { kind: "status" }>) => Phase) =>
      setPhase((now) => (now.kind === "status" && now.order?.id === following ? change(now) : now));
    const read = async () => {
      let delay = pollMs;
      try {
        const order = await fetchTransakOrder(following, sitesShopClient());
        if (stopped) return;
        failures = 0;
        // The widget said the payment failed or was cancelled, and the node's order still awaits a payment: nothing was
        // paid, so the order ends as the widget said, with another try. (The same read after a close means no purchase.)
        // Any other status is followed as usual: a failure message with a PROCESSING read may still deliver.
        const hint = phaseRef.current.kind === "status" ? phaseRef.current.hint : null;
        const status = transakOutcome(order.status);
        const outcome = status === "pending" && hint && isTransakAwaitingPayment(order.status) ? hint : status;
        update((now) => ({
          ...now,
          read: mergeRead(now.read, order),
          ...(outcome === "pending" ? null : { outcome, reason: order.errorMessage ?? null }),
        }));
        if (outcome !== "pending") {
          if (outcome === "completed" && queryClient) {
            const now = phaseRef.current;
            const opened = now.kind === "status" ? now.network : network;
            const known = now.kind === "status" ? mergeRead(now.read, order) : mergeRead({}, order);
            invalidateAfterManaDelivered(queryClient, account, deliveredNetwork(known, now.kind === "status" ? now.order : null, opened));
          }
          return;
        }
      } catch (error) {
        if (stopped) return;
        failures += 1;
        const next = transakOrderReadRetry(isShopApiError(error) ? error.status : null, failures, pollMs);
        if (next.kind === "stop") {
          update((now) => ({ ...now, outcome: "untracked" }));
          return;
        }
        delay = next.delayMs;
      }
      if (stopped) return;
      if (Date.now() + delay > until) {
        update((now) => ({ ...now, outcome: "untracked" }));
        return;
      }
      timer = setTimeout(() => void read(), delay);
    };
    void read();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [following, account, network, queryClient, pollMs, followMs]);

  // Another try after an order that ended without MANA: back to the introduction.
  const retry = () => {
    orderRef.current = null;
    setPhase({ kind: "intro", busy: false, error: null });
  };

  let step: ShopBuyManaStep;
  if (phase.kind === "intro") {
    step = { kind: "intro", onContinue: () => void open(), busy: phase.busy, error: phase.error };
  } else if (phase.kind === "widget") {
    step = { kind: "widget", url: phase.url, waiting: phase.waiting, frameRef };
  } else {
    const delivered = deliveredNetwork(phase.read, phase.order, phase.network);
    step = {
      kind: "status",
      outcome: phase.outcome,
      network: delivered,
      manaAmount: phase.read.cryptoAmount,
      txHref: explorerFor(delivered, phase.read.transactionHash),
      reason: phase.reason,
      onViewBalance,
      // No new purchase while this one may still deliver.
      onRetry: phase.outcome === "pending" || phase.outcome === "completed" || phase.outcome === "untracked" ? undefined : retry,
    };
  }
  return <ShopBuyManaDialog step={step} onClose={onClose} />;
}
