// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ShopApiError } from "@shop/api/client";
import type { TransakOrderStatus } from "@shop/checkout/lib/api";

import { followOutcome, followTransakOrder, manaLandedOn, type FollowTransakOrderOptions } from "./followTransakOrder";

const order = (status: string): TransakOrderStatus => ({ status });

/** A follow whose reads answer, in turn, from `answers` (an Error is thrown); it records every callback. */
function follow(answers: (TransakOrderStatus | Error)[], options: Partial<FollowTransakOrderOptions> = {}) {
  const reads: string[] = [];
  const events: string[] = [];
  const stop = followTransakOrder({
    orderId: "o-1",
    until: Date.now() + 60_000,
    pollMs: 1_000,
    hint: () => null,
    onRead: (read, outcome) => events.push(`read ${read.status} ${outcome}`),
    onStop: (why) => events.push(`stop ${why}`),
    read: async (id) => {
      reads.push(id);
      const answer = answers.shift() ?? order("PROCESSING");
      if (answer instanceof Error) throw answer;
      return answer;
    },
    ...options,
  });
  return { reads, events, stop };
}

describe("followOutcome", () => {
  it("reads the node's status, and ends an order still awaiting payment on the widget's failure or cancellation", () => {
    expect(followOutcome("COMPLETED", null)).toBe("completed");
    expect(followOutcome("PROCESSING", null)).toBe("pending");
    expect(followOutcome("AWAITING_PAYMENT_FROM_USER", null)).toBe("pending");
    expect(followOutcome("AWAITING_PAYMENT_FROM_USER", "failed")).toBe("failed");
    expect(followOutcome(undefined, "cancelled")).toBe("cancelled");
    // A paid order may still deliver, whatever the widget said.
    expect(followOutcome("PROCESSING", "failed")).toBe("pending");
    expect(followOutcome("COMPLETED", "failed")).toBe("completed");
  });

  it("ends an order the dialog went away from as no purchase while it awaits payment, and reads it as usual after", () => {
    expect(followOutcome("AWAITING_PAYMENT_FROM_USER", "closed")).toBe("none");
    expect(followOutcome("PROCESSING", "closed")).toBe("pending");
    expect(followOutcome("COMPLETED", "closed")).toBe("completed");
    expect(followOutcome("FAILED", "closed")).toBe("failed");
  });
});

describe("manaLandedOn", () => {
  it("takes the node's read first, then what the widget said, then the network Transak was opened on", () => {
    expect(manaLandedOn({ network: "polygon" }, "ethereum", "ethereum")).toBe("polygon");
    expect(manaLandedOn({}, "ethereum", "polygon")).toBe("polygon");
    expect(manaLandedOn({}, "ethereum", "solana")).toBe("ethereum");
    expect(manaLandedOn({}, "polygon")).toBe("polygon");
  });
});

