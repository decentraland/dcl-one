// @vitest-environment jsdom
import "../../test-setup";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CancellationBusy, CancellationUnavailable, cancellationAttempt, settleCancellation, useCancellationAttempt, withCancellation } from "./cancellationAttempts";

const key = "137:account:contract:order";
const hash = "0x" + "a".repeat(64);

beforeEach(() => {
  const held = new Set<string>();
  const request = async (name: string, options: LockOptions, run: (lock: object | null) => Promise<unknown>) => {
    expect(options).toEqual({ ifAvailable: true });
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

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("cancellation attempts", () => {
  it("writes before the wallet prompt and excludes another tab for the same listing", async () => {
    let finish!: (hash: string) => void;
    const prompt = new Promise<string>((resolve) => { finish = resolve; });
    const first = withCancellation(key, async () => {
      expect(cancellationAttempt(key)?.status).toBe("unknown");
      return prompt;
    });
    const duplicate = vi.fn(async () => hash);
    await expect(withCancellation(key, duplicate)).rejects.toBeInstanceOf(CancellationBusy);
    await expect(withCancellation("another-book", duplicate, key)).rejects.toBeInstanceOf(CancellationBusy);
    const open = cancellationAttempt(key);
    if (open?.status !== "unknown") throw new Error("missing prompt");
    await expect(withCancellation(key, duplicate, key, open)).rejects.toBeInstanceOf(CancellationBusy);
    expect(duplicate).not.toHaveBeenCalled();
    await withCancellation("137:other:contract:order", async () => hash);
    finish(hash);
    expect(await first).toBe(hash);
    const attempt = cancellationAttempt(key);
    if (attempt?.status !== "confirmed") throw new Error("Missing confirmation");
    await expect(withCancellation(key, duplicate)).rejects.toBeInstanceOf(CancellationBusy);
    await expect(withCancellation(key, duplicate, key, attempt)).rejects.toBeInstanceOf(CancellationBusy);
  });

  it("replaces a dropped hash only on explicit retry and ignores a late answer", async () => {
    await expect(withCancellation(key, async ({ submitted }) => {
      submitted(hash);
      throw new Error("dropped");
    })).rejects.toThrow("dropped");
    const seen = cancellationAttempt(key);
    if (seen?.status !== "pending") throw new Error("missing hash");
    await expect(withCancellation(key, async ({ release }) => {
      release();
      throw new Error("declined");
    }, key, seen)).rejects.toThrow("declined");
    expect(cancellationAttempt(key)).toEqual(seen);
    await expect(withCancellation(key, async () => { throw new Error("lost"); }, key, seen)).rejects.toThrow("lost");
    expect(await settleCancellation(key, seen, "confirmed")).toBe(false);
    await expect(withCancellation(key, async () => hash, key, seen)).rejects.toBeInstanceOf(CancellationBusy);
    expect(cancellationAttempt(key)?.status).toBe("unknown");
  });

  it("keeps the original nonce before signing and refuses a node behind it", async () => {
    await expect(withCancellation(key, async ({ reserveNonce }) => {
      reserveNonce(42n);
      expect(cancellationAttempt(key)).toMatchObject({ status: "unknown", nonce: "42" });
      throw new Error("prompt closed");
    })).rejects.toThrow("prompt closed");
    const seen = cancellationAttempt(key);
    if (seen?.status !== "unknown") throw new Error("missing prompt");
    await expect(withCancellation(key, async ({ reserveNonce, release }) => {
      try { reserveNonce(41n); } finally { release(); }
      return hash;
    }, key, seen)).rejects.toBeInstanceOf(CancellationBusy);
    expect(cancellationAttempt(key)).toEqual(seen);
    await expect(withCancellation(key, async ({ reserveNonce, submitted }) => {
      reserveNonce(42n);
      submitted(hash);
      throw new Error("pending");
    }, key, seen)).rejects.toThrow("pending");
    const retried = cancellationAttempt(key);
    if (retried?.status !== "pending") throw new Error("missing retry");
    expect(await settleCancellation(key, retried, "reverted")).toBe(true);
    expect(cancellationAttempt(key)).toMatchObject({ status: "unknown", nonce: "42" });
  });

  it("keeps a lost answer across a reload and ignores late releases", async () => {
    let late!: () => void;
    await expect(withCancellation(key, async ({ release }) => {
      late = release;
      throw new Error("lost answer");
    })).rejects.toThrow("lost answer");
    late();
    vi.resetModules();
    const reloaded = await import("./cancellationAttempts");
    expect(reloaded.cancellationAttempt(key)?.status).toBe("unknown");
    await expect(reloaded.withCancellation(key, async () => hash)).rejects.toBeInstanceOf(reloaded.CancellationBusy);
  });

  it("accepts a definite refusal and only releases the pending attempt whose receipt reverted", async () => {
    await expect(withCancellation(key, async ({ release }) => {
      release();
      throw new Error("declined");
    })).rejects.toThrow("declined");
    expect(cancellationAttempt(key)).toBeNull();
    const pending = async () => {
      await expect(withCancellation(key, async ({ submitted }) => {
        submitted(hash);
        throw new Error("timeout");
      })).rejects.toThrow("timeout");
      const seen = cancellationAttempt(key);
      if (seen?.status !== "pending") throw new Error("Missing transaction");
      return seen;
    };
    const seen = await pending();
    expect(await settleCancellation(key, seen, "reverted")).toBe(true);
    const later = await pending();
    expect(await settleCancellation(key, seen, "confirmed")).toBe(false);
    expect(await settleCancellation(key, later, "confirmed")).toBe(true);
    expect(await settleCancellation(key, later, "reverted")).toBe(false);
    expect(cancellationAttempt(key)).toMatchObject({ status: "confirmed", hash });
  });

  it.each(["locks", "read", "quota", "corrupt"])("never opens the wallet when persistence fails (%s)", async (reason) => {
    const fail = () => { throw new Error("denied"); };
    if (reason === "locks") vi.stubGlobal("navigator", {});
    if (reason === "read") vi.spyOn(Storage.prototype, "getItem").mockImplementation(fail);
    if (reason === "quota") vi.spyOn(Storage.prototype, "setItem").mockImplementation(fail);
    if (reason === "corrupt") localStorage.setItem("dcl-shop-cancellation:v1:" + key, "{");
    const send = vi.fn(async () => hash);
    await expect(withCancellation(key, send)).rejects.toBeInstanceOf(CancellationUnavailable);
    expect(send).not.toHaveBeenCalled();
  });

  it("updates the same page and reads the current value on storage and pageshow events", async () => {
    const view = renderHook(() => useCancellationAttempt(key));
    await act(async () => { await withCancellation(key, async () => hash); });
    expect(view.result.current?.status).toBe("confirmed");
    act(() => {
      localStorage.clear();
      window.dispatchEvent(new StorageEvent("storage", { key: null }));
    });
    expect(view.result.current).toBeNull();
    act(() => {
      localStorage.setItem("dcl-shop-cancellation:v1:" + key, JSON.stringify({ attempt: "second", status: "unknown" }));
      window.dispatchEvent(new Event("pageshow"));
    });
    expect(view.result.current?.status).toBe("unknown");
    view.unmount();
  });
});
