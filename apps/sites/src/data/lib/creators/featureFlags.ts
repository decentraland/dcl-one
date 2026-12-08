// Decentraland feature flags, read through the site's `/internal/feature-flags` like the rest of Sites: a cached
// fetch behind an async accessor, keyed `${app}-${feature}`.

export enum FeatureFlag {
  /**
   * Ceiling for the Unity wearable preview, shared with the shop and the legacy builder: one switch turns
   * Unity off across every dapp. The device heuristic in `lib/pickRenderer` still applies on top.
   */
  UNITY_WEARABLE_PREVIEW = 'unity-wearable-preview',
  CAMPAIGN = 'campaign',
  MAINTENANCE = 'maintenance',
  WEARABLE_UTILITY = 'wearable-utility',
  VRM_OPTOUT = 'vrm-optout',
  BLENDER_LIVE_PREVIEW = 'blender-live-preview',
  OFFCHAIN_PUBLIC_ITEM_ORDERS = 'offchain-public-item-orders',
  CREDITS_PRIMARY_LISTINGS = 'credits-primary-listings',
  SHOP_CREDITS_FOR_COLLECTIONS_FEE = 'shop-credits-for-collections-fee',
  BLOCK_PUBLISH_ON_VALIDATION_ERRORS = 'block-publish-on-validation-errors',
  COLLECTION_DISCOUNTS = 'collection-discounts',
  SHOP_CREATOR_SALES = 'shop-creator-sales',
  SHOP_LEGACY_COUPONS = 'shop-legacy-coupons',
  AUTO_CURATION_REVIEW_FLOW = 'auto-curation-review-flow'
}

const APPLICATION: Record<FeatureFlag, string> = {
  [FeatureFlag.UNITY_WEARABLE_PREVIEW]: 'dapps',
  [FeatureFlag.CAMPAIGN]: 'builder',
  [FeatureFlag.MAINTENANCE]: 'builder',
  [FeatureFlag.WEARABLE_UTILITY]: 'dapps',
  [FeatureFlag.VRM_OPTOUT]: 'builder',
  [FeatureFlag.BLENDER_LIVE_PREVIEW]: 'builder',
  [FeatureFlag.OFFCHAIN_PUBLIC_ITEM_ORDERS]: 'dapps',
  [FeatureFlag.CREDITS_PRIMARY_LISTINGS]: 'builder',
  [FeatureFlag.SHOP_CREDITS_FOR_COLLECTIONS_FEE]: 'builder',
  [FeatureFlag.BLOCK_PUBLISH_ON_VALIDATION_ERRORS]: 'builder',
  [FeatureFlag.COLLECTION_DISCOUNTS]: 'builder',
  [FeatureFlag.SHOP_CREATOR_SALES]: 'dapps',
  [FeatureFlag.SHOP_LEGACY_COUPONS]: 'dapps',
  [FeatureFlag.AUTO_CURATION_REVIEW_FLOW]: 'builder'
}

const TTL_MS = 60_000
const TIMEOUT_MS = 3_000

type Snapshot = { flags: Record<string, boolean>; fetchedAt: number }

const snapshots = new Map<string, Snapshot>()
const inFlight = new Map<string, Promise<Snapshot>>()

async function fetchSnapshot(application: string): Promise<Snapshot> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    // Read through this site: the flag service answers by the asking site, which only the server can name.
    const query = new URLSearchParams({ app: application, variants: '1' })
    const response = await fetch(`/internal/feature-flags?${query}`, { signal: controller.signal })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`feature flags request failed with ${response.status}`)
    }
    const body = (await response.json()) as { flags?: Record<string, boolean> }
    return { flags: body.flags ?? {}, fetchedAt: Date.now() }
  } finally {
    clearTimeout(timer)
  }
}

// A failed fetch is not cached: the next read retries, so an outage never outlives itself.
async function getSnapshot(application: string): Promise<Snapshot> {
  const cached = snapshots.get(application)
  if (cached && Date.now() - cached.fetchedAt < TTL_MS) return cached
  let pending = inFlight.get(application)
  if (!pending) {
    pending = fetchSnapshot(application)
      .then(fresh => {
        snapshots.set(application, fresh)
        return fresh
      })
      .finally(() => {
        inFlight.delete(application)
      })
    inFlight.set(application, pending)
  }
  return await pending
}

function devOverrideFor(flag: FeatureFlag): boolean | undefined {
  if (!import.meta.env.DEV) return undefined
  const raw = import.meta.env.VITE_FEATURE_FLAG_OVERRIDES
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  for (const entry of raw.split(',')) {
    const separator = entry.indexOf(':')
    if (separator === -1) continue
    if (entry.slice(0, separator).trim() !== String(flag)) continue
    const value = entry.slice(separator + 1).trim()
    if (value === 'true') return true
    if (value === 'false') return false
  }
  return undefined
}

export async function getIsFeatureEnabled(flag: FeatureFlag): Promise<boolean> {
  const override = devOverrideFor(flag)
  if (override !== undefined) return override
  const application = APPLICATION[flag]
  try {
    return (await getSnapshot(application)).flags[`${application}-${flag}`] === true
  } catch {
    return false
  }
}

export function resetFeatureFlagsCache(): void {
  snapshots.clear()
  inFlight.clear()
}
