// @vitest-environment jsdom
import "../test-setup";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import { invalidateShopQueries } from "@shop/discovery/queryCache";
import { ShopHarness } from "../discovery/fixtures";
import { useReportedToken } from "./reportedToken";

const TOKEN = { chainId: 1, contractAddress: "0x00000000000000000000000000000000000000aa", tokenId: "7" };
const KEY = ["reported-token", 1, TOKEN.contractAddress, "7"];
const MINUTE = 60_000;

function read(answer: () => Promise<unknown>, primedMinutesAgo?: number) {
  const asked = vi.fn(answer);
  const primed = primedMinutesAgo === undefined ? [] : [[KEY, { ok: true, data: { reported: true } }, Date.now() - primedMinutesAgo * MINUTE] as const];
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ShopHarness overrides={{ [`/v1/reported-tokens/1/${TOKEN.contractAddress}/7`]: asked as never }} primed={primed as never}>
      {children}
    </ShopHarness>
  );
  return { asked, ...renderHook(() => useReportedToken(TOKEN), { wrapper }) };
}

describe("useReportedToken", () => {
  it("should say so once the node does", async () => {
    const { result } = read(async () => ({ ok: true, data: { reported: true } }));
    expect(result.current).toBe(false);
    await waitFor(() => expect(result.current).toBe(true));
  });

  it("should keep a recent answer without asking again", () => {
    const { result, asked } = read(async () => ({ ok: true, data: { reported: false } }), 1);
    expect(result.current).toBe(true);
    expect(asked).not.toHaveBeenCalled();
  });

  it("should not say so from an old answer when reading it again fails", async () => {
    const { result, asked } = read(async () => Promise.reject(new Error("down")), 6);
    expect(result.current).toBe(false);
    await waitFor(() => expect(asked).toHaveBeenCalled());
    await act(async () => {});
    expect(result.current).toBe(false);
  });

  it.each([
    ["keeps saying so once the node says it again", true, true],
    ["stops once the node says it isn't", false, false],
    ["stops once that read fails", null, false],
  ])("should keep saying so while a known report is read again, and it %s", async (_, next, after) => {
    let settle = (): void => undefined;
    const held = new Promise<void>((r) => (settle = r));
    let reads = 0;
    const { result, asked } = read(async () => {
      if (reads++ === 0) return { ok: true, data: { reported: true } };
      await held;
      if (next === null) throw new Error("down");
      return { ok: true, data: { reported: next } };
    });
    await waitFor(() => expect(result.current).toBe(true));
    act(() => invalidateShopQueries());
    await waitFor(() => expect(asked).toHaveBeenCalledTimes(2));
    expect(result.current).toBe(true);
    await act(async () => settle());
    await waitFor(() => expect(result.current).toBe(after));
  });

  it("should not say so for an answer with nothing in it", async () => {
    const { result, asked } = read(async () => ({}));
    await waitFor(() => expect(asked).toHaveBeenCalled());
    await act(async () => {});
    expect(result.current).toBe(false);
  });
});
