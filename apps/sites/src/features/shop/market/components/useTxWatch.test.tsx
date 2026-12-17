// @vitest-environment jsdom
import "../../test-setup";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CHAIN } from "@shop/model/chain";
import { fakeChain } from "../testing";
import { lookAtReceipt, useTxWatch, type TxLook } from "./useTxWatch";

const HASH = `0x${"a".repeat(64)}`;

describe("useTxWatch", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** Watches with the answers given, one a look, and `waiting` after them. */
  const watch = (answers: (TxLook | Error | Promise<TxLook>)[], id: string | null = HASH) => {
    const look = vi.fn(async (): Promise<TxLook> => {
      const answer = answers.shift() ?? "waiting";
      if (answer instanceof Error) throw answer;
      return answer;
    });
    const onEnd = vi.fn();
    const hook = renderHook(({ id: watched }) => useTxWatch(watched, look, onEnd, 1_000), { initialProps: { id } });
    return { look, onEnd, ...hook };
  };

  it.each(["confirmed", "reverted"] as const)("keeps looking until it is %s, and tells it once", async (end) => {
    const { look, onEnd } = watch(["waiting", "waiting", end]);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(onEnd).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith(end);
    expect(look).toHaveBeenCalledTimes(3);
  });

  it("ends as dropped only when two looks in a row say so: one alone may have read nodes at different blocks", async () => {
    const { onEnd } = watch(["dropped", "waiting", "dropped", "dropped"]);
    await vi.advanceTimersByTimeAsync(3_500);
    expect(onEnd).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith("dropped");
  });

  it("looks again after one that throws before it reads anything", async () => {
    const onEnd = vi.fn();
    const look = vi.fn<() => Promise<TxLook>>(() => {
      throw new Error("no such marketplace");
    });
    renderHook(() => useTxWatch(HASH, look, onEnd, 1_000));
    await vi.advanceTimersByTimeAsync(1_500);
    look.mockResolvedValue("confirmed");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith("confirmed");
  });

  it("renders its screen again after each look that ends nothing, as what it can tell may have changed, and not while nobody sees it", async () => {
    let renders = 0;
    renderHook(() => {
      renders++;
      useTxWatch(HASH, async () => "waiting", () => {}, 1_000);
    });
    const first = renders;
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)));
    expect(renders).toBe(first);
    hidden.mockRestore();
    await act(async () => void (await vi.advanceTimersByTimeAsync(1_200)));
    await act(async () => void (await vi.advanceTimersByTimeAsync(1_000)));
    expect(renders).toBe(first + 2);
  });

  it("looks again after a read that failed, and never takes it for an end", async () => {
    const { onEnd } = watch([new Error("the node is down"), "confirmed"]);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(onEnd).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith("confirmed");
  });

  it("watches nothing without something to watch", async () => {
    const { look } = watch(["confirmed"], null);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(look).not.toHaveBeenCalled();
  });

  it("looks no more once its screen closed", async () => {
    const { look, unmount } = watch(["waiting"]);
    await vi.advanceTimersByTimeAsync(1_500);
    unmount();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(look).toHaveBeenCalledOnce();
  });

  it("drops an answer that comes after its screen closed", async () => {
    let answer!: (look: TxLook) => void;
    const { onEnd, unmount } = watch([new Promise<TxLook>((resolve) => (answer = resolve))]);
    await vi.advanceTimersByTimeAsync(1_000);
    unmount();
    answer("confirmed");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("drops an answer about another transaction than the one it watches now", async () => {
    let answer!: (look: TxLook) => void;
    const { onEnd, rerender } = watch([new Promise<TxLook>((resolve) => (answer = resolve))]);
    await vi.advanceTimersByTimeAsync(1_000);
    rerender({ id: "another" });
    answer("confirmed");
    await vi.advanceTimersByTimeAsync(500);
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("looks at nothing while the page is hidden", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const { look, onEnd } = watch(["confirmed"]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(look).not.toHaveBeenCalled();
    hidden.mockRestore();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onEnd).toHaveBeenCalledExactlyOnceWith("confirmed");
  });
});

describe("lookAtReceipt", () => {
  it.each([
    ["mined well", {}, "confirmed"],
    ["reverted", { reverted: new Set([HASH]) }, "reverted"],
    ["isn't mined yet", { pending: new Set([HASH]) }, "waiting"],
  ] as const)("says how a transaction went that %s", async (_which, chain, look) => {
    const restore = fakeChain(chain);
    expect(await lookAtReceipt(CHAIN.ETHEREUM, HASH).finally(restore)).toBe(look);
  });
});
