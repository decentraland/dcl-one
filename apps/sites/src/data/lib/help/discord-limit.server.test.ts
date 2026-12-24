import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

import { pairingPool } from "../catalyst/pool.server";
import { allowVerification, bucket } from "./discord-limit.server";
import { createInvite } from "./discord.server";

vi.mock("node:crypto", async (importOriginal) => {
  const crypto = await importOriginal<typeof import("node:crypto")>();
  return { ...crypto, randomBytes: vi.fn(crypto.randomBytes) };
});

vi.mock("../catalyst/pool.server", () => ({
  pairingDatabaseUrl: () => process.env.CATALYST_DATABASE_URL,
  pairingPool: vi.fn(),
}));

const config = { sitekey: "test", secret: "test", token: "test", channel: "123456789012345678" };
const verify = (ip: string) => allowVerification(new Request("https://node.example/discord", {
  headers: { "x-forwarded-for": ip },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Discord provider budgets", () => {
  it("shares bounded overflow slots without resetting a network when regular slots reopen", async () => {
    vi.stubEnv("CATALYST_DATABASE_URL", "");
    vi.useFakeTimers();
    vi.mocked(randomBytes).mockClear();
    const check = bucket("test", 2, 120_000);
    // Workers forbid randomness during module initialization.
    expect(randomBytes).not.toHaveBeenCalled();
    for (let i = 0; i < 10_000; i++) await check(String(i));
    vi.advanceTimersByTime(60_000);
    expect(await check("extra")).toBe(true);
    expect(await check("extra")).toBe(true);
    expect(await check("extra")).toBe(false);
    expect(randomBytes).toHaveBeenCalledTimes(1);
    expect(await check("0")).toBe(true);
    expect(await check("0")).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(await check("extra")).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(await check("extra")).toBe(true);
  });

  it("limits verification by network and restores one attempt after two minutes", async () => {
    vi.stubEnv("CATALYST_DATABASE_URL", "");
    vi.useFakeTimers();
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => verify("2001:db8:1:1::" + i)));
    expect(results).toEqual([true, true, true, true, true, false]);
    expect(await verify("2001:db8:1:2::1")).toBe(true);
    vi.advanceTimersByTime(120_000);
    expect(await verify("2001:db8:1:1::7")).toBe(true);
    expect(await verify("2001:db8:1:1::8")).toBe(false);
  });

  it("respects a refusal from another replica and uses local limits during an outage", async () => {
    vi.stubEnv("CATALYST_DATABASE_URL", "test");
    vi.useFakeTimers();
    const query = vi.fn().mockResolvedValueOnce({ rowCount: 0 }).mockReturnValueOnce(new Promise(() => {}));
    vi.mocked(pairingPool).mockReturnValue({ query } as never);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await verify("192.0.2.21")).toBe(false);
    expect(query.mock.calls[0][1]).toEqual(["sites-discord-verify", "192.0.2.21", 120_000, 480_000]);
    const fallback = verify("192.0.2.21");
    await vi.advanceTimersByTimeAsync(250);
    expect(await fallback).toBe(true);
    vi.stubEnv("CATALYST_DATABASE_URL", "");
    for (let i = 0; i < 3; i++) expect(await verify("192.0.2.21")).toBe(true);
    expect(await verify("192.0.2.21")).toBe(false);
  });

  it("charges only solved challenges and caps concurrent calls to Discord", async () => {
    vi.stubEnv("CATALYST_DATABASE_URL", "");
    vi.useFakeTimers();
    const fetch = vi.fn(async (url: string) =>
      Response.json(url.includes("siteverify") ? { success: true } : { code: "ok" }));
    fetch.mockResolvedValueOnce(Response.json({ success: false }));
    vi.stubGlobal("fetch", fetch);
    const submit = () => createInvite(config, "proof", new AbortController().signal);
    expect(await submit()).toBeNull();
    const results = await Promise.all(Array.from({ length: 11 }, submit));
    expect(results.filter((result) => result === "limited")).toHaveLength(1);
    expect(fetch.mock.calls.filter(([url]) => url.startsWith("https://discord.com/"))).toHaveLength(10);
    vi.advanceTimersByTime(12_000);
    expect(await submit()).toBe("https://discord.com/invite/ok");
  });
});
