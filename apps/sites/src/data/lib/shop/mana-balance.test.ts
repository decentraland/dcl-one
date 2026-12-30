// @vitest-environment jsdom
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { encodeAbiParameters, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { MANA_BALANCE_QUERY_KEY } from "@shop/credits/mana-balance-query";
import { READ_TIMEOUT_MS } from "@web-core/bounded";
import { noteMined, RpcError } from "@web-core/shop-rpc";

import { CATCH_UP_MS, CATCH_UP_PAUSES_MS, useManaBalanceRead } from "./mana-balance";

const ACCOUNT = "0x00000000000000000000000000000000000000a1";
const OTHER = "0x00000000000000000000000000000000000000b2";
const mana = (wei: bigint) => encodeAbiParameters([{ type: "uint256" }], [wei]);
/** The network answers later, never within the same turn. */
const answers = (wei: bigint) => () => new Promise<Hex>((resolve) => setTimeout(resolve, 0, mana(wei)));

const call = vi.fn<(chainId: number, to: string, data: Hex, signal?: AbortSignal) => Promise<Hex>>();
/** The balance as a page shows it, read by as many `places` as show it at once. */
function mounted(account: string | null = ACCOUNT, places = 1, staleTime = 30_000) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  const reader = { call };
  const hook = renderHook(({ of }) => Array.from({ length: places }, () => useManaBalanceRead(of, 137, reader, staleTime))[0]!, { wrapper, initialProps: { of: account } });
  const balance = () => {
    const { status, fetchStatus, data } = hook.result.current;
    return { status, fetchStatus, data };
  };
  return Object.assign(balance, { showFor: (of: string | null) => hook.rerender({ of }), readNow: () => act(async () => void (await hook.result.current.refetch())) });
}
let online = true;
/** Who the page has listening to the browser going offline or back online. */
const listening = { online: new Set<EventListener>(), offline: new Set<EventListener>() };
/** The browser goes offline or back online and tells the page. As a browser does, it runs what each listener left pending before the next one. */
const browserSays = (type: "online" | "offline") =>
  act(async () => {
    online = type === "online";
    const event = new Event(type);
    for (const listener of [...listening[type]]) {
      listener(event);
      for (let i = 0; i < 20; i++) await Promise.resolve();
    }
  });
const READ = { status: "success", fetchStatus: "idle", data: 5n };

beforeEach(() => {
  online = true;
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
  const { addEventListener, removeEventListener } = window;
  const of = (type: string) => (type === "online" || type === "offline" ? listening[type] : null);
  vi.spyOn(window, "addEventListener").mockImplementation((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    if (of(type)) of(type)!.add(listener as EventListener);
    else addEventListener.call(window, type, listener, options);
  });
  vi.spyOn(window, "removeEventListener").mockImplementation((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
    if (of(type)) of(type)!.delete(listener as EventListener);
    else removeEventListener.call(window, type, listener, options);
  });
  call.mockReset().mockImplementation(answers(5n));
});
afterEach(() => {
  cleanup();
  const left = [...listening.online, ...listening.offline];
  listening.online.clear();
  listening.offline.clear();
  vi.restoreAllMocks();
  onlineManager.setOnline(true);
  // Nothing on screen: nobody is left listening.
  expect(left).toEqual([]);
});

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
  await browserSays("offline");
  balance.showFor(ACCOUNT);
  await vi.waitFor(() => expect(balance()).toMatchObject({ status: "error", fetchStatus: "idle" }));
  expect(call).not.toHaveBeenCalled();
  await browserSays("online");
  await vi.waitFor(() => expect(balance()).toEqual(READ));
  expect(call).toHaveBeenCalledOnce();
});

it("is read when it shows again after the browser was back online with nothing on screen", async () => {
  mounted(null);
  await browserSays("offline");
  cleanup();
  await browserSays("online");
  const balance = mounted();
  await vi.waitFor(() => expect(balance()).toEqual(READ));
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
    if (!before.length) online = false;
  });

  it.each([1, 2])("reads a balance that failed once more each time the browser is back online, shown in %i places", async (places) => {
    const fail = held();
    const balance = mounted(ACCOUNT, places);
    for (const event of before) await browserSays(event);
    await fail();
    await vi.waitFor(() => expect(balance()).toMatchObject({ status: "error", fetchStatus: "idle" }));
    const failsAgain = held();
    await browserSays("online");
    await failsAgain();
    await vi.waitFor(() => expect(balance()).toMatchObject({ status: "error", fetchStatus: "idle" }));
    expect(call).toHaveBeenCalledTimes(2);
    await browserSays("online");
    await vi.waitFor(() => expect(balance()).toEqual(READ));
    expect(call).toHaveBeenCalledTimes(3);
  });

  it.each([1, 2])("doesn't take a request sent before that for the new read, shown in %i places", async (places) => {
    const fail = held();
    const balance = mounted(ACCOUNT, places);
    for (const event of before) await browserSays(event);
    expect(balance()).toMatchObject({ status: "pending", fetchStatus: "fetching" });
    await browserSays("online");
    expect(call.mock.calls[0]![3]!.aborted).toBe(true);
    await fail();
    await vi.waitFor(() => expect(balance()).toEqual(READ));
    expect(call).toHaveBeenCalledTimes(2);
  });
});

