// @vitest-environment jsdom
import "../test-setup";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { invalidateShopQueries } from "@shop/discovery/queryCache";
import { AccountName, HoveredAccountName } from "./AccountName";

const ADA = `0x${"ad".repeat(20)}`;
const NOBODY = `0x${"be".repeat(20)}`;
/** Calls itself Ada too, without the NAME. */
const OTHER_ADA = `0x${"cd".repeat(20)}`;
let asked: string[][];

beforeEach(() => {
  asked = [];
  localStorage.clear();
  invalidateShopQueries();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      const { ids } = JSON.parse(String(init?.body)) as { ids: string[] };
      asked.push(ids);
      return new Response(JSON.stringify(ids.filter((id) => id !== NOBODY).map((id) => ({ avatars: [{ ethAddress: id, userId: id, name: "Ada", hasClaimedName: id === ADA, avatar: {} }] }))), { status: 200 });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("AccountName", () => {
  it("shows the name of the profile, or the short address without one, and keeps the whole address", async () => {
    render(
      <>
        <AccountName address={ADA} />
        <AccountName address={NOBODY} />
      </>,
    );
    expect(await screen.findByText("Ada")).toHaveAttribute("title", ADA);
    expect(screen.getByText("0xbebe…bebe")).toHaveAttribute("title", NOBODY);
    // Both in one request.
    expect(asked.map((ids) => ids.length)).toEqual([2]);
  });

  it("tells an account that only calls itself Ada from the one that owns the NAME", async () => {
    render(
      <>
        <AccountName address={ADA} />
        <AccountName address={OTHER_ADA} />
      </>,
    );
    expect(await screen.findByText("Ada")).toHaveAttribute("title", ADA);
    expect(screen.getByText("Ada#cdcd")).toHaveAttribute("title", OTHER_ADA);
  });
});

describe("HoveredAccountName", () => {
  it("asks for nobody while the pointer crosses the map, and for the one it rests on", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { rerender } = render(<HoveredAccountName address={NOBODY} />);
    expect(screen.getByText("0xbebe…bebe")).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(100));
    rerender(<HoveredAccountName address={ADA} />);
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(asked).toEqual([]);
    await act(() => vi.advanceTimersByTimeAsync(400));
    expect(await screen.findByText("Ada")).toBeInTheDocument();
    expect(asked).toEqual([[ADA]]);
  });
});
