// The chords the browser keeps from the page while the player holds a bound modifier: Ctrl+W
// closes the tab when the walk key (left Ctrl) is down with forward (W). Inside the web shell this
// page tells the shell which keys are bound and when a bound Ctrl or Cmd is held, so the shell asks
// before the page goes then (apps/bevy-explorer/src/play/shell/keyGuard.ts) and locks the bound keys
// in fullscreen. After a kept chord the HUD says what happened, once the player is back on the page.
//
// A kept chord never reaches the page: Chrome takes the ones it reserves (Chromium
// chrome/browser/ui/accelerator_table.cc, kReservedCommandIds: close tab or window, new tab or
// window, next and previous tab) before the page sees the keydown. So the notice follows what the
// chord did instead. Ctrl+W, Ctrl+Shift+W and Ctrl+F4 go to leave the page: the shell asks first and,
// when the page is still here a moment later, says so (bevy-shell:browser-chord). Ctrl+T, Ctrl+N and
// Ctrl+Tab take the player to another tab or window: the page is hidden or loses the focus with the
// bound modifier held. In fullscreen Chrome keeps only its fullscreen keys, so the chords reach the
// page and no notice comes.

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

export interface BrowserChord {
  /** the bound modifier the player held */
  modifier: string
  /** the chord went to leave the page (Ctrl+W) and the player stayed, rather than to another tab or window */
  leave: boolean
}

const MODIFIER_LABELS: Record<string, string> = { ControlLeft: 'Ctrl', ControlRight: 'Ctrl', MetaLeft: 'Cmd', MetaRight: 'Cmd' }

/** The notice after a kept chord: what the browser did, and how to walk without the chord. */
export function showBrowserChordToast(chord: BrowserChord): void {
  const snap = getBindingsSnapshot()
  const modifier = MODIFIER_LABELS[chord.modifier] ?? labelForInput(snap, chord.modifier)
  const walks = bindingsForAction(snap, { Scene: 'IaWalk' }).map(domCode).includes(chord.modifier)
  showToast(
    <span>
      {chord.leave ? (
        <>
          The browser catches <KeyCap label={modifier} />+<KeyCap label="W" />.{' '}
        </>
      ) : (
        <>
          The browser catches <KeyCap label={modifier} />+<KeyCap label="T" /> and other <KeyCap label={modifier} /> shortcuts.{' '}
        </>
      )}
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
}

/** Starts relaying the bound keys and the bound modifier's hold to the shell, and the notice after a kept chord. Returns the stop. */
export function startBrowserKeyGuard({
  post = postToShell,
  listen = onShellMessage,
  toast = showBrowserChordToast
}: BrowserKeyGuardOptions = {}): () => void {
  let codes = ''
  let bound = new Set<string>()
  const held = new Set<string>()
  let armed = false
  // the bound modifier last held: the shell's word comes after the page heard it let go
  let lastModifier = 'ControlLeft'
  let waiting: BrowserChord | null = null

  const sync = (): void => {
    const holding = [...held].find((m) => bound.has(m))
    if (holding != null) lastModifier = holding
    const next = holding != null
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
  // the page went from the player with the bound modifier held: a chord took them to another tab
  // or window. Not in fullscreen, where the chords reach the page
  const away = (): void => {
    if (armed && document.fullscreenElement == null && waiting == null) waiting = { modifier: lastModifier, leave: false }
  }

  const onKey = (e: KeyboardEvent): void => {
    if (!GUARD_MODIFIERS.has(e.code)) return
    if (e.type === 'keydown') held.add(e.code)
    else held.delete(e.code)
    sync()
  }
  // a keyup the page never hears (the browser took the chord, another window took the focus)
  const onBlur = (): void => {
    away()
    held.clear()
    sync()
  }
  const onVisibility = (): void => {
    if (document.visibilityState === 'hidden') away()
    else showWhenBack()
  }

  relayBindings()
  const offBindings = onBindingsChange(relayBindings)
  // the shell asked before the page went while the modifier was held, and the page is still here
  const offLeave = listen('bevy-shell:browser-chord', () => {
    waiting = { modifier: lastModifier, leave: true }
    showWhenBack()
  })
  window.addEventListener('keydown', onKey, true)
  window.addEventListener('keyup', onKey, true)
  window.addEventListener('blur', onBlur)
  window.addEventListener('focus', showWhenBack)
  document.addEventListener('visibilitychange', onVisibility)
  return () => {
    offBindings()
    offLeave()
    window.removeEventListener('keydown', onKey, true)
    window.removeEventListener('keyup', onKey, true)
    window.removeEventListener('blur', onBlur)
    window.removeEventListener('focus', showWhenBack)
    document.removeEventListener('visibilitychange', onVisibility)
  }
}
