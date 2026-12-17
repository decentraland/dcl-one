import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import { HudApp } from '../../App'
import { resetPopups } from '../../design'
import type { EngineSession } from '../../features/session/useEngineSession'
import { enterAsGuest, FakeDriver, type Harness } from '../harness'

// the desktop client: the HUD takes the bridge's driver and boots no engine of its own
vi.mock('@hud-host', async (importOriginal) => ({ ...(await importOriginal<object>()), isNativeHud: () => true }))

// the session the real App builds, kept so a test can read it and drive its state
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

/** The whole HUD on a fake driver; `session()` is the one the App built. */
function renderHud(): Harness {
  const driver = new FakeDriver()
  driver.previousLogin = { userId: null }
  render(<HudApp createEngineDriver={() => driver} createBridgeClient={() => driver} ShopPage={() => null} />)
  return { driver, session: () => captured.session!, result: { current: null as never }, unmount: () => undefined }
}

const closeButton = (): HTMLElement | null => screen.queryByRole('button', { name: 'Close notifications' })

afterEach(() => {
  act(() => resetPopups())
  captured.session = null
})

// DOMAIN: the in-world notifications lie beside the rail, so they hide with it.
describe('notifications with the HUD chrome', () => {
  it('hide with the HUD and come back with it, still open', async () => {
    const h = renderHud()
    await enterAsGuest(h)
    act(() => h.session().notifications.toggle())
    expect(await screen.findByRole('button', { name: 'Close notifications' })).toBeInTheDocument()

    h.driver.emit({ kind: 'systemAction', action: 'HideUi', pressed: true })
    await waitFor(() => expect(h.session().hudHidden).toBe(true))
    expect(closeButton()).toBeNull()
    expect(h.session().notifications.open).toBe(true)

    // the key's cycle: the Explorer HUD hidden, then the scene UI too, then everything back
    h.driver.emit({ kind: 'systemAction', action: 'HideUi', pressed: true })
    h.driver.emit({ kind: 'systemAction', action: 'HideUi', pressed: true })
    await waitFor(() => expect(h.session().hudHidden).toBe(false))
    expect(closeButton()).toBeInTheDocument()
  })

  it('close() takes the panel down', async () => {
    const h = renderHud()
    await enterAsGuest(h)
    act(() => h.session().notifications.toggle())
    await waitFor(() => expect(h.session().notifications.open).toBe(true))
    act(() => h.session().notifications.close())
    await waitFor(() => expect(h.session().notifications.open).toBe(false))
    expect(closeButton()).toBeNull()
  })
})
