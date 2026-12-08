// Live key-binding labels for the HUD's shortcut hints (sidebar/menu "[M]", the world hover
// keycaps, the Key Bindings settings tab).
//
// A module external store (the popups/cursorStore pattern) rather than session prop-drilling:
// the labels are needed by leaf components (MainMenuShell, Pointer) that don't receive the
// session, and by design every consumer should show the same table. useEngineSession is the
// single writer — it mirrors each incoming `bindings` message here.
//
// Engine KeyCodes are PHYSICAL positions (w3c KeyboardEvent.code): on an AZERTY keyboard the
// key labeled Z reports KeyW, so movement "WASD" is already physically ZQSD there and needs no
// remapping — only the DISPLAYED labels differ per layout. navigator.keyboard.getLayoutMap()
// (Chromium — covers web Chrome and native CEF) gives the truthful per-layout character; the
// prettified code name is the fallback elsewhere.

import { useSyncExternalStore } from 'react'
import type { ActionWire, BindingEntry, InputIdentifierWire } from '@explorer-core/engine/protocol'

export interface BindingsSnapshot {
  bindings: BindingEntry[]
  layout: Map<string, string> | null
}

let snapshot: BindingsSnapshot = { bindings: [], layout: null }
const listeners = new Set<() => void>()
const emit = (): void => listeners.forEach((l) => l())

/** Mirror the engine's binding table (called by useEngineSession on every `bindings` message). */
export function setBindingsSnapshot(bindings: BindingEntry[]): void {
  snapshot = { ...snapshot, bindings }
  emit()
}

type KeyboardNavigator = Navigator & {
  keyboard?: { getLayoutMap?: () => Promise<Iterable<[string, string]>> }
}
void (navigator as KeyboardNavigator).keyboard
  ?.getLayoutMap?.()
  .then((m) => {
    snapshot = { ...snapshot, layout: new Map(m) }
    emit()
  })
  .catch(() => {})

const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb)
  return () => listeners.delete(cb)
}
const getSnapshot = (): BindingsSnapshot => snapshot

export function useBindingsSnapshot(): BindingsSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot)
}

const MOUSE_LABELS: Record<string, string> = { Left: 'LMB', Right: 'RMB', Middle: 'MMB' }
const AXIS_LABELS: Record<string, string> = {
  MouseMove: 'Mouse',
  MouseWheel: 'Wheel',
  GamepadLeft: 'L-Stick',
  GamepadRight: 'R-Stick',
  GamepadLeftTrigger: 'LT',
  GamepadRightTrigger: 'RT'
}
const KEY_LABELS: Record<string, string> = {
  Escape: 'Esc',
  ShiftLeft: 'Shift',
  ShiftRight: 'R-Shift',
  ControlLeft: 'Ctrl',
  ControlRight: 'R-Ctrl',
  AltLeft: 'Alt',
  AltRight: 'R-Alt',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→'
}

/** Human label for an InputIdentifier wire string ('KeyZ' | 'Mouse Left' | 'Gamepad South' |
 *  'MouseWheel Down' …), layout-aware for plain keys. */
export function labelForInput(snap: BindingsSnapshot, input: InputIdentifierWire): string {
  const mouse = input.match(/^Mouse (.+)$/)
  if (mouse) return MOUSE_LABELS[mouse[1]] ?? `Mouse ${mouse[1]}`
  const gamepad = input.match(/^Gamepad (.+)$/)
  if (gamepad) return `Pad ${gamepad[1]}`
  const analog = input.match(/^(\w+) (Up|Down|Left|Right)$/)
  if (analog && AXIS_LABELS[analog[1]]) return `${AXIS_LABELS[analog[1]]} ${analog[2]}`
  const fromLayout = snap.layout?.get(input)
  if (fromLayout) return fromLayout.length === 1 ? fromLayout.toUpperCase() : fromLayout
  if (KEY_LABELS[input]) return KEY_LABELS[input]
  const numpad = input.match(/^Numpad(.+)$/)
  if (numpad) return `Num ${numpad[1]}`
  const stripped = input.replace(/^Key(?=[A-Z0-9]$)|^Digit(?=\d$)/, '')
  return stripped.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
}

export function getBindingsSnapshot(): BindingsSnapshot {
  return snapshot
}

export const sameAction = (a: ActionWire, b: ActionWire): boolean =>
  ('System' in a && 'System' in b && a.System === b.System) ||
  ('Scene' in a && 'Scene' in b && a.Scene === b.Scene)

