import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { oneAtATime, SendLockUnavailableError, TurnTakenError, webSendLock } from "./lock";

describe("webSendLock", () => {
  afterEach(() => vi.unstubAllGlobals());

  describe("when the browser has Web Locks", () => {
    it("should hold the account's own exclusive lock around the run", async () => {
      const request = vi.fn((_name: string, _opts: unknown, run: () => Promise<unknown>) => run());
      vi.stubGlobal("navigator", { locks: { request } });
      await expect(webSendLock(`0x${"AB".repeat(20)}`, async () => 7)).resolves.toBe(7);
      expect(request).toHaveBeenCalledWith(`dcl:shop:eth-send:0x${"ab".repeat(20)}`, { mode: "exclusive" }, expect.any(Function));
    });
  });

  describe("when the browser has no Web Locks", () => {
    it("should refuse, running nothing", async () => {
      vi.stubGlobal("navigator", {});
      const run = vi.fn(async () => 7);
      await expect(webSendLock(`0x${"ab".repeat(20)}`, run)).rejects.toBeInstanceOf(SendLockUnavailableError);
      expect(run).not.toHaveBeenCalled();
    });
  });
});

describe("oneAtATime", () => {
  const ACCOUNT = `0x${"AB".repeat(20)}`;
  let held: Set<string>;

  /** Web Locks as a browser grants them without waiting. */
  beforeEach(() => {
    held = new Set();
    const request = async (name: string, _opts: { ifAvailable: true }, run: (lock: object | null) => unknown) => {
      if (held.has(name)) return run(null);
      held.add(name);
      try {
        return await run({ name });
      } finally {
        held.delete(name);
      }
    };
    vi.stubGlobal("navigator", { locks: { request } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("should refuse a second one while the first runs, and take it after", async () => {
    let end = () => {};
    const first = oneAtATime(ACCOUNT, 1, () => new Promise<number>((resolve) => (end = () => resolve(7))));
    const second = vi.fn(async () => 8);
    await expect(oneAtATime(ACCOUNT.toLowerCase(), 1, second)).rejects.toBeInstanceOf(TurnTakenError);
    expect(second).not.toHaveBeenCalled();
    end();
    await expect(first).resolves.toBe(7);
    await expect(oneAtATime(ACCOUNT, 1, second)).resolves.toBe(8);
  });

  it("should leave another account and another chain alone, and the send lock", async () => {
    void oneAtATime(ACCOUNT, 1, () => new Promise(() => {}));
    await expect(oneAtATime(`0x${"cd".repeat(20)}`, 1, async () => 1)).resolves.toBe(1);
    await expect(oneAtATime(ACCOUNT, 11155111, async () => 2)).resolves.toBe(2);
    expect([...held]).toEqual([`dcl:shop:eth-turn:1:${ACCOUNT.toLowerCase()}`]);
    await expect(webSendLock(ACCOUNT, async () => 3)).resolves.toBe(3);
  });

  it("should let go once its dialog closed, though what it runs goes on", async () => {
    const closed = new AbortController();
    const running = oneAtATime(ACCOUNT, 1, () => new Promise(() => {}), closed.signal);
    closed.abort(new Error("closed"));
    await expect(running).rejects.toThrow("closed");
    await expect(oneAtATime(ACCOUNT, 1, async () => 1)).resolves.toBe(1);
  });

  it("should run nothing for a dialog already closed", async () => {
    const run = vi.fn();
    await expect(oneAtATime(ACCOUNT, 1, run, AbortSignal.abort(new Error("closed")))).rejects.toThrow("closed");
    expect(run).not.toHaveBeenCalled();
  });

  it("should run nothing, and let go, when its dialog closes while the lock is being granted", async () => {
    const { request } = (navigator as unknown as { locks: { request: (...args: unknown[]) => Promise<unknown> } }).locks;
    let grant = () => {};
    const granted = new Promise<void>((resolve) => (grant = resolve));
    vi.stubGlobal("navigator", { locks: { request: async (...args: unknown[]) => (await granted, request(...args)) } });
    const closed = new AbortController();
    const run = vi.fn(async () => 7);
    const asked = oneAtATime(ACCOUNT, 1, run, closed.signal);
    closed.abort(new Error("closed"));
    grant();
    await expect(asked).rejects.toThrow("closed");
    expect(run).not.toHaveBeenCalled();
    expect(held.size).toBe(0);
  });

  it("should let go when what it runs fails, and say why", async () => {
    await expect(oneAtATime(ACCOUNT, 1, () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(held.size).toBe(0);
  });

  it("should refuse in a browser without Web Locks", async () => {
    vi.stubGlobal("navigator", {});
    await expect(oneAtATime(ACCOUNT, 1, async () => 1)).rejects.toBeInstanceOf(SendLockUnavailableError);
  });
});
