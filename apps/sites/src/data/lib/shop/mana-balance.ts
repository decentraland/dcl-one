import { onlineManager, useQuery, useQueryClient, type Query } from "@tanstack/react-query";
import { useEffect } from "react";
import type { Hex } from "viem";

import { manaBalanceKey, readManaBalanceWei } from "@shop/credits/mana-balance-query";
import { bounded, READ_TIMEOUT_MS } from "@web-core/bounded";

type Reader = { call(chainId: number, to: string, data: Hex, signal?: AbortSignal): Promise<Hex> };

/** The balances each `online` event has had read again: it reaches every place that shows one, and one new read serves them all. */
const readAgainOn = new WeakMap<Event, Set<Query>>();

/**
 * The MANA `address` holds on one chain, as the Shop and the site's top bar both read it: one key and one read, each with its
 * own `staleTime`. The read always ends, so what waits for the balance says so and can read it again:
 * - one the RPC never answers is let go and fails after a while;
 * - one made offline fails, where by default the query would hold it, neither read nor failed. Both react-query and the browser
 *   must say it is offline: react-query misses what the browser says while nothing on screen uses it;
 * - one that failed, is old or was still going is made again when the browser says it is back online. Not left to react-query:
 *   it would miss a page that opened offline, since it takes the browser for online until told otherwise, and would take a
 *   request sent before that, which may still fail, for the new read.
 */
export function useManaBalanceRead(address: string | null | undefined, chainId: number, reader: Reader, staleTime: number) {
  const client = useQueryClient();
  useEffect(() => {
    const read = { queryKey: manaBalanceKey(address, chainId), exact: true, type: "active" } as const;
    const again = async (event: Event) => {
      const query: Query | undefined = client.getQueryCache().find(read);
      // One that never answered or failed counts as old too. By the clock, not by what the query last told the page: that
      // waits for a timer, and a device that slept can be back online before it runs.
      if (!query || (query.state.fetchStatus === "idle" && !query.isStaleByTime(staleTime))) return;
      const done = readAgainOn.get(event) ?? new Set();
      if (done.has(query)) return;
      readAgainOn.set(event, done.add(query));
      await client.cancelQueries(read);
      await client.refetchQueries(read);
    };
    window.addEventListener("online", again);
    return () => window.removeEventListener("online", again);
  }, [client, address, chainId, staleTime]);
  return useQuery({
    queryKey: manaBalanceKey(address, chainId),
    enabled: !!address,
    staleTime,
    networkMode: "always",
    refetchOnReconnect: false,
    queryFn: async ({ signal }) => {
      if (!onlineManager.isOnline() && !navigator.onLine) throw new Error("The browser is offline.");
      const request = new AbortController();
      signal.addEventListener("abort", () => request.abort());
      const read = readManaBalanceWei(address!, chainId, { call: (on, to, data) => reader.call(on, to, data, request.signal) });
      return bounded(read, READ_TIMEOUT_MS).finally(() => request.abort());
    },
  });
}
