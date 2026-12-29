import { onlineManager } from "@tanstack/react-query";
import type { Hex } from "viem";

import { manaBalanceKey, readManaBalanceWei } from "@shop/credits/mana-balance-query";
import { bounded, READ_TIMEOUT_MS } from "@web-core/bounded";

type Reader = { call(chainId: number, to: string, data: Hex, signal?: AbortSignal): Promise<Hex> };

/**
 * The MANA `address` holds on one chain, as the Shop and the site's top bar both read it: one key and one read, each with its
 * own `staleTime`. The read always ends, so what waits for the balance says so and can read it again:
 * - one the RPC never answers is let go and fails after a while;
 * - one made offline fails before it asks the RPC, and is made again when the browser is back online. By default the query
 *   would hold it until then, neither read nor failed; and a request still failing by then would be taken for the new read.
 */
export function manaBalanceQuery(address: string | null | undefined, chainId: number, reader: Reader) {
  return {
    queryKey: manaBalanceKey(address, chainId),
    enabled: !!address,
    networkMode: "always",
    refetchOnReconnect: true,
    queryFn: async () => {
      if (!onlineManager.isOnline()) throw new Error("The browser is offline.");
      const request = new AbortController();
      const read = readManaBalanceWei(address!, chainId, { call: (on, to, data) => reader.call(on, to, data, request.signal) });
      return bounded(read, READ_TIMEOUT_MS).finally(() => request.abort());
    },
  } as const;
}
