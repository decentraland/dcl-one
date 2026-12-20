// @vitest-environment jsdom
import "@/features/shop/test-setup";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { StoryShell } from "@/routes/shop/market-test-harness";

import { reportShopFailure } from "../lib/failureReport";
import { useWrite } from "./kit";

vi.mock("../lib/failureReport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/failureReport")>()),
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
  ] as const)("should report it once, with the screen's flow and %s", async (_who, who, account) => {
    const { result } = renderHook(() => useWrite(false, "save_to_list"), { wrapper: shell(who) });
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

  it("should report nothing when the write goes through, or when the screen names no flow", async () => {
    const named = renderHook(() => useWrite(false, "list_save"), { wrapper: shell("web3") });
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