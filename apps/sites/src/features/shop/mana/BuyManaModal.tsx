// Buy MANA by card with Transak: Transak's widget in a frame (it asks for the amount), then the order followed to its
// end. The node holds the partner key and makes the widget URL; the order is read signed, since only its wallet may
// read it.
// from: decentraland-dapps@965326d:src/containers/BuyManaWithFiatModal (the flow) and src/modules/gateway/transak
// (the widget's events and the order statuses). decentraland-dapps: Apache-2.0, Copyright Decentraland Foundation.

import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";

import { ShopBuyManaDialog, type ShopBuyManaOutcome, type ShopBuyManaStep } from "@dcl/one-ui";
import { isShopApiError } from "@shop/api/client";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { selectEthereumChain, selectSettlementChain } from "@shop/checkout/chain/selection";
import { fetchTransakOrder, fetchTransakWidgetUrl } from "@shop/checkout/lib/api";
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

/** The dialog's state. `widget` and `status` keep the network Transak was opened with. */
type Phase =
  | { kind: "choose"; busy: boolean; error: string | null }
  | { kind: "widget"; url: string | null; network: TransakNetwork }
  | {
      kind: "status";
      outcome: ShopBuyManaOutcome;
      order: TransakOrderEvent | null;
      txHash: string | null;
      reason: string | null;
      network: TransakNetwork;
    };

/**
 * Where the MANA goes: the order's own network once the widget says it (the buyer may change it there), else the one
 * Transak was opened with.
 */
