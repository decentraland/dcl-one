// Who created an on-chain item, for the Backpack's info card. The session installs the bridge request and hands
// the answers here; an item's creator is asked for once while a card shows it, and kept for the session (a
// published item's creator does not change). A lookup with no answer is asked again on the next showing.
import { useCallback, useSyncExternalStore } from 'react'

type Known = { creator: string | null }

const known = new Map<string, Known>()
const pending = new Set<string>()
const listeners = new Map<string, Set<() => void>>()
let request: ((urn: string) => void) | null = null

/** Where the store's requests go: the session installs the bridge once its driver is up. */
export function setItemCreatorRequester(fn: ((urn: string) => void) | null): void {
  request = fn
  pending.clear()
}

/** The bridge's answer for an item. */
export function receiveItemCreator(urn: string, creator: string | null): void {
  pending.delete(urn)
  known.set(urn, { creator })
  for (const cb of listeners.get(urn) ?? []) cb()
}

function subscribe(urn: string, cb: () => void): () => void {
  let set = listeners.get(urn)
  if (set == null) {
    set = new Set()
    listeners.set(urn, set)
  }
  set.add(cb)
  if (!known.has(urn) && !pending.has(urn) && request != null) {
    pending.add(urn)
    request(urn)
  }
  return () => {
    set.delete(cb)
    if (set.size === 0) {
      listeners.delete(urn)
      pending.delete(urn)
    }
  }
}

/** The creator's address of the item shown, `null` when it has none, `undefined` while unknown. No urn asks
 *  nothing. */
export function useItemCreator(urn: string | undefined): string | null | undefined {
  const sub = useCallback((cb: () => void) => (urn == null ? () => undefined : subscribe(urn, cb)), [urn])
  return useSyncExternalStore(sub, () => (urn == null ? undefined : known.get(urn)?.creator))
}

/** Forgets every answer (a new session). */
export function resetItemCreators(): void {
  known.clear()
  pending.clear()
}
