// @vitest-environment jsdom
import "../../test-setup";

import { act, renderHook } from "@testing-library/react";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { peekShopQuery, primeShopQuery, resetShopQueries, type Reread } from "@shop/discovery/queryCache";
import { chromeKeys } from "@/data/lib/chrome";
import { useReadAgain } from "./readAgain";

const ME = `0x${"1".repeat(40)}`;
const notice = (id: string, type = "item_sold") => ({ id, type, read: false, timestamp: 0, metadata: {} });
const later = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

let client: QueryClient;
let price: Reread & { fetcher: ReturnType<typeof vi.fn> };
let owner: Reread & { fetcher: ReturnType<typeof vi.fn> };
const shown = vi.fn();
const bell = (...rows: unknown[]) => act(async () => void client.setQueryData(chromeKeys.notifications(ME), rows));
/** The person leaves the tab and comes back to it. */
const back = () => act(async () => (focusManager.setFocused(false), focusManager.setFocused(true)));
const page = (held = false) =>
  renderHook((props: { held: boolean }) => useReadAgain(ME, [price, owner, { key: null, fetcher: vi.fn() }], props.held, shown), {
    initialProps: { held },
    wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  });
const now = () => [peekShopQuery(price.key!, Infinity), peekShopQuery(owner.key!, Infinity)];

beforeEach(() => {
  vi.useFakeTimers();
  client = new QueryClient();
  price = { key: ["price"], fetcher: vi.fn(async () => "sold") };
  owner = { key: ["owner"], fetcher: vi.fn(async () => "buyer") };
  primeShopQuery(price.key!, "10");
  primeShopQuery(owner.key!, "seller");
  shown.mockClear();
});
afterEach(() => {
  focusManager.setFocused(undefined);
  resetShopQueries();
  vi.useRealTimers();
});

describe("when the person comes back to the tab", () => {
  it("should read what the page shows once, all together", async () => {
    let answer!: (value: string) => void;
    price.fetcher.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    page();
    await later(6_000);
    await back();
    expect(now()).toEqual(["10", "seller"]);
    await act(async () => answer("sold"));
    expect(now()).toEqual(["sold", "buyer"]);
    expect(shown).toHaveBeenCalledTimes(1);
    expect([price.fetcher.mock.calls.length, owner.fetcher.mock.calls.length]).toEqual([1, 1]);
  });

  it("should leave the page as it was when one of them can't be read, and read them the next time, however soon", async () => {
    page();
    owner.fetcher.mockRejectedValueOnce(new Error("down"));
    await later(6_000);
    await back();
    expect(now()).toEqual(["10", "seller"]);
    expect(shown).not.toHaveBeenCalled();
    await later(1_000);
    await back();
    expect(now()).toEqual(["sold", "buyer"]);
  });

  it("should not put an answer over one that came after it was asked for", async () => {
    let answer!: (value: string) => void;
    price.fetcher.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    page();
    await later(6_000);
    await back();
    act(() => primeShopQuery(owner.key!, "me"));
    await act(async () => answer("10"));
    expect(now()).toEqual(["10", "me"]);
    expect(shown).not.toHaveBeenCalled();
  });

  it("should not read what was only just read", async () => {
    page();
    await later(2_000);
    await back();
    expect(price.fetcher).not.toHaveBeenCalled();
  });

  it("should wait for an open purchase to close", async () => {
    const { rerender } = page(true);
    await later(6_000);
    await back();
    await back();
    expect(price.fetcher).not.toHaveBeenCalled();
    rerender({ held: false });
    await later(0);
    expect(price.fetcher).toHaveBeenCalledTimes(1);
    rerender({ held: true });
    await later(6_000);
    rerender({ held: false });
    await later(0);
    expect(price.fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("when the bell gets a new notice", () => {
  it.each(["item_sold", "bid_accepted", "transfer_received", "land_transfer_received"])("should read the page again for %s", async (type) => {
    await bell(notice("a"));
    page();
    await later(6_000);
    await bell(notice("b", type), notice("a"));
    expect(now()).toEqual(["sold", "buyer"]);
    await later(6_000);
    await bell(notice("b", type), notice("a"));
    expect(price.fetcher).toHaveBeenCalledTimes(1);
  });

  it("should not for the first list it reads, for another kind, or for another account's", async () => {
    page();
    await later(6_000);
    await bell(notice("a"));
    await bell(notice("b", "bid_received"), notice("a"));
    await act(async () => void client.setQueryData(chromeKeys.notifications(`0x${"2".repeat(40)}`), [notice("c")]));
    await act(async () => void client.setQueryData(chromeKeys.notifications(`0x${"2".repeat(40)}`), [notice("d"), notice("c")]));
    expect(price.fetcher).not.toHaveBeenCalled();
  });

  it("should read once when it comes with the person's return", async () => {
    await bell(notice("a"));
    page();
    await later(6_000);
    await back();
    await later(300);
    await bell(notice("b"), notice("a"));
    expect(price.fetcher).toHaveBeenCalledTimes(1);
  });
});
