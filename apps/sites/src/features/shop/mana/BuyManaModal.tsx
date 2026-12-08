// Buy MANA by card with Transak: the network and the amount, Transak's widget in a frame, then the order followed to
// its end. The node holds the partner key and makes the widget URL; the order is read signed, since only its wallet
// may read it.
// from: decentraland-dapps@965326d:src/containers/BuyManaWithFiatModal (the flow) and src/modules/gateway/transak
// (the widget's events and the order statuses). decentraland-dapps: Apache-2.0, Copyright Decentraland Foundation.

import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";

import { ShopBuyManaDialog, buyManaAmount, type ShopBuyManaOutcome, type ShopBuyManaStep } from "@dcl/one-ui";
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

type Phase =
  | { kind: "choose"; busy: boolean; error: string | null }
  | { kind: "widget"; url: string }
  | { kind: "status"; outcome: ShopBuyManaOutcome; order: TransakOrderEvent | null; txHash: string | null; reason: string | null };

/** Where the MANA goes: the order's own network once the widget says it (the buyer may change it there), else the pick. */
function deliveredNetwork(order: TransakOrderEvent | null, picked: TransakNetwork): TransakNetwork {
  return order?.network === "ethereum" || order?.network === "polygon" ? order.network : picked;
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
 * The Buy MANA dialog for `account`, which receives the MANA. `network` is the one picked first (the wallets page's
 * card passes its own). Close stops following the order; the MANA still arrives, and the balances show it on their
 * next read.
 */
export default function BuyManaModal({
  account,
  network: initial = "polygon",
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
  const [network, setNetwork] = useState<TransakNetwork>(initial);
  const [amount, setAmount] = useState("");
  const [phase, setPhase] = useState<Phase>({ kind: "choose", busy: false, error: null });
  const frameRef = useRef<HTMLIFrameElement>(null);
  // The order the widget created, kept apart from the phase: its successful and failed events may not repeat the id.
  const orderRef = useRef<TransakOrderEvent | null>(null);

  const open = async () => {
    const fiatAmount = buyManaAmount(amount);
    if (fiatAmount === null) return;
    setPhase({ kind: "choose", busy: true, error: null });
    try {
      const url = await fetchTransakWidgetUrl(
        { walletAddress: account, defaultNetwork: network, fiatAmount, fiatCurrency: "USD", productsAvailed: "BUY" },
        sitesShopClient(),
      );
      orderRef.current = null;
      setPhase({ kind: "widget", url });
    } catch (error) {
      // The node answers 503 without the Transak settings, and 500 for any other failure, Transak refusing the amount
      // included, so the copy names the limits rather than promising that trying again helps.
      const off = isShopApiError(error) && error.status === 503;
      setPhase({
        kind: "choose",
        busy: false,
        error: off
          ? "Card purchases aren't available right now."
          : "Transak couldn't open its checkout for this purchase. Its limits depend on the amount, your country and your card.",
      });
    }
  };

  // The widget's messages, only from its own frame and origin. A layout effect, so the listener is in place in the same
  // commit that puts the frame in the page: there is no moment when the frame exists and nothing hears it.
  const widgetUrl = phase.kind === "widget" ? phase.url : null;
  useLayoutEffect(() => {
    if (!widgetUrl) return;
    const origin = new URL(widgetUrl).origin;
    // The widget closed on an order it named: only the node knows whether it was paid (the widget may close before it
    // reports a payment), so one signed read decides. Waiting for payment is no purchase: back to the amount. Anything
    // else, a read that failed included, is followed, so a paid order never sends the buyer back to Continue.
    const settleClose = async (order: TransakOrderEvent) => {
      setPhase({ kind: "choose", busy: true, error: null });
      let awaiting = false;
      try {
        awaiting = isTransakAwaitingPayment((await fetchTransakOrder(order.id, sitesShopClient())).status);
      } catch {
        awaiting = false;
      }
      if (awaiting) {
        orderRef.current = null;
        setPhase({ kind: "choose", busy: false, error: null });
      } else {
        setPhase({ kind: "status", outcome: "pending", order, txHash: null, reason: null });
      }
    };
    const listen = (event: MessageEvent) => {
      if (event.origin !== origin || !frameRef.current || event.source !== frameRef.current.contentWindow) return;
      const read = readTransakMessage(event.data);
      if (!read) return;
      if (read.kind === "closed") {
        // Closed from inside the widget before any order: back to the amount. With an order, the node decides.
        if (orderRef.current) void settleClose(orderRef.current);
        else setPhase({ kind: "choose", busy: false, error: null });
        return;
      }
      const order = read.order ? mergeOrder(orderRef.current, read.order) : orderRef.current;
      orderRef.current = order;
      if (read.kind === "order-created") return;
      // A payment the widget reports for an order it never named can't be followed: say so rather than spin.
      const outcome: ShopBuyManaOutcome =
        read.kind === "order-successful" ? (order ? "pending" : "untracked") : read.kind === "order-failed" ? "failed" : "cancelled";
      setPhase({ kind: "status", outcome, order, txHash: null, reason: null });
    };
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, [widgetUrl]);

  // An order on its way is read again until it ends, the node refuses to read it, or `followMs` passes. Then the
  // dialog says it stopped checking: the MANA may still arrive.
  const following = phase.kind === "status" && phase.outcome === "pending" && phase.order ? phase.order.id : null;
  const delivered = deliveredNetwork(phase.kind === "status" ? phase.order : null, network);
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

  const retry = () => {
    orderRef.current = null;
    setPhase({ kind: "choose", busy: false, error: null });
  };

  const step: ShopBuyManaStep =
    phase.kind === "choose"
      ? { kind: "choose", network, amount, onNetwork: setNetwork, onAmount: setAmount, onContinue: () => void open(), busy: phase.busy, error: phase.error }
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
