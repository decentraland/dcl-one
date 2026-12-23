// DOMAIN: the engine's boot module, as the HUD injects it (features/engine/EngineHost). When the module
// or one it imports cannot be downloaded, or it downloads and does not run, nothing of the engine's
// is left to say so: the host records the failure itself (window.__bevyBootFailure), which the
// session's start-up watch turns into the crash screen. Before, the loading bar stayed up for ever.

import { beforeAll, describe, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import { EngineRpc } from '@explorer-core/engine/engineRpc'

vi.mock('@hud-host', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  engineLaunch: () => ({ options: {}, engineDir: 'https://cdn.example/v1/engine' })
}))

const { EngineHost } = await import('../features/engine/EngineHost')

type BootWindow = Window & { __bevyBootFailure?: { message: string }; __bevyLoadProgress?: number; __bevyBootRan?: boolean }
const page = window as BootWindow

function bootScript(): HTMLScriptElement {
  const script = [...document.head.querySelectorAll('script')].find((s) => s.src.endsWith('engine/boot.js'))
  if (script == null) throw new Error('no boot module injected')
  return script
}

describe('the engine boot module', () => {
  // The host injects the boot module once per page.
  beforeAll(() => {
    render(<EngineHost rpc={new EngineRpc()} />)
  })

  it('is a start-up failure when it, or a module it imports, cannot be downloaded', () => {
    const rpc = new EngineRpc()
    rpc.setWindow(window)
    delete page.__bevyBootFailure

    bootScript().dispatchEvent(new Event('error'))

    expect(rpc.bootFailure()).toMatch(/could not be downloaded/)
  })

  it('is a start-up failure when it downloads and does not run', () => {
    const rpc = new EngineRpc()
    rpc.setWindow(window)
    delete page.__bevyBootFailure
    delete page.__bevyLoadProgress
    bootScript().dispatchEvent(new Event('load'))
    expect(rpc.bootFailure()).toMatch(/did not run/)
  })

  it('is a start-up failure when it throws after it published its progress', () => {
    const rpc = new EngineRpc()
    rpc.setWindow(window)
    delete page.__bevyBootFailure
    page.__bevyLoadProgress = 0
    page.__bevyBootRan = false
    bootScript().dispatchEvent(new Event('load'))
    expect(rpc.bootFailure()).toMatch(/did not run/)
  })

  it.each([
    ['it ran', true],
    ['it is an older copy, which does not say that it ran', undefined]
  ])('is no failure when %s', (_, ran) => {
    const rpc = new EngineRpc()
    rpc.setWindow(window)
    delete page.__bevyBootFailure
    // what boot.js publishes as it is evaluated
    page.__bevyLoadProgress = 0
    page.__bevyBootRan = ran
    bootScript().dispatchEvent(new Event('load'))
    expect(rpc.bootFailure()).toBeNull()
  })
})
