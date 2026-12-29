import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { batched } from "./batched";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const values = (keys: string[]) => new Map(keys.filter((key) => key !== "gone").map((key) => [key, key.toUpperCase()]));

describe("batched", () => {
  it("should answer what is asked within one window with one read, each key once, and what comes later with another", async () => {
    const read = vi.fn(async (keys: string[]) => values(keys));
    const one = batched(read);
    const asked = Promise.all([one("a"), one("b"), one("a"), one("gone")]);
    expect(read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10);
    expect(await asked).toEqual(["A", "B", "A", null]);
    const later = one("a");
    await vi.advanceTimersByTimeAsync(10);
    expect(await later).toBe("A");
    expect(read.mock.calls).toEqual([[["a", "b", "gone"]], [["a"]]]);
  });

  it("should give each window its whole length, whenever the asks of the one before came", async () => {
    const read = vi.fn(async (keys: string[]) => values(keys));
    const one = batched(read);
    const asked: Promise<string | null>[] = [];
    for (const [key, after] of [["a", 5], ["b", 6], ["c", 6], ["d", 10]] as const) {
      asked.push(one(key));
      await vi.advanceTimersByTimeAsync(after);
    }
    await Promise.all(asked);
    expect(read.mock.calls).toEqual([[["a", "b"]], [["c", "d"]]]);
  });

  it("should ask for no more than its size at once, and fail only the keys of the read that failed", async () => {
    const read = vi.fn(async (keys: string[]) => {
      if (keys.includes("c")) throw new Error("down");
      return values(keys);
    });
    const one = batched(read, 2);
    const asked = Promise.allSettled(["a", "b", "c", "d", "e"].map(one));
    await vi.advanceTimersByTimeAsync(10);
    expect((await asked).map((r) => (r.status === "fulfilled" ? r.value : "failed"))).toEqual(["A", "B", "failed", "failed", "E"]);
    expect(read.mock.calls).toEqual([[["a", "b"]], [["c", "d"]], [["e"]]]);
  });
});
