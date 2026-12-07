// The Transak card on-ramp as the web Shop drives it: the networks MANA is bought on, what an order's status means for
// the buyer, and the messages the embedded widget posts to its page.
// from: decentraland-dapps@965326d:src/modules/gateway/transak/{Transak.ts,types.ts} (the status mapping, the widget's
// events); @transak/transak-sdk@4.0.0 (the iframe's `{ event_id, data }` messages). decentraland-dapps: Apache-2.0,
// Copyright Decentraland Foundation.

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
