// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { encodeAbiParameters, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { READ_TIMEOUT_MS } from "@web-core/bounded";

import { useManaBalanceRead } from "./mana-balance";

const ACCOUNT = "0x00000000000000000000000000000000000000a1";
const OTHER = "0x00000000000000000000000000000000000000b2";
const mana = (wei: bigint) => encodeAbiParameters([{ type: "uint256" }], [wei]);
const MANA = mana(5n);

const call = vi.fn<(chainId: number, to: string, data: Hex, signal?: AbortSignal) => Promise<Hex>>();
/** The balance as a page shows it, read by as many `places` as show it at once. */
function mounted(account: string | null = ACCOUNT, places = 1) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  const reader = { call };
  const hook = renderHook(({ of }) => Array.from({ length: places }, () => useManaBalanceRead(of, 137, reader, 30_000))[0]!, { wrapper, initialProps: { of: account } });
  const balance = () => {
    const { status, fetchStatus, data } = hook.result.current;
    return { status, fetchStatus, data };
  };
  return Object.assign(balance, { showFor: (of: string | null) => hook.rerender({ of }) });
}
/** What the browser tells the page. */
const browserSays = (event: "online" | "offline") => act(async () => void window.dispatchEvent(new Event(event)));
const READ = { status: "success", fetchStatus: "idle", data: 5n };

beforeEach(() => {
  call.mockReset().mockResolvedValue(MANA);
});
afterEach(cleanup);

it("reads the balance of an account, and nothing without one", async () => {
  const balance = mounted();
  await vi.waitFor(() => expect(balance()).toEqual(READ));
  call.mockClear();
  expect(mounted(null)()).toMatchObject({ status: "pending", fetchStatus: "idle" });
  expect(call).not.toHaveBeenCalled();
});

it.each([
  ["with", true],
  ["without", false],
])("lets go of a request the network never answers, %s AbortSignal.timeout", async (_, supported) => {
  if (!supported) {
    const timeout = AbortSignal.timeout;
    Object.assign(AbortSignal, { timeout: undefined });
    onTestFinished(() => void Object.assign(AbortSignal, { timeout }));
  }
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  call.mockReturnValue(new Promise(() => {}));
  const balance = mounted();
  await act(() => vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS - 1));
  expect(call).toHaveBeenCalledOnce();
  const signal = call.mock.calls[0]![3]!;
  expect(signal.aborted).toBe(false);
  expect(balance()).toMatchObject({ status: "pending", fetchStatus: "fetching" });
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(signal.aborted).toBe(true);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(balance()).toMatchObject({ status: "error", fetchStatus: "idle" });
});

it("offline, fails before it asks the network, and is read again once the browser is back online", async () => {
  const balance = mounted(null);
  onTestFinished(() => browserSays("online"));
  await browserSays("offline");
  balance.showFor(ACCOUNT);
  await vi.waitFor(() => expect(balance()).toMatchObject({ status: "error", fetchStatus: "idle" }));
  expect(call).not.toHaveBeenCalled();
  await browserSays("online");
  await vi.waitFor(() => expect(balance()).toEqual(READ));
  expect(call).toHaveBeenCalledOnce();
});

/** A request the network answers only when the test says so. */
function held() {
  let fail!: () => void;
  call.mockImplementationOnce(() => new Promise((_, reject) => (fail = () => reject(new Error("Failed to fetch")))));
  return () => act(async () => fail());
}

// Nothing tells react-query that a page opened offline: it takes the browser for online until an `offline` event says otherwise.
describe.each([
  ["on a page that opened offline", []],
  ["on a page that went offline since", ["offline"] as const],
])("%s", (_, before) => {
  beforeEach(() => {
    if (!before.length) vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    onTestFinished(() => void vi.restoreAllMocks());
  });

  it.each([1, 2])("reads again, once the browser is back online, a balance that failed, shown in %i places", async (places) => {
    const fail = held();
    const balance = mounted(ACCOUNT, places);
    for (const event of before) await browserSays(event);
    await fail();
    await vi.waitFor(() => expect(balance()).toMatchObject({ status: "error", fetchStatus: "idle" }));
    await browserSays("online");
    await vi.waitFor(() => expect(balance()).toEqual(READ));
    expect(call).toHaveBeenCalledTimes(2);
  });

  it.each([1, 2])("doesn't take a request sent before that for the new read, shown in %i places", async (places) => {
    const fail = held();
    const balance = mounted(ACCOUNT, places);
    for (const event of before) await browserSays(event);
    expect(balance()).toMatchObject({ status: "pending", fetchStatus: "fetching" });
    await browserSays("online");
    await fail();
    await vi.waitFor(() => expect(balance()).toEqual(READ));
    expect(call).toHaveBeenCalledTimes(2);
  });
});

it("back online, leaves a balance it has just read, and reads only the account it shows", async () => {
  const balance = mounted();
  await vi.waitFor(() => expect(balance()).toEqual(READ));
  await browserSays("online");
  expect(call).toHaveBeenCalledOnce();

  call.mockRejectedValueOnce(new Error("Failed to fetch"));
  balance.showFor(OTHER);
  await vi.waitFor(() => expect(balance()).toMatchObject({ status: "error", fetchStatus: "idle" }));
  call.mockClear().mockResolvedValue(mana(7n));
  await browserSays("online");
  await vi.waitFor(() => expect(balance()).toMatchObject({ status: "success", data: 7n }));
  expect(call).toHaveBeenCalledOnce();
  expect(call.mock.calls[0]![2]).toContain(OTHER.slice(2));
});
