import { onlineManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import { encodeAbiParameters, type Hex } from "viem";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { READ_TIMEOUT_MS } from "@web-core/bounded";

import { manaBalanceQuery } from "./mana-balance";

const ACCOUNT = "0x00000000000000000000000000000000000000a1";
const MANA = encodeAbiParameters([{ type: "uint256" }], [5n]);

const call = vi.fn<(chainId: number, to: string, data: Hex, signal?: AbortSignal) => Promise<Hex>>();
/** The balance as a page shows it: read when it is mounted, and again whenever react-query says so. */
function mounted(account: string | null = ACCOUNT) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.mount();
  const observer = new QueryObserver(client, manaBalanceQuery(account, 137, { call }));
  const stop = observer.subscribe(() => {});
  onTestFinished(() => (stop(), client.unmount()));
  return () => {
    const { status, fetchStatus, data } = observer.getCurrentResult();
    return { status, fetchStatus, data };
  };
}

beforeEach(() => {
  call.mockReset().mockResolvedValue(MANA);
});

it("reads the balance of an account, and nothing without one", async () => {
  const balance = mounted();
  await vi.waitFor(() => expect(balance()).toEqual({ status: "success", fetchStatus: "idle", data: 5n }));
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
  await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS - 1);
  expect(call).toHaveBeenCalledOnce();
  const signal = call.mock.calls[0]![3]!;
  expect(signal.aborted).toBe(false);
  expect(balance()).toMatchObject({ status: "pending", fetchStatus: "fetching" });
  await vi.advanceTimersByTimeAsync(1);
  expect(signal.aborted).toBe(true);
  expect(balance()).toMatchObject({ status: "error", fetchStatus: "idle" });
});

it("offline, fails before it asks the network, so being back online always reads it again", async () => {
  onTestFinished(() => onlineManager.setOnline(true));
  onlineManager.setOnline(false);
  const balance = mounted();
  await vi.waitFor(() => expect(balance()).toMatchObject({ status: "error", fetchStatus: "idle" }));
  // A request sent now could still be failing when the browser is back, and would be taken for the new read.
  expect(call).not.toHaveBeenCalled();
  onlineManager.setOnline(true);
  await vi.waitFor(() => expect(balance()).toEqual({ status: "success", fetchStatus: "idle", data: 5n }));
  expect(call).toHaveBeenCalledOnce();
});
