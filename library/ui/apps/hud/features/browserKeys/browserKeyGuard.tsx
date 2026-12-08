// The chords the browser keeps from the page while the player holds a bound modifier: Ctrl+W
// closes the tab when the walk key (left Ctrl) is down with forward (W). Inside the web shell this
// page tells the shell which keys are bound and when a bound Ctrl or Cmd is held, so the shell asks
// before the page goes then (apps/bevy-explorer/src/play/shell/keyGuard.ts) and locks the bound keys
// in fullscreen. After a kept chord the HUD says what happened, once the player is back on the page.
//
// The chords are the ones Chrome reserves (Chromium chrome/browser/ui/accelerator_table.cc,
// kReservedCommandIds, with their accelerators there): close tab (W, and F4 with Ctrl), close
// window (Shift+W), new tab (T), restore tab (Shift+T), new window (N), new incognito window
// (Shift+N), next and previous tab (Tab and Shift+Tab, PageDown and PageUp, with Ctrl only). The
// platform accelerator is Ctrl, Cmd on a Mac. Ctrl+1..9 picks a tab but is not reserved: the page
// keeps it. In fullscreen (the shell's keyboard lock) none of them reaches the browser.

import { KeyCap } from '@dcl/one-ui'
import { showToast } from '../../design'
import {
  bindingsForAction,
  getBindingsSnapshot,
  isKeyWire,
  labelForInput,
  onBindingsChange,
  type BindingsSnapshot
} from '../../lib/bindingLabels'
import { onShellMessage, postToShell } from '@explorer-core/lib/shell'

/** The engine names the OS key Super; a KeyboardEvent's `code` says Meta. */
export const domCode = (wire: string): string => wire.replace(/^Super(Left|Right)$/, 'Meta$1')

/** Every key bound to an action, as KeyboardEvent codes, sorted. */
export function boundKeyCodes(snap: BindingsSnapshot): string[] {
  const codes = new Set<string>()
  for (const [, inputs] of snap.bindings) for (const input of inputs) if (isKeyWire(input)) codes.add(domCode(input))
  return [...codes].sort()
}

const CTRL = new Set(['ControlLeft', 'ControlRight'])
const META = new Set(['MetaLeft', 'MetaRight'])
/** The modifiers whose hold arms the shell's question: Ctrl, and Cmd on a Mac. */
const GUARD_MODIFIERS = new Set([...CTRL, ...META])

/** A kept chord's key: with the platform accelerator (Ctrl, Cmd on a Mac), or with Ctrl on every platform. */
const RESERVED: Record<string, 'platform' | 'ctrl'> = {
  KeyW: 'platform',
  KeyT: 'platform',
  KeyN: 'platform',
  Tab: 'ctrl',
  PageUp: 'ctrl',
  PageDown: 'ctrl',
  F4: 'ctrl'
}

export interface BrowserChord {
  /** the held modifier's code */
  modifier: string
  /** the chord's key code */
  key: string
}

/** The kept chord this keydown makes with the held modifiers, when its key and its modifier are both bound. */
export function keptChord(code: string, held: ReadonlySet<string>, bound: ReadonlySet<string>, mac: boolean): BrowserChord | null {
  const needs = RESERVED[code]
  if (needs == null || !bound.has(code) || (mac && code === 'F4')) return null
  const platform = mac ? META : CTRL
  const modifiers = needs === 'platform' ? platform : CTRL
  const modifier = [...held].find((m) => modifiers.has(m) && bound.has(m))
  return modifier != null ? { modifier, key: code } : null
}

const isMac = (): boolean => /Mac/.test(navigator.platform)

const MODIFIER_LABELS: Record<string, string> = { ControlLeft: 'Ctrl', ControlRight: 'Ctrl', MetaLeft: 'Cmd', MetaRight: 'Cmd' }

/** The notice after a kept chord: what the browser did, and how to walk without the chord. */
export function showBrowserChordToast(chord: BrowserChord): void {
  const snap = getBindingsSnapshot()
  const modifier = MODIFIER_LABELS[chord.modifier] ?? labelForInput(snap, chord.modifier)
  const key = labelForInput(snap, chord.key)
  const walks = bindingsForAction(snap, { Scene: 'IaWalk' }).map(domCode).includes(chord.modifier)
  showToast(
    <span>
      The browser catches <KeyCap label={modifier} />+<KeyCap label={key} />.{' '}
      {walks ? (
        <>
          Tap <KeyCap label={modifier} /> to toggle walk, or press <KeyCap label="F11" /> for fullscreen to hold it.
        </>
      ) : (
        <>
          Press <KeyCap label="F11" /> for fullscreen to use it.
        </>
      )}
    </span>,
    { key: 'browser-chord', duration: 8000 }
  )
}

export interface BrowserKeyGuardOptions {
  post?: (message: { type: string; [key: string]: unknown }) => void
  listen?: typeof onShellMessage
  toast?: (chord: BrowserChord) => void
  /** How long after a kept chord the page must still be here before the notice: a closed tab never shows it. */
  delayMs?: number
}

/** Starts relaying the bound keys and the bound modifier's hold to the shell, and the notice after a kept chord. Returns the stop. */
export function startBrowserKeyGuard({
  post = postToShell,
  listen = onShellMessage,
  toast = showBrowserChordToast,
  delayMs = 1000
}: BrowserKeyGuardOptions = {}): () => void {
  let codes = ''
  let bound = new Set<string>()
  const held = new Set<string>()
  let armed = false
  let locked = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let waiting: BrowserChord | null = null

  const sync = (): void => {
    const next = [...held].some((m) => bound.has(m))
    if (next === armed) return
    armed = next
    post({ type: 'bevy-shell:modifier', held: armed })
  }
  const relayBindings = (): void => {
    const next = boundKeyCodes(getBindingsSnapshot())
    if (next.join() === codes) return
    codes = next.join()
    bound = new Set(next)
    post({ type: 'bevy-shell:bindings', codes: next })
    sync()
  }

  const back = (): boolean => document.visibilityState === 'visible' && document.hasFocus()
  const showWhenBack = (): void => {
    if (waiting == null || !back()) return
    const chord = waiting
    waiting = null
    toast(chord)
  }

  const onKey = (e: KeyboardEvent): void => {
    if (GUARD_MODIFIERS.has(e.code)) {
      if (e.type === 'keydown') held.add(e.code)
      else held.delete(e.code)
      sync()
      return
    }
    if (e.type !== 'keydown' || e.repeat || locked) return
    const chord = keptChord(e.code, held, bound, isMac())
    if (chord == null) return
    if (timer != null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      waiting = chord
      showWhenBack()
    }, delayMs)
  }
  // a keyup the page never hears (the browser took the chord, another window took the focus)
  const onBlur = (): void => {
    held.clear()
    sync()
  }

  relayBindings()
  const offBindings = onBindingsChange(relayBindings)
  const offLock = listen('bevy-shell:keyboard-lock', (m) => {
    locked = m.locked === true
  })
  window.addEventListener('keydown', onKey, true)
  window.addEventListener('keyup', onKey, true)
  window.addEventListener('blur', onBlur)
  window.addEventListener('focus', showWhenBack)
  document.addEventListener('visibilitychange', showWhenBack)
  return () => {
    offBindings()
    offLock()
    if (timer != null) clearTimeout(timer)
    window.removeEventListener('keydown', onKey, true)
    window.removeEventListener('keyup', onKey, true)
    window.removeEventListener('blur', onBlur)
    window.removeEventListener('focus', showWhenBack)
    document.removeEventListener('visibilitychange', showWhenBack)
  }
}
