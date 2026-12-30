import { onlineManager, useQuery, useQueryClient, type Query } from "@tanstack/react-query";
import { useEffect } from "react";

import { manaBalanceKey, readManaBalanceWei } from "@shop/credits/mana-balance-query";
import { bounded, READ_TIMEOUT_MS } from "@web-core/bounded";
import { defaultSleep, minedThrough, type ChainReader } from "@web-core/shop-rpc";

type Reader = Pick<ChainReader, "call" | "callAt" | "blockNumber">;

/** The balances each `online` event has had read again: it reaches every place that shows one, and one new read serves them all. */
const readAgainOn = new WeakMap<Event, Set<Query>>();

/** The balances whose last read may be from before a transaction this page saw mined: never fresh, whatever their age. */
const behind = new WeakSet<object>();

/** How long a balance waits for a node that has the block it must be read at, and the pauses between its tries. */
export const CATCH_UP_MS = 6_000;
export const CATCH_UP_PAUSES_MS = [250, 500, 1_000, 2_000];

/** `read` in at most `ms`. Its requests are let go once that runs out or `signal` aborts. */
function within<T>(ms: number, signal: AbortSignal, read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const request = new AbortController();
  const stop = () => request.abort();
  signal.addEventListener("abort", stop);
  return bounded(read(request.signal), ms).finally(() => {
    signal.removeEventListener("abort", stop);
    stop();
  });
}

/**
 * The balance as of block `mined` or a later one. The RPC answers from many nodes, and one that doesn't have that block yet
 * fails the read rather than answer what the account held before it: that is asked again a few times.
 */
async function readSince(mined: bigint, address: string, chainId: number, reader: Required<Reader>, signal: AbortSignal): Promise<bigint> {
  for (let tries = 0; ; tries++) {
    try {
      const head = await reader.blockNumber(chainId, signal);
      const block = head > mined ? head : mined;
      return await readManaBalanceWei(address, chainId, { call: (on, to, data) => reader.callAt(on, to, data, block, signal) });
    } catch (e) {
      const pause = CATCH_UP_PAUSES_MS[tries];
      if (pause === undefined) throw e;
      await defaultSleep(pause, signal);
    }
  }
}

/**
 * The MANA `address` holds on one chain, as the Shop and the site's top bar both read it: one key and one read, each with its
 * own `staleTime`. The read always ends, so what waits for the balance says so and can read it again:
 * - one the RPC never answers is let go and fails after a while;
 * - one made offline fails, where by default the query would hold it, neither read nor failed. Both react-query and the browser
 *   must say it is offline: react-query misses what the browser says while nothing on screen uses it;
 * - one that failed, is old or was still going is made again when the browser says it is back online. Not left to react-query:
 *   it would miss a page that opened offline, since it takes the browser for online until told otherwise, and would take a
 *   request sent before that, which may still fail, for the new read.
 *
 * Once this page saw a transaction mined, the balance is read at its block or later (`readSince`): "latest" may come from a
 * node still before it, and a balance from before a purchase would then stay as new. If no node has the block in time, the
 * latest balance does, and the next place that shows it reads it again. One mined while the balance is being read has it read
 * again at once: react-query doesn't restart the first read of a balance, so nothing else would.
 */
export function useManaBalanceRead(address: string | null | undefined, chainId: number, reader: Reader, staleTime: number) {
  const client = useQueryClient();
  useEffect(() => {
    const read = { queryKey: manaBalanceKey(address, chainId), exact: true, type: "active" } as const;
    const again = async (event: Event) => {
      const query: Query | undefined = client.getQueryCache().find(read);
      // One that never answered or failed counts as old too. By the clock, not by what the query last told the page: that
      // waits for a timer, and a device that slept can be back online before it runs.
      if (!query || (query.state.fetchStatus === "idle" && !behind.has(query) && !query.isStaleByTime(staleTime))) return;
      const done = readAgainOn.get(event) ?? new Set();
      if (done.has(query)) return;
      readAgainOn.set(event, done.add(query));
      await client.cancelQueries(read);
      await client.refetchQueries(read);
    };
    window.addEventListener("online", again);
    return () => window.removeEventListener("online", again);
  }, [client, address, chainId, staleTime]);
  return useQuery<bigint>({
    queryKey: manaBalanceKey(address, chainId),
    enabled: !!address,
    staleTime: (query) => (behind.has(query) ? 0 : staleTime),
    networkMode: "always",
    refetchOnReconnect: false,
    queryFn: async ({ signal, queryKey }) => {
      if (!onlineManager.isOnline() && !navigator.onLine) throw new Error("The browser is offline.");
      const query = client.getQueryCache().find({ queryKey, exact: true })!;
      const read = async (mined: bigint | undefined) => {
        if (mined !== undefined && reader.callAt && reader.blockNumber) {
          const since = await within(CATCH_UP_MS, signal, (s) => readSince(mined, address!, chainId, reader as Required<Reader>, s)).catch(() => null);
          signal.throwIfAborted();
          if (since === null) behind.add(query);
          else {
            behind.delete(query);
            return since;
          }
        }
        return within(READ_TIMEOUT_MS, signal, (s) => readManaBalanceWei(address!, chainId, { call: (on, to, data) => reader.call(on, to, data, s) }));
      };
      for (;;) {
        const mined = minedThrough(chainId);
        const balance = await read(mined);
        if (minedThrough(chainId) === mined) return balance;
        signal.throwIfAborted();
      }
    },
  });
}
