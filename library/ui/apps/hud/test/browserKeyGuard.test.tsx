import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import { dismissToast, ToastHost } from '../design'
import { setBindingsSnapshot } from '../lib/bindingLabels'
import type { BindingEntry } from '@explorer-core/engine/protocol'
import {
  boundKeyCodes,
  keptChord,
  showBrowserChordToast,
  startBrowserKeyGuard,
  type BrowserChord
} from '../features/browserKeys/browserKeyGuard'

// The app page's side of the chords the browser keeps (features/browserKeys/browserKeyGuard.tsx): what it tells the
// shell (the bound keys, a bound Ctrl or Cmd held) and the notice after a kept chord, once the player is back.

const WALK_ON_CTRL: BindingEntry[] = [
  [{ Scene: 'IaForward' }, ['KeyW', 'GamepadLeft Up']],
  [{ Scene: 'IaWalk' }, ['ControlLeft']],
  [{ Scene: 'IaJump' }, ['Space', 'Gamepad North']],
  [{ System: 'Cancel' }, ['Escape']],
  [{ System: 'ToggleNametags' }, ['SuperLeft']]
]
const WALK_ON_C: BindingEntry[] = WALK_ON_CTRL.map(([action, inputs]) =>
  'Scene' in action && action.Scene === 'IaWalk' ? [action, ['KeyC']] : [action, inputs]
)

const key = (type: 'keydown' | 'keyup', code: string, init: KeyboardEventInit = {}): void => {
  window.dispatchEvent(new KeyboardEvent(type, { code, ...init }))
}

interface Rig {
  posted: { type: string; [key: string]: unknown }[]
  toasts: BrowserChord[]
  shell: (message: Record<string, unknown>) => void
  stop: () => void
}

function start(): Rig {
  const rig: Rig = { posted: [], toasts: [], shell: () => {}, stop: () => {} }
  rig.stop = startBrowserKeyGuard({
    post: (m) => rig.posted.push(m),
    listen: (_type, handler) => {
      rig.shell = handler
      return () => {}
    },
    toast: (chord) => rig.toasts.push(chord)
  })
  return rig
}

const modifierPosts = (rig: Rig): unknown[] => rig.posted.filter((m) => m.type === 'bevy-shell:modifier').map((m) => m.held)

let rig: Rig
beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(document, 'hasFocus').mockReturnValue(true)
  setBindingsSnapshot(WALK_ON_CTRL)
  rig = start()
})

