import { useQuery } from '@tanstack/react-query'
import { type FeatureFlag, getIsFeatureEnabled } from '@/data/lib/creators/featureFlags'

const STALE_TIME_MS = 60_000

export type FeatureFlagState = {
  enabled: boolean
  isLoading: boolean
}

type Options = {
  enabled?: boolean
}

export function useFeatureFlag(flag: FeatureFlag, { enabled = true }: Options = {}): FeatureFlagState {
  const query = useQuery({
    queryKey: ['feature-flag', flag],
    queryFn: () => getIsFeatureEnabled(flag),
    enabled,
    staleTime: STALE_TIME_MS
  })
  return { enabled: query.data === true, isLoading: query.isLoading }
}
