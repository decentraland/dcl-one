// The shell's side of the chords the browser keeps (shell/keyGuard.ts): the question armed while the app says a
// bound modifier is held and the word to the app when the player stays, the bound keys and Escape locked in
// fullscreen and unlocked after, and the engine's way out of fullscreen. The document's fullscreen and
// navigator.keyboard are faked: jsdom has neither.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createShellKeyGuard, type KeyboardLock } from '../shell/keyGuard'

class FakeDocument extends EventTarget {
  fullscreenElement: Element | null = null
  exitFullscreen = vi.fn(async () => {
    this.enter(false)
  })
  /** The page goes fullscreen (the app's F11) or leaves it. */
  enter(on: boolean): void {
    this.fullscreenElement = on ? document.createElement('iframe') : null
    this.dispatchEvent(new Event('fullscreenchange'))
  }
}

function rig(lockResult: Promise<void> = Promise.resolve()) {
  const doc = new FakeDocument()
  const keyboard = { lock: vi.fn((_codes?: string[]) => lockResult), unlock: vi.fn() } satisfies KeyboardLock
  const post = vi.fn()
  const guard = createShellKeyGuard({ post, doc: doc as unknown as Document, keyboard })
  return { doc, keyboard, post, guard }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('the question before the page goes', () => {
  it('is armed while the app says a bound modifier is held, and not after', () => {
    const { guard } = rig()
    expect(guard.armed()).toBe(false)
    guard.modifier(true)
    expect(guard.armed()).toBe(true)
    guard.modifier(false)
    expect(guard.armed()).toBe(false)
  })

  it('takes nothing but true as held', () => {
    const { guard } = rig()
    guard.modifier('yes')
    expect(guard.armed()).toBe(false)
  })

  it('tells the app when the page is still here a moment after it asked: the player stayed', () => {
    vi.useFakeTimers()
    const { guard, post } = rig()
    guard.asked()
    vi.advanceTimersByTime(999)
    expect(post).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(post).toHaveBeenCalledWith({ type: 'bevy-shell:browser-chord' })
  })

  it('tells the app once for questions in a row', () => {
    vi.useFakeTimers()
    const { guard, post } = rig()
    guard.asked()
    vi.advanceTimersByTime(500)
    guard.asked()
    vi.advanceTimersByTime(5000)
    expect(post).toHaveBeenCalledTimes(1)
  })
})

describe('the keyboard lock in fullscreen', () => {
  it('locks the bound keys when the page goes fullscreen and unlocks after', () => {
    const { doc, keyboard, guard } = rig()
    guard.bindings(['ControlLeft', 'Escape', 'KeyW'])
    doc.enter(true)
    expect(keyboard.lock).toHaveBeenCalledWith(['ControlLeft', 'Escape', 'KeyW'])
    doc.enter(false)
    expect(keyboard.unlock).toHaveBeenCalled()
  })

  it('locks Escape whatever Cancel is bound to: a single Escape no longer leaves fullscreen, the engine decides', () => {
    const { doc, keyboard, guard } = rig()
    guard.bindings(['ControlLeft', 'KeyQ', 'KeyW'])
    doc.enter(true)
    expect(keyboard.lock).toHaveBeenCalledWith(['ControlLeft', 'KeyQ', 'KeyW', 'Escape'])
  })

  it('locks again when the bindings change in fullscreen', () => {
    const { doc, keyboard, guard } = rig()
    guard.bindings(['KeyW'])
    doc.enter(true)
    guard.bindings(['KeyW', 'KeyQ'])
    expect(keyboard.lock).toHaveBeenLastCalledWith(['KeyW', 'KeyQ', 'Escape'])
  })

  it('does not lock before the bound keys arrive: no list would lock every key', () => {
    const { doc, keyboard } = rig()
    doc.enter(true)
    expect(keyboard.lock).not.toHaveBeenCalled()
  })

  it('does not lock outside fullscreen', () => {
    const { keyboard, guard } = rig()
    guard.bindings(['KeyW'])
    expect(keyboard.lock).not.toHaveBeenCalled()
  })

  it('takes only key codes from the app', () => {
    const { doc, keyboard, guard } = rig()
    guard.bindings(['KeyW', 42, 'Key W', '<script>', 'Escape'])
    doc.enter(true)
    expect(keyboard.lock).toHaveBeenCalledWith(['KeyW', 'Escape'])
  })

  it('warns when the browser refuses the lock', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { doc, guard } = rig(Promise.reject(new Error('not top-level')))
    guard.bindings(['KeyW'])
    doc.enter(true)
    await vi.waitFor(() => expect(console.warn).toHaveBeenCalled())
  })
})

describe('the engine’s way out of fullscreen', () => {
  it('leaves fullscreen when the page is fullscreen', () => {
    const { doc, guard } = rig()
    doc.enter(true)
    guard.exitFullscreen()
    expect(doc.exitFullscreen).toHaveBeenCalledTimes(1)
  })

  it('does nothing outside fullscreen', () => {
    const { doc, guard } = rig()
    guard.exitFullscreen()
    expect(doc.exitFullscreen).not.toHaveBeenCalled()
  })
})
