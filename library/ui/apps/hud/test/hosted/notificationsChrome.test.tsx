import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, screen, waitFor } from '@testing-library/react'
import { resetPopups } from '../../design'
import { enterAsGuest } from '../harness'
import { forgetSession, renderHud } from '../hudApp'

// the desktop client: the HUD takes the bridge's driver and boots no engine of its own
vi.mock('@hud-host', async (importOriginal) => ({ ...(await importOriginal<object>()), isNativeHud: () => true }))

// the session the real App builds, kept so a test can read it and drive its state
vi.mock('../../features/session/useEngineSession', async (importOriginal) =>
  (await import('../capturedSession')).capturingSession(await importOriginal())
)

const closeButton = (): HTMLElement | null => screen.queryByRole('button', { name: 'Close notifications' })

afterEach(() => {
  act(() => resetPopups())
  forgetSession()
})

// DOMAIN: the in-world notifications lie beside the rail, so they are shown only with it.
describe('notifications with the HUD chrome', () => {
  it('close when the HUD hides, so no hidden panel holds the UI focus', async () => {
    const h = renderHud()
    await enterAsGuest(h)
    act(() => h.session().notifications.toggle())
    expect(await screen.findByRole('button', { name: 'Close notifications' })).toBeInTheDocument()

    h.driver.emit({ kind: 'systemAction', action: 'HideUi', pressed: true })
    await waitFor(() => expect(h.session().hudHidden).toBe(true))
    expect(h.session().notifications.open).toBe(false)
    const focus = h.driver.sent.filter((m) => m.kind === 'uiFocus').at(-1)
    expect(focus).toMatchObject({ kind: 'uiFocus', ui: false })
    expect(closeButton()).toBeNull()
  })

  it('opening them brings the hidden HUD back, as a panel shortcut does', async () => {
    const h = renderHud()
    await enterAsGuest(h)
    h.driver.emit({ kind: 'systemAction', action: 'HideUi', pressed: true })
    await waitFor(() => expect(h.session().hudHidden).toBe(true))

    // a toast clicked while the HUD is hidden opens the panel through toggle()
    act(() => h.session().notifications.toggle())
    await waitFor(() => expect(h.session().hudHidden).toBe(false))
    expect(h.session().notifications.open).toBe(true)
    expect(await screen.findByRole('button', { name: 'Close notifications' })).toBeInTheDocument()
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
