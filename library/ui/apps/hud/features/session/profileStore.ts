import { looksClaimed } from '@explorer-core/engine/mention'
import { nextRequestId } from '@explorer-core/engine/requestIds'
import { useCallback, useSyncExternalStore } from 'react'
import type { Profile } from '@explorer-core/engine/protocol'
import { userColor } from '@explorer-core/lib/identity'

export const profileKey = (address: string): string => address.toLowerCase()

export interface ProfileSeed {
  address: string
  name: string
  picture?: string
  claimed?: boolean
  nameColor?: { r: number; g: number; b: number }
}

interface Entry {
  profile: Profile | undefined
  full: boolean
  extras: boolean
  missingAt: number | undefined
  announced: number | undefined
  /** The local player's profile only: set when the engine announces a version below `peak`. It put an
   *  earlier profile back (an edit failed to deploy), so untagged messages above it are stale while
   *  the engine announces versions below the peak. Another player's profile can
   *  reach the engine's cache before their avatar announces an older version, which is no revert. */
  revertedTo: number | undefined
  /** The local player's profile only: the highest version the engine announced (or, before any, the
   *  copy held). Edit versions are never reused in a session, so an announcement below it is a
   *  profile put back, even one above an earlier revert: an older edit that landed after a newer one
   *  failed. */
  peak: number | undefined
  requestId: number | undefined
  pending: boolean
  subscribers: number
  idleSince: number
}

const IDLE_TTL = 120_000
const MISSING_TTL = 60_000
const SWEEP_EVERY = 30_000

const EXTRAS = ['badges', 'equippedWearables', 'equippedEmotes', 'official'] as const

const entries = new Map<string, Entry>()
const listeners = new Map<string, Set<() => void>>()
let request: (address: string, extras: boolean, requestId: number) => void = () => {}
let lastSweep = 0
let own: string | undefined
let editing: string | undefined

const isAddress = (key: string): boolean => key.startsWith('0x')
const notify = (key: string): void => listeners.get(key)?.forEach((l) => l())

const blank = (): Entry => ({
  profile: undefined,
  full: false,
  extras: false,
  missingAt: undefined,
  announced: undefined,
  revertedTo: undefined,
  peak: undefined,
  requestId: undefined,
  pending: false,
  subscribers: 0,
  idleSince: Date.now()
})

function entry(key: string): Entry {
  let e = entries.get(key)
  if (e == null) {
    e = blank()
    entries.set(key, e)
  }
  return e
}

function sweep(now: number): void {
  if (now - lastSweep < SWEEP_EVERY) return
  lastSweep = now
  for (const [key, e] of entries) {
    if (key !== own && e.subscribers === 0 && !e.pending && now - e.idleSince > IDLE_TTL) {
      entries.delete(key)
      listeners.delete(key)
    }
  }
}

function readProfile(key: string, e: Entry, extras: boolean): void {
  e.requestId = nextRequestId()
  e.pending = true
  e.missingAt = undefined
  request(key, extras, e.requestId)
}

function ensureFetched(key: string, now: number): void {
  const e = entries.get(key)
  if (key === editing || e == null || e.full || e.pending || !isAddress(key)) return
  if (e.missingAt != null && now - e.missingAt < MISSING_TTL) return
  readProfile(key, e, false)
}

export function setProfileRequester(fn: (address: string, extras: boolean, requestId: number) => void): void {
  request = fn
}

export function subscribeProfile(key: string, cb: () => void): () => void {
  let set = listeners.get(key)
  if (set == null) {
    set = new Set()
    listeners.set(key, set)
  }
  set.add(cb)
  const e = entry(key)
  e.subscribers += 1
  const now = Date.now()
  ensureFetched(key, now)
  sweep(now)
  return () => {
    set.delete(cb)
    const cur = entries.get(key)
    if (cur == null) return
    cur.subscribers = Math.max(0, cur.subscribers - 1)
    if (cur.subscribers === 0) cur.idleSince = Date.now()
  }
}

export function useProfile(address: string): Profile | undefined {
  const key = profileKey(address)
  const subscribe = useCallback((cb: () => void) => subscribeProfile(key, cb), [key])
  return useSyncExternalStore(subscribe, () => entries.get(key)?.profile)
}

export const peekProfile = (address: string): Profile | undefined => entries.get(profileKey(address))?.profile

const sameRgb = (a?: { r: number; g: number; b: number }, b?: { r: number; g: number; b: number }): boolean =>
  a === b || (a != null && b != null && a.r === b.r && a.g === b.g && a.b === b.b)

export function seedProfiles(seeds: readonly ProfileSeed[]): void {
  const now = Date.now()
  for (const seed of seeds) {
    if (seed.address === '' || seed.name.trim() === '') continue
    const key = profileKey(seed.address)
    const e = entry(key)
    if (e.subscribers === 0) e.idleSince = now
    if (e.full || key === editing) continue
    const prev = e.profile
    const picture = seed.picture ?? prev?.picture
    const claimed = seed.claimed ?? looksClaimed(seed.name)
    const nameColor = seed.nameColor ?? prev?.nameColor
    if (prev != null && prev.name === seed.name && prev.picture === picture && prev.hasClaimedName === claimed && sameRgb(prev.nameColor, nameColor)) continue
    e.profile = { address: seed.address, name: seed.name, picture, hasClaimedName: claimed, nameColor, isGuest: prev?.isGuest ?? false }
    notify(key)
  }
  sweep(now)
}