interface BindingsIndex {
  system: Map<string, InputIdentifierWire[]>
  scene: Map<string, InputIdentifierWire[]>
}

const bindingsIndexCache = new WeakMap<BindingEntry[], BindingsIndex>()

function indexBindings(bindings: BindingEntry[]): BindingsIndex {
  let cached = bindingsIndexCache.get(bindings)
  if (!cached) {
    const system = new Map<string, InputIdentifierWire[]>()
    const scene = new Map<string, InputIdentifierWire[]>()
    for (const [action, inputs] of bindings) {
      if ('System' in action) {
        if (!system.has(action.System)) system.set(action.System, inputs)
      } else if ('Scene' in action) {
        if (!scene.has(action.Scene)) scene.set(action.Scene, inputs)
      }
    }
    cached = { system, scene }
    bindingsIndexCache.set(bindings, cached)
  }
  return cached
}

/** All identifiers bound to an action (empty until the table arrives / if unbound). */
export function bindingsForAction(snap: BindingsSnapshot, action: ActionWire): InputIdentifierWire[] {
  const index = indexBindings(snap.bindings)
  if ('System' in action) return index.system.get(action.System) ?? []
  if ('Scene' in action) return index.scene.get(action.Scene) ?? []
  return []
}

/** Is this wire string a plain keyboard KeyCode (vs mouse/gamepad/axis-direction)? */
const isKeyWire = (input: InputIdentifierWire): boolean =>
  !/^(Mouse|Gamepad)\s|\s(Up|Down|Left|Right)$/.test(input)

/** The label of an action's first KEY binding — the sidebar/menu "[M]"-style hint. Undefined
 *  when unbound or bound only to mouse/gamepad (no hint shown, matching the old hardcoded
 *  letters which were keyboard-only). A bare name is a System action; a Scene action (the
 *  `Ia*` inputs scenes see, movement among them) is passed as its wire. */
export function keyHintFor(snap: BindingsSnapshot, action: string | ActionWire): string | undefined {
  const wire: ActionWire = typeof action === 'string' ? { System: action } : action
  const key = bindingsForAction(snap, wire).find(isKeyWire)
  return key != null ? labelForInput(snap, key) : undefined
}

/** The key codes that cancel/close HUD UI — the Cancel action's key bindings. Until the
 *  engine's table arrives there is no truth to follow, so Escape stands in (pre-world popups
 *  stay dismissible); once the table is here it is authoritative — an unbound Cancel means NO
 *  key cancels, matching the engine, which resolves nothing. */
export function cancelKeyCodes(): string[] {
  if (snapshot.bindings.length === 0) return ['Escape']
  return bindingsForAction(snapshot, { System: 'Cancel' }).filter(isKeyWire)
}

const NON_TEXT_INPUTS = new Set(['checkbox', 'radio'])

export const isEditableTarget = (t: EventTarget | null | undefined): boolean =>
  t instanceof HTMLElement &&
  ((t.tagName === 'INPUT' && !NON_TEXT_INPUTS.has((t as HTMLInputElement).type)) || t.tagName === 'TEXTAREA' || t.isContentEditable === true)

export const isSliderTarget = (t: EventTarget | null | undefined): boolean =>
  t instanceof HTMLInputElement && t.type === 'range'

/** Is this keydown part of an IME composition? Shortcuts in a text field skip it. */
export const isComposingKey = (e: Partial<Pick<KeyboardEvent, 'isComposing' | 'keyCode'>>): boolean =>
  e.isComposing === true || e.keyCode === 229

/** Does this keydown mean cancel? Matches the physical `code`; the `key` fallback keeps
 *  synthetic events that only set `key` (tests) working while Escape is the cancel key. */
export function isCancelKey(e: Pick<KeyboardEvent, 'key' | 'code'> & Partial<Pick<KeyboardEvent, 'isComposing' | 'keyCode'>> & { target?: EventTarget | null }): boolean {
  // A key of an IME composition (Chromium reports its last keydown as keyCode 229) belongs to the
  // composition: Escape there cancels the candidate, never the field or a layer.
  if (isComposingKey(e)) return false
  // Inside a text field a printable key is typing, never cancel — only a non-printing
  // cancel key (Escape, an F-key…) may close/blur from within one. A slider types nothing.
  if (e.key.length === 1 && isEditableTarget(e.target) && !isSliderTarget(e.target)) return false
  const codes = cancelKeyCodes()
  return codes.includes(e.code) || (e.key === 'Escape' && codes.includes('Escape'))
}
