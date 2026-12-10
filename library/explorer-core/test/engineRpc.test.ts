import { afterEach, describe, expect, it, vi } from 'vitest'
import { EngineRpc } from '../engine/engineRpc'

afterEach(() => {
  vi.useRealTimers()
  const w = window as Window & {
    engine_console_command?: (line: string) => Promise<string>
    __bevyReadyToLaunch?: boolean
    __bevyReadyPromise?: Promise<void>
    __bevyConsoleReadyPromise?: Promise<void>
    __bevyLoadProgress?: number
    __bevyLoadStep?: string | null
  }
  delete w.engine_console_command
  delete w.__bevyReadyToLaunch
  delete w.__bevyReadyPromise
  delete w.__bevyConsoleReadyPromise
  delete w.__bevyLoadProgress
  delete w.__bevyLoadStep
})

describe('EngineRpc event-driven readiness', () => {
  it('resolves waitReady immediately on bevy:console-ready without waiting for the fallback timer', async () => {
    vi.useFakeTimers()
    const rpc = new EngineRpc()
    rpc.setWindow(window)

    let resolved = false
    const pending = rpc.waitReady(5000).then(() => {
      resolved = true
    })

    await Promise.resolve()
    expect(resolved).toBe(false)

    ;(window as Window & { engine_console_command?: () => Promise<string> }).engine_console_command = async () => 'ok'
    window.dispatchEvent(new CustomEvent('bevy:console-ready'))

    await pending
    expect(resolved).toBe(true)
  })

  it('falls back cleanly when a legacy/mock host sets engine_console_command without an event', async () => {
    vi.useFakeTimers()
    const rpc = new EngineRpc()
    rpc.setWindow(window)

    const pending = rpc.waitReady(5000)
    ;(window as Window & { engine_console_command?: () => Promise<string> }).engine_console_command = async () => 'ok'

    await vi.advanceTimersByTimeAsync(150)
    await expect(pending).resolves.toBeUndefined()
  })

  it('notifies onBootUpdate immediately on bevy:load-progress and bevy:ready-to-launch without polling', () => {
    vi.useFakeTimers()
    const rpc = new EngineRpc()
    rpc.setWindow(window)
    const updates: Array<{ ready: boolean; progress: number; step: string | null }> = []

    const unsub = rpc.onBootUpdate((u) => updates.push(u))

    window.dispatchEvent(new CustomEvent('bevy:load-progress', { detail: { progress: 40, step: 'download' } }))
    expect(updates).toEqual([{ ready: false, progress: 40, step: 'download' }])

    // Once an event has arrived, advancing time must not produce polling updates.
    vi.advanceTimersByTime(1000)
    expect(updates).toHaveLength(1)

    ;(window as Window & { __bevyReadyToLaunch?: boolean }).__bevyReadyToLaunch = true
    window.dispatchEvent(new CustomEvent('bevy:ready-to-launch'))
    expect(updates).toEqual([
      { ready: false, progress: 40, step: 'download' },
      { ready: true, progress: 100, step: null }
    ])

    unsub()
  })
})
