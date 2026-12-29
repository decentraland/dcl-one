import { onlineManager, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import type { Hex } from "viem";

import { manaBalanceKey, readManaBalanceWei } from "@shop/credits/mana-balance-query";
import { bounded, READ_TIMEOUT_MS } from "@web-core/bounded";

type Reader = { call(chainId: number, to: string, data: Hex, signal?: AbortSignal): Promise<Hex> };

/**
 * The MANA `address` holds on one chain, as the Shop and the site's top bar both read it: one key and one read, each with its
 * own `staleTime`. The read always ends, so what waits for the balance says so and can read it again:
 * - one the RPC never answers is let go and fails after a while;
 * - one made offline fails, where by default the query would hold it, neither read nor failed;
 * - one that failed, or was still going, is made again when the browser says it is back online. react-query alone would miss
 *   a page that opened offline, since it takes the browser for online until told otherwise, and would take a request sent
 *   before that, which may still fail, for the new read.
 */
export function useManaBalanceRead(address: string | null | undefined, chainId: number, reader: Reader, staleTime: number) {
  const client = useQueryClient();
  useEffect(() => {
    const read = { queryKey: manaBalanceKey(address, chainId), exact: true, type: "active" } as const;
    const again = async () => {
      const state = client.getQueryState(read.queryKey);
      if (state?.status !== "error" && state?.fetchStatus !== "fetching") return;
      await client.cancelQueries(read);
      await client.refetchQueries(read);
    };
    window.addEventListener("online", again);
    return () => window.removeEventListener("online", again);
  }, [client, address, chainId]);
  return useQuery({
    queryKey: manaBalanceKey(address, chainId),
    enabled: !!address,
    staleTime,
    networkMode: "always",
    refetchOnReconnect: true,
    queryFn: async () => {
      if (!onlineManager.isOnline()) throw new Error("The browser is offline.");
      const request = new AbortController();
      const read = readManaBalanceWei(address!, chainId, { call: (on, to, data) => reader.call(on, to, data, request.signal) });
      return bounded(read, READ_TIMEOUT_MS).finally(() => request.abort());
    },
  });
}
