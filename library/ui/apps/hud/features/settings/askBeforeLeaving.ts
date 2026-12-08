
import { useSyncExternalStore } from 'react'
import { PREF, getPref, setPref } from '@explorer-core/lib/prefs'

let ask: boolean | null = null
const listeners = new Set<() => void>()

function getAsk(): boolean {
  ask ??= getPref(PREF.askBeforeLeaving) === '1'
  return ask
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useAskBeforeLeaving(): boolean {
  return useSyncExternalStore(subscribe, getAsk)
}

export function setAskBeforeLeaving(on: boolean): void {
  setPref(PREF.askBeforeLeaving, on ? '1' : '0')
  ask = on
  listeners.forEach((l) => l())
}
