import { describe, expect, it } from "vitest";

import { isTransakOrderId, readTransakMessage, transakOutcome } from "./transak";

describe("transakOutcome", () => {
  it("reads every status still in flight as pending, an unknown one included", () => {
    for (const status of ["AWAITING_PAYMENT_FROM_USER", "PAYMENT_DONE_MARKED_BY_USER", "PROCESSING", "PENDING_DELIVERY_FROM_TRANSAK", "ON_HOLD_PENDING_DELIVERY_FROM_TRANSAK", "NEW_STATUS", undefined])
      expect(transakOutcome(status)).toBe("pending");
  });

  it("reads the ends as the buyer sees them: an expired order failed", () => {
    expect(transakOutcome("COMPLETED")).toBe("completed");
    expect(transakOutcome("REFUNDED")).toBe("refunded");
    expect(transakOutcome("CANCELLED")).toBe("cancelled");
    expect(transakOutcome("FAILED")).toBe("failed");
    expect(transakOutcome("EXPIRED")).toBe("failed");
  });
});

describe("isTransakOrderId", () => {
  it("accepts only the ids the node's order read accepts", () => {
    expect(isTransakOrderId("2b6c1c1f-8d6d-4f4a-9a0b-3e1f2d6c7a8b")).toBe(true);
    expect(isTransakOrderId("")).toBe(false);
    expect(isTransakOrderId("a/b")).toBe(false);
    expect(isTransakOrderId("x".repeat(65))).toBe(false);
    expect(isTransakOrderId(42)).toBe(false);
  });
});

describe("readTransakMessage", () => {
  it("reads the order events, with the order as data or wrapped in status", () => {
    expect(readTransakMessage({ event_id: "TRANSAK_ORDER_CREATED", data: { id: "o-1", status: "AWAITING_PAYMENT_FROM_USER", cryptoAmount: 512.5, network: "polygon" } })).toEqual({
      kind: "order-created",
      order: { id: "o-1", status: "AWAITING_PAYMENT_FROM_USER", cryptoAmount: 512.5, network: "polygon" },
    });
    expect(readTransakMessage({ event_id: "TRANSAK_ORDER_SUCCESSFUL", data: { status: { id: "o-1", status: "PROCESSING" } } })).toEqual({
      kind: "order-successful",
      order: { id: "o-1", status: "PROCESSING", cryptoAmount: undefined, network: undefined },
    });
    expect(readTransakMessage({ event_id: "TRANSAK_ORDER_FAILED", data: {} })).toEqual({ kind: "order-failed", order: null });
    expect(readTransakMessage({ event_id: "TRANSAK_ORDER_CANCELLED", data: { id: "bad/id" } })).toEqual({ kind: "order-cancelled", order: null });
  });

  it("reads the widget's close, and nothing else", () => {
    expect(readTransakMessage({ event_id: "TRANSAK_WIDGET_CLOSE" })).toEqual({ kind: "closed" });
    expect(readTransakMessage({ event_id: "TRANSAK_WIDGET_INITIALISED" })).toBeNull();
    expect(readTransakMessage({ type: "webpackOk" })).toBeNull();
    expect(readTransakMessage("TRANSAK_WIDGET_CLOSE")).toBeNull();
    expect(readTransakMessage(null)).toBeNull();
  });
});
