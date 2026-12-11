import { getRealm } from '~system/Runtime'

const STORAGE_SERVER_ORG = 'https://storage.decentraland.org'
const STORAGE_SERVER_ZONE = 'https://storage.decentraland.zone'

type RealmInfo = { isPreview: boolean; baseUrl: string }

async function resolveRealmInfo(): Promise<RealmInfo> {
  const { realmInfo } = await getRealm({})

  if (!realmInfo) {
    throw new Error('Unable to retrieve realm information')
  }

  return realmInfo
}

let memoizedRealm: Promise<RealmInfo> | null = null

// The realm never changes mid-session; a failed lookup is dropped so a later call retries.
function getRealmInfo(): Promise<RealmInfo> {
  if (!memoizedRealm) {
    memoizedRealm = resolveRealmInfo()
    memoizedRealm.catch(() => {
      memoizedRealm = null
    })
  }
  return memoizedRealm
}

function storageServerUrlFor(realmInfo: RealmInfo): string {
  // Local development / preview mode
  if (realmInfo.isPreview) {
    return realmInfo.baseUrl
  }

  // Staging / testing environment
  if (realmInfo.baseUrl.includes('.zone')) {
    return STORAGE_SERVER_ZONE
  }

  // Production environment
  return STORAGE_SERVER_ORG
}

/**
 * Whether the scene runs in preview mode, where storage is the local preview server.
 * @internal
 */
export async function isPreviewRealm(): Promise<boolean> {
  return (await getRealmInfo()).isPreview
}

/**
 * Determines the correct storage server URL based on the current realm.
 *
 * - If `isPreview` is true, uses the realm's baseUrl (localhost)
 * - If the realm's baseUrl contains `.zone`, uses storage.decentraland.zone
 * - Otherwise, uses storage.decentraland.org (production)
 *
 * The realm never changes mid-session, so the result is memoized; a failed
 * resolution is not memoized so transient getRealm errors can be retried.
 *
 * @returns The storage server base URL
 */
export async function getStorageServerUrl(): Promise<string> {
  return storageServerUrlFor(await getRealmInfo())
}
