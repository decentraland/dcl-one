// The Transak card on-ramp as the web Shop drives it: the networks MANA is bought on, what an order's status means for
// the buyer, and the messages the embedded widget posts to its page.
// from: decentraland-dapps@965326d:src/modules/gateway/transak/{Transak.ts,types.ts} (the status mapping, the widget's
// events); @transak/transak-sdk@4.0.0 (the iframe's `{ event_id, data }` messages). decentraland-dapps: Apache-2.0,
// Copyright Decentraland Foundation.

import { formatMana, parseManaInput } from "../../model/money";

/** Where the bought MANA lands: Transak's network names, which are also the wallet's. */
export type TransakNetwork = "ethereum" | "polygon";

/** An order as the buyer sees it: still on its way, delivered, or ended without MANA. */
export type TransakOutcome = "pending" | "completed" | "failed" | "cancelled" | "refunded";

/**
 * A Transak order status read as an outcome, as decentraland-dapps' gateway did: awaiting payment, paid, processing and
 * the pending deliveries are on their way; EXPIRED reads as failed; an unknown status is still on its way.
 */
export function transakOutcome(status: string | null | undefined): TransakOutcome {
  switch (status) {
    case "COMPLETED":
      return "completed";
    case "REFUNDED":
      return "refunded";
    case "CANCELLED":
      return "cancelled";
    case "FAILED":
    case "EXPIRED":
      return "failed";
    default:
      return "pending";
  }
}

/**
 * Whether an order the widget created is still waiting for the buyer to pay: closing the widget then means no
 * purchase. An order with no status yet counts as waiting, since only a payment moves it on.
 */
export function isTransakAwaitingPayment(status: string | null | undefined): boolean {
  return status === undefined || status === null || status === "AWAITING_PAYMENT_FROM_USER";
}

/** The order ids the node's order read accepts (`is_order_id` in services/catalyst/shop/src/market/transak.rs). */
const ORDER_ID = /^[A-Za-z0-9-]{1,64}$/;

export function isTransakOrderId(id: unknown): id is string {
  return typeof id === "string" && ORDER_ID.test(id);
}

/** What the widget says about an order in its messages: its id, and what it was bought for when it says so. */
export type TransakOrderEvent = { id: string; status?: string; cryptoAmount?: number; network?: string };

export type TransakWidgetEvent =
  | { kind: "order-created" | "order-successful" | "order-failed" | "order-cancelled"; order: TransakOrderEvent | null }
  | { kind: "closed" };

const ORDER_EVENTS: Record<string, Exclude<TransakWidgetEvent["kind"], "closed">> = {
  TRANSAK_ORDER_CREATED: "order-created",
  TRANSAK_ORDER_SUCCESSFUL: "order-successful",
  TRANSAK_ORDER_FAILED: "order-failed",
  TRANSAK_ORDER_CANCELLED: "order-cancelled",
};

/** The order in an event's `data`: the order itself, or wrapped in `status` as some widget versions send it. */
function orderOf(data: unknown): TransakOrderEvent | null {
  const raw = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  const order = raw && raw.status && typeof raw.status === "object" ? (raw.status as Record<string, unknown>) : raw;
  if (!order || !isTransakOrderId(order.id)) return null;
  return {
    id: order.id,
    status: typeof order.status === "string" ? order.status : undefined,
    cryptoAmount: typeof order.cryptoAmount === "number" && Number.isFinite(order.cryptoAmount) ? order.cryptoAmount : undefined,
    network: typeof order.network === "string" ? order.network : undefined,
  };
}

/**
 * A widget message read as an event, or null for anything else (the SDK's `{ event_id, data }`). The caller checks that
 * the message came from the widget's own frame and origin before reading it.
 */
export function readTransakMessage(message: unknown): TransakWidgetEvent | null {
  if (!message || typeof message !== "object") return null;
  const { event_id: id, data } = message as { event_id?: unknown; data?: unknown };
  if (id === "TRANSAK_WIDGET_CLOSE") return { kind: "closed" };
  const kind = typeof id === "string" ? ORDER_EVENTS[id] : undefined;
  return kind ? { kind, order: orderOf(data) } : null;
}

/** How long a dialog follows one order before it stops and says the MANA still arrives. */
export const TRANSAK_FOLLOW_MS = 30 * 60_000;

/** The longest wait between two reads after failures, in polls (12 × 5 s = 1 min). */
const MAX_BACKOFF_POLLS = 12;

/**
 * The order read's refusals that asking again can't fix: an id the node rejects (400), a signer that is not the order's
 * wallet or whose identity expired (401, 403), an order Transak doesn't know (404).
 */
const FINAL_READ_STATUSES = new Set([400, 401, 403, 404]);

/** What to do after an order read failed: stop following, or read again after `delayMs`. */
export type TransakOrderReadRetry = { kind: "stop" } | { kind: "retry"; delayMs: number };

/**
 * After the `failures`-th failed order read in a row (1 for the first), with the node's HTTP `status` or null for a
 * network error: stop on a refusal that can't change, else read again after an exponential backoff from `pollMs` (×2,
 * ×4, ×8...) capped at one minute's worth of polls.
 */
export function transakOrderReadRetry(status: number | null, failures: number, pollMs: number): TransakOrderReadRetry {
  if (status !== null && FINAL_READ_STATUSES.has(status)) return { kind: "stop" };
  const polls = Math.min(2 ** Math.max(1, failures), MAX_BACKOFF_POLLS);
  return { kind: "retry", delayMs: pollMs * polls };
}

/**
 * The MANA an order bought, as the buyer receives it: grouped and floored to the cent, never rounded up ("12.341" reads
 * "12.34", and "12.35" stays "12.35"). The amount goes through its decimal text, so a binary float can't drop a cent.
 * Null for anything that isn't a positive finite amount.
 */
export function transakManaFigure(amount: number): string | null {
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const wei = parseManaInput(amount.toFixed(6));
  return wei === null ? null : formatMana(wei, { group: true, decimals: 2 });
}
