import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, screen, waitFor } from '@testing-library/react'
import { resetPopups } from '../../design'
import type { PhotoModeSnapshot } from '@explorer-core/engine/protocol'
import { enterAsGuest, type Harness } from '../harness'
import { forgetSession, renderHud } from '../hudApp'
import { queueNotificationToasts, clearNotificationToasts } from '../../features/notifications/NotificationToast'

// the desktop client: the HUD takes the bridge's driver and boots no engine of its own
vi.mock('@hud-host', async (importOriginal) => ({ ...(await importOriginal<object>()), isNativeHud: () => true }))

// the session the real App builds, kept so a test can read it and drive its state
vi.mock('../../features/session/useEngineSession', async (importOriginal) =>
  (await import('../capturedSession')).capturingSession(await importOriginal())
)

const photoModeOn: PhotoModeSnapshot = {
  active: true,
  hudHidden: false,
  cursorLocked: true,
  phase: 'idle',
  storageCurrent: 1,
  storageMax: 500,
  storageLoaded: true,
  event: 'none',
  eventSeq: 0,
  previewJpegBase64: '',
  message: ''
}

/** The last `ui` focus the HUD declared to the engine. */
const lastUiFocus = (h: Harness): boolean | undefined => {
  const focus = h.driver.sent.filter((m) => m.kind === 'uiFocus').at(-1)
  return focus?.kind === 'uiFocus' ? focus.ui : undefined
}

const closeButton = (): HTMLElement | null => screen.queryByRole('button', { name: 'Close notifications' })

afterEach(() => {
  act(() => {
    resetPopups()
    clearNotificationToasts()
  })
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
    expect(lastUiFocus(h)).toBe(false)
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

  it('do not open in photo mode, which draws no rail', async () => {
    const h = renderHud()
    await enterAsGuest(h)
    h.driver.emit({ kind: 'photoMode', state: photoModeOn })
    await waitFor(() => expect(h.session().photoMode.active).toBe(true))

    // a toast clicked over photo mode opens the panel through toggle()
    act(() => h.session().notifications.toggle())
    expect(h.session().notifications.open).toBe(false)
    expect(closeButton()).toBeNull()
  })

  it('do not open in the scene editor, so the editor keeps its input', async () => {
    const h = renderHud()
    await enterAsGuest(h)
    act(() => h.session().editor.setMode('edit'))
    await waitFor(() => expect(h.session().editor.mode).toBe('edit'))

    act(() => h.session().notifications.toggle())
    expect(h.session().notifications.open).toBe(false)
    expect(closeButton()).toBeNull()
  })

  it("an event's toast travels nowhere over photo mode or the scene editor, and travels once they are left", async () => {
    const h = renderHud()
    await enterAsGuest(h)
    const link = 'https://x.example/jump/events?id=e&position=7%2C8'
    const clickToast = (id: string): void => {
      act(() => queueNotificationToasts([{ id, type: 'events_started', timestamp: new Date().toISOString(), read: false, metadata: { title: `Party ${id}`, link } }]))
      act(() => screen.getByRole('button', { name: new RegExp(`^Party ${id}`) }).click())
    }
    const travels = (): number => h.driver.sent.filter((m) => m.kind === 'teleport' || m.kind === 'changeRealm').length
    const before = travels()

    h.driver.emit({ kind: 'photoMode', state: photoModeOn })
    await waitFor(() => expect(h.session().photoMode.active).toBe(true))
    clickToast('photo')
    expect(travels()).toBe(before)

    h.driver.emit({ kind: 'photoMode', state: { ...photoModeOn, active: false } })
    await waitFor(() => expect(h.session().photoMode.active).toBe(false))
    act(() => h.session().editor.setMode('edit'))
    await waitFor(() => expect(h.session().editor.mode).toBe('edit'))
    clickToast('editor')
    expect(travels()).toBe(before)

    act(() => h.session().editor.setMode('off'))
    await waitFor(() => expect(h.session().editor.mode).toBe('off'))
    clickToast('world')
    expect(travels()).toBe(before + 1)
  })

  it('stay open under the lobby with the HUD hidden, and close when the lobby leaves for the world', async () => {
    const h = renderHud()
    await enterAsGuest(h)
    act(() => h.session().lobbyPage.toggle())
    await waitFor(() => expect(h.session().lobbyPage.open).toBe(true))
    act(() => h.session().notifications.toggle())
    await waitFor(() => expect(h.session().notifications.open).toBe(true))
    h.driver.emit({ kind: 'systemAction', action: 'HideUi', pressed: true })
    await waitFor(() => expect(h.session().hudHidden).toBe(true))
    expect(h.session().notifications.open).toBe(true)

    // a pick in the lobby closes it without closing the panels over it
    act(() => void h.session().lobbyPage.travel({ kind: 'parcel', x: 10, y: 20 }))
    await waitFor(() => expect(h.session().lobbyPage.open).toBe(false))
    await waitFor(() => expect(h.session().notifications.open).toBe(false))
    await waitFor(() => expect(lastUiFocus(h)).toBe(false))
    expect(closeButton()).toBeNull()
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
