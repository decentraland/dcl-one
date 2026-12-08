// The Shop's rollout flags from the feature-flags service's `dapps.json`, under the keys `dapps-<feature>`.
// Read through TanStack (the HUD's only server cache): fresh for a minute, 3s timeout, one retry, last answer kept on failure.
// Discovery fetchers read creator sales from the module snapshot, so each answer is primed into them first. Transitional.

import { queryOptions, useQuery } from '@tanstack/react-query'
import type { RemoteFlag } from '@shop/discovery/lib/rolloutFlags'
import { primeRemoteFlags, readRemoteFlags } from '@shop-host'

const READ_TIMEOUT_MS = 3_000

export const flagQueries = {
  dapps: () =>
    queryOptions({
      queryKey: ['featureFlags', 'dapps'] as const,
      queryFn: async ({ signal }) => {
        // Variants go with the flags: priming without them drops My Store's address list for the whole document.
        const { flags, variants } = await readRemoteFlags(AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]))
        primeRemoteFlags(flags, variants)
        return flags
      },
      staleTime: 60_000,
      retry: 1,
      retryDelay: 0
    })
}

export function useShopFlag(flag: RemoteFlag): boolean | undefined {
  const { data, isError } = useQuery({ ...flagQueries.dapps(), select: (flags) => flags[`dapps-${flag}`] === true })
  return data ?? (isError ? false : undefined)
}