it.each([1, 2])("back online, reads an old balance once more, shown in %i places", async (places) => {
  const balance = mounted(ACCOUNT, places, 0);
  await vi.waitFor(() => expect(balance()).toEqual(READ));
  call.mockClear().mockImplementation(answers(7n));
  await browserSays("online");
  await vi.waitFor(() => expect(balance()).toEqual({ ...READ, data: 7n }));
  expect(call).toHaveBeenCalledOnce();
});

it("back online after the device slept, reads a balance that got old meanwhile", async () => {
  const balance = mounted();
  await vi.waitFor(() => expect(balance()).toEqual(READ));
  call.mockClear().mockImplementation(answers(7n));
  // Asleep, the clock goes on and the page's timers don't.
  const woke = Date.now() + 3_600_000;
  vi.spyOn(Date, "now").mockImplementation(() => woke);
  await browserSays("online");
  await vi.waitFor(() => expect(balance()).toEqual({ ...READ, data: 7n }));
  expect(call).toHaveBeenCalledOnce();
});

it("back online, makes again a read that a closed dialog left going, though what is still on screen takes its balance for new", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  const reader = { call };
  const { result, rerender } = renderHook(
    ({ dialog }) => {
      useManaBalanceRead(dialog ? ACCOUNT : null, 137, reader, 0);
      return useManaBalanceRead(ACCOUNT, 137, reader, 300_000);
    },
    { wrapper, initialProps: { dialog: false } },
  );
  await vi.waitFor(() => expect(result.current.data).toBe(5n));
  call.mockClear();
  const fail = held();
  call.mockImplementation(answers(7n));
  rerender({ dialog: true });
  await vi.waitFor(() => expect(call).toHaveBeenCalledOnce());
  await browserSays("offline");
  rerender({ dialog: false });
  expect(result.current.fetchStatus).toBe("fetching");
  await browserSays("online");
  expect(call.mock.calls[0]![3]!.aborted).toBe(true);
  await fail();
  await vi.waitFor(() => expect(result.current).toMatchObject({ ...READ, data: 7n }));
  expect(call).toHaveBeenCalledTimes(2);
});

it("back online, reads again a balance whose last read failed, with the one before it on screen", async () => {
  const balance = mounted();
  await vi.waitFor(() => expect(balance()).toEqual(READ));
  call.mockRejectedValueOnce(new Error("Failed to fetch"));
  await balance.readNow();
  await vi.waitFor(() => expect(balance()).toEqual({ status: "error", fetchStatus: "idle", data: 5n }));
  await browserSays("online");
  await vi.waitFor(() => expect(balance()).toEqual(READ));
  expect(call).toHaveBeenCalledTimes(3);
});

it("back online, leaves a balance it has just read, and reads only the account it shows", async () => {
  const balance = mounted();
  await vi.waitFor(() => expect(balance()).toEqual(READ));
  await browserSays("online");
  expect(call).toHaveBeenCalledOnce();

  call.mockRejectedValueOnce(new Error("Failed to fetch"));
  balance.showFor(OTHER);
  await vi.waitFor(() => expect(balance()).toMatchObject({ status: "error", fetchStatus: "idle" }));
  call.mockClear().mockImplementation(answers(7n));
  await browserSays("online");
  await vi.waitFor(() => expect(balance()).toMatchObject({ status: "success", data: 7n }));
  expect(call).toHaveBeenCalledOnce();
  expect(call.mock.calls[0]![2]).toContain(OTHER.slice(2));
});