afterEach(() => {
  rig.stop()
  window.dispatchEvent(new Event('blur'))
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('what the shell hears', () => {
  it('the bound keys as KeyboardEvent codes, Super as Meta, and again only when they change', () => {
    expect(rig.posted).toEqual([{ type: 'bevy-shell:bindings', codes: ['ControlLeft', 'Escape', 'KeyW', 'MetaLeft', 'Space'] }])
    setBindingsSnapshot([...WALK_ON_CTRL])
    expect(rig.posted).toHaveLength(1)
    setBindingsSnapshot(WALK_ON_C)
    expect(rig.posted[1]).toEqual({ type: 'bevy-shell:bindings', codes: ['Escape', 'KeyC', 'KeyW', 'MetaLeft', 'Space'] })
  })

  it('a bound Ctrl held and let go', () => {
    key('keydown', 'ControlLeft', { ctrlKey: true })
    key('keydown', 'ControlLeft', { ctrlKey: true, repeat: true })
    key('keyup', 'ControlLeft')
    expect(modifierPosts(rig)).toEqual([true, false])
  })

  it('nothing for a Ctrl no action is bound to: Ctrl+W closes the tab as usual', () => {
    setBindingsSnapshot(WALK_ON_C)
    key('keydown', 'ControlLeft', { ctrlKey: true })
    expect(modifierPosts(rig)).toEqual([])
  })

  it('the hold over when the page loses the focus, which the keyup may never reach', () => {
    key('keydown', 'MetaLeft', { metaKey: true })
    window.dispatchEvent(new Event('blur'))
    expect(modifierPosts(rig)).toEqual([true, false])
  })
})

describe('the notice after a kept chord', () => {
  it('comes once the page is still here a moment after Ctrl+W: the player cancelled the leave', () => {
    key('keydown', 'ControlLeft', { ctrlKey: true })
    key('keydown', 'KeyW', { ctrlKey: true })
    key('keydown', 'KeyW', { ctrlKey: true, repeat: true })
    expect(rig.toasts).toEqual([])
    vi.advanceTimersByTime(1000)
    expect(rig.toasts).toEqual([{ modifier: 'ControlLeft', key: 'KeyW' }])
  })

  it('waits for the player to come back to the tab after Ctrl+T', () => {
    setBindingsSnapshot([...WALK_ON_CTRL, [{ Scene: 'IaAction3' }, ['KeyT']]])
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    key('keydown', 'ControlLeft', { ctrlKey: true })
    key('keydown', 'KeyT', { ctrlKey: true })
    vi.advanceTimersByTime(5000)
    expect(rig.toasts).toEqual([])
    hidden.mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(rig.toasts).toEqual([{ modifier: 'ControlLeft', key: 'KeyT' }])
  })

  it('does not come for a chord whose key is not bound', () => {
    key('keydown', 'ControlLeft', { ctrlKey: true })
    key('keydown', 'KeyT', { ctrlKey: true })
    vi.advanceTimersByTime(1000)
    expect(rig.toasts).toEqual([])
  })

  it('does not come while the shell has the keys locked: the chord reached the engine', () => {
    rig.shell({ type: 'bevy-shell:keyboard-lock', locked: true })
    key('keydown', 'ControlLeft', { ctrlKey: true })
    key('keydown', 'KeyW', { ctrlKey: true })
    vi.advanceTimersByTime(1000)
    expect(rig.toasts).toEqual([])
  })
})

describe('the chords the browser keeps', () => {
  const bound = new Set(['ControlLeft', 'MetaLeft', 'KeyW', 'Tab', 'Digit1', 'F4'])
  it.each([
    ['KeyW', 'ControlLeft', false, true],
    ['Tab', 'ControlLeft', false, true],
    ['F4', 'ControlLeft', false, true],
    ['Digit1', 'ControlLeft', false, false],
    ['KeyW', 'MetaLeft', false, false],
    ['KeyW', 'MetaLeft', true, true],
    ['KeyW', 'ControlLeft', true, false],
    ['Tab', 'ControlLeft', true, true],
    ['F4', 'ControlLeft', true, false]
  ])('%s with %s held (Mac: %s) is kept: %s', (code, modifier, mac, kept) => {
    expect(keptChord(code, new Set([modifier]), bound, mac) != null).toBe(kept)
  })

  it('bound keys only: a pad or a stick binding has no code', () => {
    expect(boundKeyCodes({ bindings: [[{ Scene: 'IaJump' }, ['Gamepad North', 'MouseWheel Up', 'Mouse Left']]], layout: null })).toEqual([])
  })
})

describe('the notice’s words', () => {
  afterEach(() => {
    act(() => dismissToast('browser-chord'))
  })

  it('tells how to walk without the chord when the modifier is the walk key', () => {
    render(<ToastHost />)
    act(() => showBrowserChordToast({ modifier: 'ControlLeft', key: 'KeyW' }))
    expect(screen.getByRole('status').textContent).toBe(
      'The browser catches Ctrl+W. Tap Ctrl to toggle walk, or press F11 for fullscreen to hold it.'
    )
  })

  it('points to fullscreen alone for another modifier', () => {
    render(<ToastHost />)
    act(() => showBrowserChordToast({ modifier: 'MetaLeft', key: 'KeyW' }))
    expect(screen.getByRole('status').textContent).toBe('The browser catches Cmd+W. Press F11 for fullscreen to use it.')
  })
})