function deliveredNetwork(order: TransakOrderEvent | null, opened: TransakNetwork): TransakNetwork {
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

function explorerFor(network: TransakNetwork, hash: string | null): string | null {
  if (!hash) return null;
  const environment = shopChainEnvironment();
  return explorerTxUrl(network === "ethereum" ? selectEthereumChain(environment) : selectSettlementChain(environment), hash);
}

/**
 * The Buy MANA dialog for `account`, which receives the MANA. With a `network` (the LAND notice's Ethereum, a wallet
 * card's own), it opens Transak's widget at once, as the old marketplace did, and Transak asks for the amount; closing
 * the widget without buying closes the dialog. Without one, it asks for the network first. Close stops following an
 * order; the MANA still arrives, and the balances show it on their next read.
 */
export default function BuyManaModal({
  account,
  network: given,
  onClose,
  pollMs = ORDER_POLL_MS,
  followMs = TRANSAK_FOLLOW_MS,
}: {
  account: string;
  network?: TransakNetwork;
  onClose: () => void;
  /** How often an order on its way is read again (tests shorten it). */
  pollMs?: number;
  /** How long one order is followed before the dialog stops checking (tests shorten it). */
  followMs?: number;
}) {
  const queryClient = useContext(QueryClientContext);
  const direct = given !== undefined;
  const [network, setNetwork] = useState<TransakNetwork>(given ?? "polygon");
  const [phase, setPhase] = useState<Phase>(() =>
    given ? { kind: "widget", url: null, network: given } : { kind: "choose", busy: false, error: null },
  );
  const frameRef = useRef<HTMLIFrameElement>(null);
  // The order the widget created, kept apart from the phase: its successful and failed events may not repeat the id.
  const orderRef = useRef<TransakOrderEvent | null>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  const open = async (opened: TransakNetwork) => {
    orderRef.current = null;
    setPhase(direct ? { kind: "widget", url: null, network: opened } : { kind: "choose", busy: true, error: null });
    try {
      const url = await fetchTransakWidgetUrl(
        { walletAddress: account, defaultNetwork: opened, productsAvailed: "BUY" },
        sitesShopClient(),
      );
      setPhase({ kind: "widget", url, network: opened });
    } catch (error) {
      // The node answers 503 without the Transak settings. Anything else is worth one more try: no amount is sent, so
      // there is nothing Transak could keep refusing.
      const off = isShopApiError(error) && error.status === 503;
      setNetwork(opened);
      setPhase({
        kind: "choose",
        busy: false,
        error: off ? "Card purchases aren't available right now." : "Transak couldn't open its checkout. Try again in a moment.",
      });
    }
  };

  // With a network, Transak opens as soon as the dialog does: once, even where effects run twice in development.
  const openedOnMount = useRef(false);
  useEffect(() => {
    if (!given || openedOnMount.current) return;
    openedOnMount.current = true;
    void open(given);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on mount
  }, []);

  // No purchase was made: the dialog closes when it opened Transak directly, as the old marketplace's did, or goes back
  // to the network otherwise.
  const noPurchase = () => {
    orderRef.current = null;
    if (direct) onCloseRef.current();
    else setPhase({ kind: "choose", busy: false, error: null });
  };

  // The widget's messages, only from its own frame and origin. A layout effect, so the listener is in place in the same
  // commit that puts the frame in the page: there is no moment when the frame exists and nothing hears it.
  const widgetUrl = phase.kind === "widget" ? phase.url : null;
  const widgetNetwork = phase.kind === "widget" ? phase.network : network;
  useLayoutEffect(() => {
    if (!widgetUrl) return;
    const origin = new URL(widgetUrl).origin;
    const opened = widgetNetwork;
    // The widget closed on an order it named: only the node knows whether it was paid (the widget may close before it
    // reports a payment), so one signed read decides. Waiting for payment is no purchase. Anything else, a read that
    // failed included, is followed, so a paid order never offers a second purchase. While the read runs, the frame
    // leaves (its listener with it), so a second close can't start a second read.
    const settleClose = async (order: TransakOrderEvent) => {
      setPhase(direct ? { kind: "widget", url: null, network: opened } : { kind: "choose", busy: true, error: null });
      let awaiting = false;
      try {
        awaiting = isTransakAwaitingPayment((await fetchTransakOrder(order.id, sitesShopClient())).status);
      } catch {
        awaiting = false;
      }
      if (awaiting) noPurchase();
      else setPhase({ kind: "status", outcome: "pending", order, txHash: null, reason: null, network: opened });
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
      // A payment the widget reports for an order it never named can't be followed: say so rather than spin.
      const outcome: ShopBuyManaOutcome =
        read.kind === "order-successful" ? (order ? "pending" : "untracked") : read.kind === "order-failed" ? "failed" : "cancelled";
      setPhase({ kind: "status", outcome, order, txHash: null, reason: null, network: opened });
    };
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `direct` and `noPurchase` read stable values
  }, [widgetUrl, widgetNetwork]);

  // An order on its way is read again until it ends, the node refuses to read it, or `followMs` passes. Then the
  // dialog says it stopped checking: the MANA may still arrive.
  const following = phase.kind === "status" && phase.outcome === "pending" && phase.order ? phase.order.id : null;
  const delivered = deliveredNetwork(phase.kind === "status" ? phase.order : null, phase.kind === "status" ? phase.network : network);
  useEffect(() => {
    if (!following) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    const until = Date.now() + followMs;
    const end = (outcome: ShopBuyManaOutcome, txHash: string | null = null, reason: string | null = null) =>
      setPhase((now) => (now.kind === "status" && now.order?.id === following ? { ...now, outcome, txHash, reason } : now));
    const read = async () => {
      let delay = pollMs;
      try {
        const order = await fetchTransakOrder(following, sitesShopClient());
        if (stopped) return;
        failures = 0;
        const outcome = transakOutcome(order.status);
        if (outcome !== "pending") {
          end(outcome, order.transactionHash ?? null, order.errorMessage ?? null);
          if (outcome === "completed" && queryClient) invalidateAfterManaDelivered(queryClient, account, delivered);
          return;
        }
      } catch (error) {
        if (stopped) return;
        failures += 1;
        const next = transakOrderReadRetry(isShopApiError(error) ? error.status : null, failures, pollMs);
        if (next.kind === "stop") return end("untracked");
        delay = next.delayMs;
      }
      if (stopped) return;
      if (Date.now() + delay > until) return end("untracked");
      timer = setTimeout(() => void read(), delay);
    };
    void read();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [following, account, delivered, queryClient, pollMs, followMs]);

  // Another try after an order that ended without MANA: Transak again with the same network, or the network first.
  const retry = () => {
    orderRef.current = null;
    if (direct && given) void open(given);
    else setPhase({ kind: "choose", busy: false, error: null });
  };

  const step: ShopBuyManaStep =
    phase.kind === "choose"
      ? { kind: "choose", network, onNetwork: setNetwork, onContinue: () => void open(network), busy: phase.busy, error: phase.error }
      : phase.kind === "widget"
        ? { kind: "widget", url: phase.url, frameRef }
        : {
            kind: "status",
            outcome: phase.outcome,
            network: delivered,
            manaAmount: phase.order?.cryptoAmount,
            txHref: explorerFor(delivered, phase.txHash),
            reason: phase.reason,
            // No new purchase while this one may still deliver.
            onRetry: phase.outcome === "pending" || phase.outcome === "completed" || phase.outcome === "untracked" ? undefined : retry,
          };
  return <ShopBuyManaDialog step={step} onClose={onClose} />;
}
