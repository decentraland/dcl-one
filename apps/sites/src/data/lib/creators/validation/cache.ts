import { clear, createStore, del, get, set, type UseStore } from 'idb-keyval'
import type { ValidationResult } from './types'

export const CACHE_REVISION = 2

const STAMP_KEY = 'stamp'
const STAMP = JSON.stringify([CACHE_REVISION, __VALIDATOR_VERSION__])

let ready: Promise<UseStore | null> | null = null

function open(): Promise<UseStore | null> {
  ready ??= (async () => {
    // Private windows and blocked site data: run without persistence.
    if (typeof indexedDB === 'undefined') return null
    try {
      const store = createStore('item-validation', 'results')
      if ((await get<string>(STAMP_KEY, store)) !== STAMP) {
        await clear(store)
        await set(STAMP_KEY, STAMP, store)
      }
      return store
    } catch {
      return null
    }
  })()
  return ready
}

export async function readCached(key: string): Promise<ValidationResult | undefined> {
  try {
    const store = await open()
    return store ? await get<ValidationResult>(key, store) : undefined
  } catch {
    return undefined
  }
}

export async function writeCached(key: string, result: ValidationResult): Promise<void> {
  try {
    const store = await open()
    if (store) await set(key, result, store)
  } catch {
    // Quota or a closed connection: the result is only lost for the next reload.
  }
}

export async function deleteCached(keys: string[]): Promise<void> {
  try {
    const store = await open()
    if (store) await Promise.all(keys.map(key => del(key, store)))
  } catch {
    // Nothing to drop.
  }
}

export function resetCacheConnection(): void {
  ready = null
}

/** The persisted entry's key for a react-query key, with the rule-book stamp, so an older tab never writes results a newer one reads. */
export function cacheKey(queryKey: readonly unknown[]): string {
  return JSON.stringify([STAMP, queryKey])
}

export async function cachedRun(
  queryKey: readonly unknown[] | null,
  run: () => Promise<ValidationResult>
): Promise<ValidationResult> {
  if (!queryKey) return run()
  const key = cacheKey(queryKey)
  const hit = await readCached(key)
  if (hit) return hit
  const result = await run()
  await writeCached(key, result)
  return result
}
