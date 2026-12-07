// The launch values the player said the gate need not ask about again (features/gate in the HUD):
// exact `name=value` pairs, never a whole param. A pair is added only from the gate, by the
// player ticking its option, and kept with the HUD's other stored values (lib/prefs), so it is as
// protected as they are: nothing a link carries can add one.
//
// The stored values are read once the HUD is about to render, so nothing here runs at module load.

import type { UntrustedParam } from '../hostContract'
import { PREF, getPref, setPref } from './prefs'

/** One remembered launch value: the param's name and the exact value the gate showed. */
export type AllowedLaunchValue = readonly [name: string, value: string]

// The oldest pair drops past this: a list nobody prunes must not grow without bound.
const MAX_PAIRS = 50

const NONE: readonly AllowedLaunchValue[] = []
let pairs: readonly AllowedLaunchValue[] | null = null
const listeners = new Set<() => void>()

const isPair = (entry: unknown): entry is AllowedLaunchValue =>
  Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && typeof entry[1] === 'string'

/** What is stored, read on first use. Anything that is not the list reads as no list. */
function load(): readonly AllowedLaunchValue[] {
  if (pairs != null) return pairs
  try {
    const stored: unknown = JSON.parse(getPref(PREF.launchAllowed) ?? '[]')
    pairs = Array.isArray(stored) ? stored.filter(isPair).slice(-MAX_PAIRS) : NONE
  } catch {
    pairs = NONE
  }
  return pairs
}

function store(next: readonly AllowedLaunchValue[]): void {
  pairs = next
  setPref(PREF.launchAllowed, JSON.stringify(next))
  listeners.forEach((listener) => listener())
}

const same = (pair: AllowedLaunchValue, name: string, value: string): boolean => pair[0] === name && pair[1] === value

/** The remembered pairs, oldest first. The same array until the list changes. */
export function allowedLaunchValues(): readonly AllowedLaunchValue[] {
  return load()
}

/** Told when the list changes. */
export function subscribeAllowedLaunchValues(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Whether the player said not to ask about this exact value of this param. A row the gate may
 *  not remember is asked about whatever is stored. */
export function isLaunchValueAllowed(param: UntrustedParam): boolean {
  return param.canRemember === true && load().some((pair) => same(pair, param.name, param.value))
}

/** Remember each of these rows the gate may remember (`canRemember`), as the exact value shown. */
export function allowLaunchValues(params: readonly UntrustedParam[]): void {
  let next = load()
  for (const param of params) {
    if (param.canRemember !== true) continue
    next = [...next.filter((pair) => !same(pair, param.name, param.value)), [param.name, param.value]]
  }
  if (next !== load()) store(next.slice(-MAX_PAIRS))
}

/** Forget every remembered pair: each asks again at its next launch. */
export function forgetLaunchValues(): void {
  if (load().length > 0) store(NONE)
}

/** Drop what was read from the store: for tests. */
export function resetLaunchAllowed(): void {
  pairs = null
}
