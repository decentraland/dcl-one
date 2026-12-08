import { afterEach } from 'vitest'
import type { FeatureFlag } from '../featureFlags'

const enabled = new Set<FeatureFlag>()

afterEach(() => {
  enabled.clear()
})

export function setFeatureFlags(...flags: FeatureFlag[]): void {
  enabled.clear()
  for (const flag of flags) enabled.add(flag)
}

export function getIsFeatureEnabled(flag: FeatureFlag): Promise<boolean> {
  return Promise.resolve(enabled.has(flag))
}