function isStaleVersion(e: Entry, profile: Profile | null): boolean {
  const v = profile?.version
  return v != null && e.announced != null && (v < e.announced || (e.revertedTo != null && v > e.revertedTo))
}

export function receiveProfile(address: string, profile: Profile | null, requestId?: number): void {
  const key = profileKey(address)
  const e = requestId == null ? entry(key) : entries.get(key)
  if (key === editing || e == null || (requestId != null && e.requestId !== requestId)) return
  e.pending = false
  if (requestId == null && isStaleVersion(e, profile)) return
  if (profile == null) {
    e.missingAt = Date.now()
    return
  }
  applyProfile(key, e, profile)
}

export function profileReadFailed(address: string, requestId: number): void {
  const e = entries.get(profileKey(address))
  if (e?.requestId !== requestId) return
  e.requestId = undefined
  e.pending = false
}

export function receiveOwnProfile(profile: Profile): boolean {
  const key = profileKey(profile.address)
  const e = entry(key)
  if (key === editing || isStaleVersion(e, profile)) return false
  applyProfile(key, e, profile)
  return true
}

function applyProfile(key: string, e: Entry, profile: Profile): void {
  e.missingAt = undefined
  const prev = e.profile
  const next: Profile = { ...profile }
  if (prev != null) {
    // The engine's copy replaces what a list seeded, but only where it says something: a profile
    // with no snapshot must not blank a face the friends service supplied, and vice versa when
    // that service stops sending faces — either way the row keeps the one it has.
    if (next.name === '' || next.name.toLowerCase() === key) next.name = prev.name
    if (next.picture == null) next.picture = prev.picture
    // A plain identity reply carries no badges, equipped items or official mark; a passport's extras survive
    // the re-reads that follow. Everything else is the engine's word, including a cleared field.
    for (const k of EXTRAS) if (next[k] === undefined && prev[k] !== undefined) Object.assign(next, { [k]: prev[k] })
  }
  e.profile = next
  e.full = true
  notify(key)
  sweep(Date.now())
}

export function beginProfileSave(address: string, edit: (profile: Profile) => Profile): void {
  const key = profileKey(address)
  const e = entry(key)
  editing = key
  e.requestId = undefined
  e.pending = false
  if (e.profile) {
    e.profile = edit(e.profile)
    notify(key)
  }
}

export function finishProfileSave(address: string, profile: Profile | null): void {
  const key = profileKey(address)
  if (key !== editing) return
  editing = undefined
  const e = entry(key)
  if (profile) {
    if (profile.version != null && (e.announced == null || profile.version >= e.announced)) {
      e.announced = profile.version
      e.revertedTo = undefined
    }
    applyProfile(key, e, profile)
  } else {
    e.profile = undefined
    e.full = false
    notify(key)
  }
  if (e.subscribers > 0 || e.extras) readProfile(key, e, e.extras)
}

export function requestPassport(address: string): void {
  const key = profileKey(address)
  if (!isAddress(key)) return
  const e = entry(key)
  e.extras = true
  if (key !== editing) readProfile(key, e, true)
}

export function profileChanged(address: string, version: number): void {
  const key = profileKey(address)
  const e = entries.get(key)
  if (e == null) return
  const last = key === own ? (e.peak ?? e.announced ?? (e.full ? e.profile?.version : undefined)) : undefined
  e.revertedTo = last != null && version < last ? version : undefined
  if (key === own) e.peak = Math.max(last ?? version, version)
  e.announced = version
  if (key === editing) return
  if (e.subscribers === 0) {
    entries.set(key, { ...blank(), announced: e.announced, revertedTo: e.revertedTo, peak: e.peak })
    listeners.delete(key)
    return
  }
  readProfile(key, e, e.extras)
}

export function setOwnProfile(address: string | null): void {
  const next = address == null ? undefined : profileKey(address)
  if (own != null && own !== next) {
    const e = entries.get(own)
    if (e != null) {
      if (editing === own) {
        e.profile = undefined
        e.full = false
        notify(own)
      }
      e.announced = undefined
      e.revertedTo = undefined
      e.peak = undefined
      e.requestId = undefined
      e.pending = false
    }
  }
  if (editing !== next) editing = undefined
  own = next
}

export function resetProfileStore(): void {
  entries.clear()
  listeners.clear()
  request = () => {}
  lastSweep = 0
  own = undefined
  editing = undefined
}

export function knownUserColor(address: string, name: string): string {
  const p = peekProfile(address)
  return userColor(address, p?.name ?? name, p?.hasClaimedName, p?.nameColor)
}
