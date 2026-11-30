import { describe, expect, it, vi } from "vitest";

import { checkClockSync, isClockSynchronized, MAX_CLOCK_AHEAD_MS, MAX_CLOCK_BEHIND_MS } from "./clock-sync";

const NOW = Date.parse("2026-11-30T12:00:00Z");

describe("isClockSynchronized", () => {
  it("allows the device half the relay's 60 s window behind, and upstream's five minutes ahead", () => {
    expect(isClockSynchronized(NOW, NOW)).toBe(true);
    expect(isClockSynchronized(NOW + MAX_CLOCK_BEHIND_MS, NOW)).toBe(true);
    expect(isClockSynchronized(NOW + MAX_CLOCK_BEHIND_MS + 1, NOW)).toBe(false);
    expect(isClockSynchronized(NOW - MAX_CLOCK_AHEAD_MS, NOW)).toBe(true);
    expect(isClockSynchronized(NOW - MAX_CLOCK_AHEAD_MS - 1, NOW)).toBe(false);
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
});