describe("once this page saw a transaction mined", () => {
  const MINED = 100n;
  const STALE_MS = 300_000;
  const blockNumber = vi.fn<(chainId: number, signal?: AbortSignal) => Promise<bigint>>();
  const callAt = vi.fn<(chainId: number, to: string, data: Hex, block: bigint, signal?: AbortSignal) => Promise<Hex>>();
  /** What a node answers about a block it doesn't have yet. */
  const noSuchBlock = () => Promise.reject(new RpcError("header not found", -32000));
  const blocks = () => callAt.mock.calls.map((args) => args[3]);
  /** The balance on `chainId`, in as many places as `shown` says. */
  function page(chainId = 137) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const reader = { call, callAt, blockNumber };
    const show = () => renderHook(() => useManaBalanceRead(ACCOUNT, chainId, reader, STALE_MS), { wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children) }).result;
    return { client, show, invalidate: () => act(async () => void client.invalidateQueries({ queryKey: [MANA_BALANCE_QUERY_KEY] })) };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    noteMined(137, MINED);
    blockNumber.mockReset().mockResolvedValue(MINED - 1n);
    callAt.mockReset().mockResolvedValue(mana(7n));
  });
  afterEach(() => void vi.useRealTimers());
  /** `ms` go by, and what answered by then reaches the page. */
  const pass = async (ms: number) => {
    await act(() => vi.advanceTimersByTimeAsync(ms));
    await act(() => vi.advanceTimersByTimeAsync(5));
  };

  it("asks a node still before its block again, and never takes that node's balance for the new one", async () => {
    callAt.mockImplementationOnce(noSuchBlock).mockImplementationOnce(noSuchBlock);
    const { show } = page();
    const balance = show();
    await pass(CATCH_UP_PAUSES_MS[0]!);
    expect(balance.current).toMatchObject({ status: "pending", fetchStatus: "fetching" });
    await pass(CATCH_UP_PAUSES_MS[1]!);
    expect(balance.current).toMatchObject({ status: "success", data: 7n });
    expect(blocks()).toEqual([MINED, MINED, MINED]);
    expect(call).not.toHaveBeenCalled();
    show();
    await pass(0);
    expect(callAt).toHaveBeenCalledTimes(3);
  });

  it("reads the balance again when it was mined while the first read was going", async () => {
    // On a chain with nothing mined yet, so the first read is a plain one.
    const chainId = 80_002;
    let answer!: (wei: Hex) => void;
    call.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const { show, invalidate } = page(chainId);
    const balance = show();
    await pass(0);
    expect(call).toHaveBeenCalledOnce();
    noteMined(chainId, MINED);
    await invalidate();
    answer(mana(5n));
    await pass(0);
    expect(balance.current).toMatchObject({ status: "success", fetchStatus: "idle", data: 7n });
    expect(blocks()).toEqual([MINED]);
    // As new as any other: the next place that shows it reads nothing.
    show();
    await pass(0);
    expect(callAt).toHaveBeenCalledOnce();
    expect(call).toHaveBeenCalledOnce();
  });

  it("reads at the next one's block when it was mined while that read was going", async () => {
    let answer!: (wei: Hex) => void;
    callAt.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const { show, invalidate } = page();
    const balance = show();
    await pass(0);
    const next = blocks()[0]! + 1n;
    noteMined(137, next);
    await invalidate();
    answer(mana(5n));
    await pass(0);
    expect(balance.current).toMatchObject({ status: "success", fetchStatus: "idle", data: 7n });
    expect(blocks()).toEqual([next - 1n, next]);
    expect(call).not.toHaveBeenCalled();
  });

  it("reads at the newest block when the chain has moved on", async () => {
    blockNumber.mockResolvedValue(MINED + 5n);
    page().show();
    await pass(0);
    expect(blocks()).toEqual([MINED + 5n]);
  });

  it("reads the next transaction's block once it is mined, and keeps the balance on screen meanwhile", async () => {
    const { show, invalidate } = page();
    const balance = show();
    await pass(0);
    noteMined(137, MINED + 1n);
    noteMined(137, MINED);
    callAt.mockReset().mockImplementationOnce(noSuchBlock).mockResolvedValue(mana(3n));
    await invalidate();
    await pass(0);
    expect(balance.current).toMatchObject({ status: "success", fetchStatus: "fetching", data: 7n });
    await pass(CATCH_UP_PAUSES_MS[0]!);
    expect(balance.current).toMatchObject({ status: "success", fetchStatus: "idle", data: 3n });
    expect(blocks()).toEqual([MINED + 1n, MINED + 1n]);
  });

  it.each<[string, () => Promise<never>]>([
    ["no node gets there", noSuchBlock],
    ["a node never answers", () => new Promise(() => {})],
  ])("shows the latest balance with no error when %s, and reads it again the next time it shows, until one does", async (_, answer) => {
    callAt.mockImplementation(answer);
    const { show } = page();
    const balance = show();
    await pass(CATCH_UP_MS);
    expect(balance.current).toMatchObject({ status: "success", fetchStatus: "idle", data: 5n, error: null });
    expect(callAt.mock.calls.length).toBeLessThanOrEqual(CATCH_UP_PAUSES_MS.length + 1);
    expect(callAt.mock.calls.at(-1)![4]!.aborted).toBe(true);
    callAt.mockReset().mockResolvedValue(mana(7n));
    show();
    await pass(0);
    expect(balance.current).toMatchObject({ status: "success", data: 7n });
    show();
    await pass(0);
    expect(callAt).toHaveBeenCalledOnce();
    expect(call).toHaveBeenCalledOnce();
  });

  it("back online, reads again a balance that may be from before it", async () => {
    callAt.mockImplementation(noSuchBlock);
    const { show } = page();
    const balance = show();
    await pass(CATCH_UP_MS);
    expect(balance.current.data).toBe(5n);
    callAt.mockReset().mockResolvedValue(mana(7n));
    await browserSays("online");
    await pass(0);
    expect(balance.current.data).toBe(7n);
  });

  it("asks nothing more once nobody shows the balance", async () => {
    callAt.mockImplementation(noSuchBlock);
    page().show();
    await pass(0);
    cleanup();
    await pass(CATCH_UP_MS);
    expect(callAt).toHaveBeenCalledOnce();
    expect(call).not.toHaveBeenCalled();
  });

  it("reads the other chain's balance as before", async () => {
    const balance = page(1).show();
    await pass(0);
    expect(balance.current.data).toBe(5n);
    expect(callAt).not.toHaveBeenCalled();
  });
});
