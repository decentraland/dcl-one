import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { HudApp } from '../../App'
import type { EngineSession } from '../../features/session/useEngineSession'
import { enterAsGuest, FakeDriver } from '../harness'
import { showHideUiToast } from '../../features/hideUi/hideUiToast'

// the desktop client: the HUD takes the bridge's driver and boots no engine of its own
vi.mock('@hud-host', async (importOriginal) => ({ ...(await importOriginal<object>()), isNativeHud: () => true }))

// the session the real App builds, kept so a test can read it
const captured: { session: EngineSession | null } = { session: null }
vi.mock('../../features/session/useEngineSession', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../features/session/useEngineSession')>()
  return {
    ...original,
    useEngineSession: (...args: Parameters<typeof original.useEngineSession>) => {
      const session = original.useEngineSession(...args)
      captured.session = session
      return session
    }
  }
})

afterEach(() => {
  captured.session = null
  showHideUiToast('none', '') // module store: a test that fails mid-cycle leaves it up
})

// DOMAIN: the HideUi key in the real HUD — which of the pointer's parts App keeps at each press.
describe('HideUi in the HUD', () => {
  it('hides the reticle on the first press and the prompts on the second', async () => {
    const driver = new FakeDriver()
    driver.previousLogin = { userId: null }
    render(<HudApp createEngineDriver={() => driver} createBridgeClient={() => driver} ShopPage={() => null} />)
    const h = { driver, session: () => captured.session! }
    await enterAsGuest(h)
    const pressHideUi = (): void => driver.emit({ kind: 'systemAction', action: 'HideUi', pressed: true })
    const shown = (): Record<string, boolean> => ({
      reticle: screen.queryByTestId('reticle') != null,
      hover: screen.queryByText('Open the chest') != null,
      proximity: screen.queryByText('Sit on the bench') != null
    })

    driver.emit({ kind: 'cursorLock', locked: true })
    driver.emit({ kind: 'hover', actions: [{ button: 1, text: 'Open the chest', enabled: true }] })
    driver.emit({ kind: 'proximity', tips: [{ id: 3, x: 120, y: 240, actions: [{ button: 0, text: 'Sit on the bench', enabled: true }] }] })
    expect(shown()).toEqual({ reticle: true, hover: true, proximity: true })
    pressHideUi()
    expect(shown()).toEqual({ reticle: false, hover: true, proximity: true })
    pressHideUi()
    expect(shown()).toEqual({ reticle: false, hover: false, proximity: false })
    pressHideUi()
    expect(shown()).toEqual({ reticle: true, hover: true, proximity: true })
  })
})