describe("followTransakOrder", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads now and every pollMs until the order ends, then stops reading", async () => {
    const { reads, events } = follow([order("PROCESSING"), order("PROCESSING"), order("COMPLETED")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(events).toEqual(["read PROCESSING pending", "read PROCESSING pending", "read COMPLETED completed"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads).toHaveLength(3);
  });

  it("applies the hint it is given to each answer", async () => {
    const { events } = follow([order("AWAITING_PAYMENT_FROM_USER")], { hint: () => "failed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(["read AWAITING_PAYMENT_FROM_USER failed"]);
  });

  it("stops at `until`, which a resumed follow sets in the past or near: no restart of the window", async () => {
    const { reads, events } = follow([], { until: Date.now() + 2_500 });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    // Reads at 0, 1 s and 2 s; a fourth at 3 s would pass `until`.
    expect(reads).toHaveLength(3);
    expect(events.at(-1)).toBe("stop window");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads).toHaveLength(3);
  });

  it("still makes its first read when `until` has passed, and stops after it unless it ended", async () => {
    const late = follow([order("PROCESSING")], { until: Date.now() - 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(late.reads).toHaveLength(1);
    expect(late.events).toEqual(["read PROCESSING pending", "stop window"]);

    const done = follow([order("COMPLETED")], { until: Date.now() - 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(done.events).toEqual(["read COMPLETED completed"]);
  });

  it("backs off after failed reads, and stops for good on a refusal", async () => {
    const backoff = follow([new Error("offline"), new Error("offline"), order("COMPLETED")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(backoff.reads).toHaveLength(1);
    // 2 polls after the first failure, 4 after the second.
    await vi.advanceTimersByTimeAsync(1_999);
    expect(backoff.reads).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(backoff.reads).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(backoff.events).toEqual(["read COMPLETED completed"]);

    const refused = follow([new ShopApiError("forbidden", 403, "/shop-api/v1/transak/orders/o-1")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(refused.events).toEqual(["stop refused"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(refused.reads).toHaveLength(1);
  });

  it("carries a backoff across a restart: the count goes on, and the first read waits for the retry", async () => {
    const backoff = { failures: 0, retryAt: 0, lastReadAt: 0 };
    const first = follow([new Error("offline")], { backoff });
    await vi.advanceTimersByTimeAsync(0);
    expect(backoff).toEqual({ failures: 1, retryAt: Date.now() + 2_000, lastReadAt: Date.now() });
    first.stop();
    await vi.advanceTimersByTimeAsync(500);
    // Restarted 0.5 s into a 2 s wait: it reads at the retry, and a second failure waits 4 polls, not 2.
    const second = follow([new Error("offline"), order("PROCESSING")], { backoff });
    await vi.advanceTimersByTimeAsync(1_499);
    expect(second.reads).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(second.reads).toHaveLength(1);
    expect(backoff.failures).toBe(2);
    await vi.advanceTimersByTimeAsync(3_999);
    expect(second.reads).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(second.reads).toHaveLength(2);
    // An answer clears it.
    expect(backoff).toEqual({ failures: 0, retryAt: 0, lastReadAt: Date.now() });
    second.stop();
  });

  it("starts a restart a poll after the last read, so stopping and starting again reads no sooner", async () => {
    const backoff = { failures: 0, retryAt: 0, lastReadAt: 0 };
    const first = follow([order("PROCESSING")], { backoff });
    await vi.advanceTimersByTimeAsync(0);
    expect(first.reads).toHaveLength(1);
    first.stop();
    await vi.advanceTimersByTimeAsync(300);
    const second = follow([order("PROCESSING")], { backoff });
    await vi.advanceTimersByTimeAsync(699);
    expect(second.reads).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(second.reads).toHaveLength(1);
    second.stop();
    // Long after the last read, a restart reads at once.
    await vi.advanceTimersByTimeAsync(5_000);
    const third = follow([order("PROCESSING")], { backoff });
    await vi.advanceTimersByTimeAsync(0);
    expect(third.reads).toHaveLength(1);
    third.stop();
  });

  it("still makes the first read of a restart whose retry falls past `until`", async () => {
    const backoff = { failures: 3, retryAt: Date.now() + 5_000, lastReadAt: Date.now() - 1_000 };
    const late = follow([order("PROCESSING")], { backoff, until: Date.now() + 1_000 });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(late.reads).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(late.events).toEqual(["read PROCESSING pending", "stop window"]);
  });

  it("reads nothing while it may not, and looks again each poll, past `until` too, to read in the holder's place", async () => {
    let may = false;
    const { reads, events } = follow([order("PROCESSING"), order("PROCESSING")], { mayRead: () => may, until: Date.now() + 5_500 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(reads).toHaveLength(0);
    may = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads).toHaveLength(1);
    may = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads).toHaveLength(1);
    // The holder's lease lapsed past `until`: one read, and the window's stop.
    may = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads).toHaveLength(2);
    expect(events).toEqual(["read PROCESSING pending", "read PROCESSING pending", "stop window"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads).toHaveLength(2);
  });

  it("calls nothing after it is stopped, even for a read already on its way", async () => {
    let answer: (status: TransakOrderStatus) => void = () => undefined;
    const events: string[] = [];
    const stop = followTransakOrder({
      orderId: "o-1",
      until: Date.now() + 60_000,
      pollMs: 1_000,
      hint: () => null,
      onRead: (read) => events.push(read.status),
      onStop: (why) => events.push(why),
      read: () => new Promise((resolve) => (answer = resolve)),
    });
    stop();
    answer(order("COMPLETED"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(events).toEqual([]);
  });
});
