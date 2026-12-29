import type { Hex } from "viem";

import { manaBalanceKey, readManaBalanceWei } from "@shop/credits/mana-balance-query";
import { bounded, READ_TIMEOUT_MS } from "@web-core/bounded";

type Reader = { call(chainId: number, to: string, data: Hex, signal?: AbortSignal): Promise<Hex> };

/**
 * The MANA `address` holds on one chain, as the Shop and the site's top bar both read it: one key and one read, each with its
 * own `staleTime`. The read always ends, so what waits for the balance says so and can read it again: one the RPC never
 * answers is let go and fails after a while, and one made offline fails at once, to be read again when the browser is back
 * online. By default the query would hold it until then, neither read nor failed.
 */
export function manaBalanceQuery(address: string | null | undefined, chainId: number, reader: Reader) {
  return {
    queryKey: manaBalanceKey(address, chainId),
    enabled: !!address,
    networkMode: "always",
    refetchOnReconnect: true,
    queryFn: () => bounded(readManaBalanceWei(address!, chainId, { call: (on, to, data) => reader.call(on, to, data, AbortSignal.timeout(READ_TIMEOUT_MS)) }), READ_TIMEOUT_MS),
  } as const;
}
