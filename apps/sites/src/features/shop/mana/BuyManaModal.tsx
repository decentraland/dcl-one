// Buy MANA by card with Transak: the network and the amount, Transak's widget in a frame, then the order followed to
// its end. The node holds the partner key and makes the widget URL; the order is read signed, since only its wallet
// may read it.
// from: decentraland-dapps@965326d:src/containers/BuyManaWithFiatModal (the flow) and src/modules/gateway/transak
// (the widget's events and the order statuses). decentraland-dapps: Apache-2.0, Copyright Decentraland Foundation.

import { useContext, useEffect, useRef, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";

import { ShopBuyManaDialog, buyManaAmount, type ShopBuyManaOutcome, type ShopBuyManaStep } from "@dcl/one-ui";
import { isShopApiError } from "@shop/api/client";
import { explorerTxUrl } from "@shop/checkout/chain/explorer";
import { selectEthereumChain, selectSettlementChain } from "@shop/checkout/chain/selection";
import { fetchTransakOrder, fetchTransakWidgetUrl } from "@shop/checkout/lib/api";
import { readTransakMessage, transakOutcome, type TransakNetwork, type TransakOrderEvent } from "@shop/checkout/lib/transak";
import { MANA_BALANCE_QUERY_KEY } from "@shop/credits/mana-balance-query";
import { shopChainEnvironment } from "@web-core/shop-chain-env";

import { accountKeys } from "@/data/lib/account/queries";
import { sitesShopClient } from "@/data/lib/auth/shop-client";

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
}: {
  account: string;
  network?: TransakNetwork;
  onClose: () => void;
  /** How often an order on its way is read again (tests shorten it). */
  pollMs?: number;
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
      const off = isShopApiError(error) && error.status === 503;
      setPhase({
        kind: "choose",
        busy: false,
        error: off ? "Card purchases aren't available right now." : "Transak couldn't open. Try again in a moment.",
      });
    }
  };

  // The widget's messages, only from its own frame and origin.
  const widgetUrl = phase.kind === "widget" ? phase.url : null;
  useEffect(() => {
    if (!widgetUrl) return;
    const origin = new URL(widgetUrl).origin;
    const listen = (event: MessageEvent) => {
      if (event.origin !== origin || !frameRef.current || event.source !== frameRef.current.contentWindow) return;
      const read = readTransakMessage(event.data);
      if (!read) return;
      if (read.kind === "closed") {
        // Closed from inside the widget: an order it created is followed; with none, back to the amount.
        setPhase(orderRef.current ? { kind: "status", outcome: "pending", order: orderRef.current, txHash: null, reason: null } : { kind: "choose", busy: false, error: null });
        return;
      }
      const order = read.order ? mergeOrder(orderRef.current, read.order) : orderRef.current;
      orderRef.current = order;
      if (read.kind === "order-created") return;
      const outcome: ShopBuyManaOutcome = read.kind === "order-successful" ? "pending" : read.kind === "order-failed" ? "failed" : "cancelled";
      setPhase({ kind: "status", outcome, order, txHash: null, reason: null });
    };
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, [widgetUrl]);

  // An order on its way is read again until it ends.
  const following = phase.kind === "status" && phase.outcome === "pending" && phase.order ? phase.order.id : null;
  const delivered = deliveredNetwork(phase.kind === "status" ? phase.order : null, network);
  useEffect(() => {
    if (!following) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      try {
        const order = await fetchTransakOrder(following, sitesShopClient());
        if (stopped) return;
        const outcome = transakOutcome(order.status);
        if (outcome !== "pending") {
          setPhase((now) =>
            now.kind === "status" && now.order?.id === following ? { ...now, outcome, txHash: order.transactionHash ?? null, reason: order.errorMessage ?? null } : now,
          );
          if (outcome === "completed" && queryClient) {
            void queryClient.invalidateQueries({ queryKey: [MANA_BALANCE_QUERY_KEY] });
            void queryClient.invalidateQueries({ queryKey: accountKeys.manaBalance(account, delivered) });
            void queryClient.invalidateQueries({ queryKey: accountKeys.manaTransfers(account, delivered) });
          }
          return;
        }
      } catch {
        // A read that failed is tried again: the order is still somewhere on its way.
      }
      if (!stopped) timer = setTimeout(() => void read(), pollMs);
    };
    void read();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [following, account, delivered, queryClient, pollMs]);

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
            onRetry: phase.outcome === "pending" || phase.outcome === "completed" ? undefined : retry,
          };
  return <ShopBuyManaDialog step={step} onClose={onClose} />;
}
