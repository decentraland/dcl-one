// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useWrite } from "@/features/shop/market/components/kit";
import { reportShopFailure } from "@/features/shop/market/lib/failureReport";
import { CHAIN } from "@shop/model/chain";

import { StoryShell } from "./market-test-harness";

vi.mock("@/features/shop/market/lib/failureReport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/shop/market/lib/failureReport")>()),
  reportShopFailure: vi.fn(async () => {}),
}));

const shell = (who: "web3" | "web2") =>
  function Shell({ children }: { children: ReactNode }) {
    return <StoryShell who={who}>{children}</StoryShell>;
  };

describe("when a screen's write fails", () => {
  afterEach(() => {
    vi.mocked(reportShopFailure).mockClear();
  });

  it.each([
    ["a browser wallet", "web3", "web3"],
    ["an email account's in-app signer", "web2", "web2"],
  ] as const)("should report it once, with the screen's flow and %s, and still end as it did", async (_who, who, account) => {
    const { result } = renderHook(() => useWrite(false, { flow: "save_to_list" }), { wrapper: shell(who) });
    const error = new Error("the API said no");
    let ok = true;
    await act(async () => {
      ok = await result.current.run("Saving…", "Saved.", async () => {
        throw error;
      });
    });
    expect(ok).toBe(false);
    expect(result.current.state).toEqual({ kind: "failed", error });
    expect(reportShopFailure).toHaveBeenCalledTimes(1);
    expect(reportShopFailure).toHaveBeenCalledWith({ flow: "save_to_list", error, account });
  });

  it.each([
    ["Polygon", CHAIN.POLYGON],
    ["Ethereum", CHAIN.ETHEREUM],
  ])("should report the chain the screen acts on, here %s", async (_name, chainId) => {
    const { result } = renderHook(() => useWrite(false, { flow: "make_offer", chainId }), { wrapper: shell("web3") });
    const error = new Error("x");
    await act(async () => {
      await result.current.run("Sending…", "Sent.", async () => {
        throw error;
      });
    });
    expect(reportShopFailure).toHaveBeenCalledWith({ flow: "make_offer", chainId, error, account: "web3" });
  });

  it("should still end failed, and return false, when the report itself throws", async () => {
    vi.mocked(reportShopFailure).mockImplementationOnce(() => {
      throw new Error("report broke");
    });
    const { result } = renderHook(() => useWrite(false, { flow: "list_save" }), { wrapper: shell("web3") });
    const error = new Error("x");
    let ok: boolean | undefined;
    await act(async () => {
      ok = await result.current.run("Saving…", "Saved.", async () => {
        throw error;
      });
    });
    expect(ok).toBe(false);
    expect(result.current.state).toEqual({ kind: "failed", error });
  });

  it("should report nothing when the write goes through, or when the screen names no flow", async () => {
    const named = renderHook(() => useWrite(false, { flow: "list_save" }), { wrapper: shell("web3") });
    await act(async () => {
      await named.result.current.run("Saving…", "Saved.", async () => null);
    });
    const unnamed = renderHook(() => useWrite(), { wrapper: shell("web3") });
    await act(async () => {
      await unnamed.result.current.run("Saving…", "Saved.", async () => {
        throw new Error("x");
      });
    });
    expect(reportShopFailure).not.toHaveBeenCalled();
  });
});