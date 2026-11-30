import { describe, expect, it, vi } from "vitest";

import { checkClockSync, isClockSynchronized, MAX_CLOCK_AHEAD_MS, MAX_CLOCK_BEHIND_MS } from "./clock-sync";

const NOW = Date.parse("2026-11-30T12:00:00Z");

describe("isClockSynchronized", () => {
  it("allows the device half of the relay's 60 s limit on either side", () => {
    expect(isClockSynchronized(NOW, NOW)).toBe(true);
    expect(isClockSynchronized(NOW + MAX_CLOCK_BEHIND_MS, NOW)).toBe(true);
    expect(isClockSynchronized(NOW + MAX_CLOCK_BEHIND_MS + 1, NOW)).toBe(false);
    expect(isClockSynchronized(NOW - MAX_CLOCK_AHEAD_MS, NOW)).toBe(true);
    expect(isClockSynchronized(NOW - MAX_CLOCK_AHEAD_MS - 1, NOW)).toBe(false);
  });

  it("warns a device running a minute or more ahead: the relay refuses a request dated over 60 s in its future", () => {
    for (const ahead of [31_000, 60_000, 2 * 60_000, 4 * 60_000]) {
      expect(isClockSynchronized(NOW - ahead, NOW), `${ahead} ms ahead`).toBe(false);
    }
  });
});

describe("checkClockSync", () => {
  const answer = (body: unknown, status = 200) =>
    vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

  it("reads the relay's time from /health/live", async () => {
    const fetchImpl = answer({ timestamp: Date.now() });
    expect(await checkClockSync("/auth-api/", fetchImpl as unknown as typeof fetch)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledWith("/auth-api/health/live", expect.objectContaining({ cache: "no-store" }));
    expect(await checkClockSync("/auth-api", answer({ timestamp: Date.now() + 2 * 60_000 }) as unknown as typeof fetch)).toBe(false);
  });

  it("never stands in the way when it can't tell: an error, a failed answer, no timestamp", async () => {
    const failing = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(await checkClockSync("/auth-api", failing as unknown as typeof fetch)).toBe(true);
    expect(await checkClockSync("/auth-api", answer({ error: "down" }, 503) as unknown as typeof fetch)).toBe(true);
    expect(await checkClockSync("/auth-api", answer({ timestamp: "soon" }) as unknown as typeof fetch)).toBe(true);
    expect(await checkClockSync("/auth-api", answer(null) as unknown as typeof fetch)).toBe(true);
  });

  it("still checks on a browser without AbortSignal.timeout (Safari before 16), with no deadline", async () => {
    const timeout = AbortSignal.timeout;
    Object.defineProperty(AbortSignal, "timeout", { value: undefined, configurable: true, writable: true });
    try {
      const fetchImpl = answer({ timestamp: Date.now() + 5 * 60_000 });
      expect(await checkClockSync("/auth-api", fetchImpl as unknown as typeof fetch)).toBe(false);
      expect(fetchImpl).toHaveBeenCalledWith("/auth-api/health/live", { cache: "no-store", signal: undefined });
    } finally {
      Object.defineProperty(AbortSignal, "timeout", { value: timeout, configurable: true, writable: true });
    }
  });

  it("lets go of a failed answer's unread body", async () => {
    const res = new Response(JSON.stringify({ error: "down" }), { status: 503 });
    const cancel = vi.spyOn(res.body!, "cancel");
    expect(await checkClockSync("/auth-api", vi.fn(async () => res) as unknown as typeof fetch)).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
  });
});
