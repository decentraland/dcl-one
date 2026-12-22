import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, screen, waitFor } from '@testing-library/react'
import type { PhotoModeSnapshot } from '@explorer-core/engine/protocol'
import type { AutoGraphicsNotice } from '@explorer-core/engine/generated'
import { dismissToast, openPopup, resetPopups } from '../../design'
import { AUTO_GRAPHICS_TOAST_KEY } from '../../features/autoGraphics/autoGraphicsToast'
import { setSettingsTab } from '../../features/settings/settingsTab'
import { enterAsGuest, type Harness } from '../harness'
import { forgetSession, renderHud } from '../hudApp'

// the desktop client: the HUD takes the bridge's driver and boots no engine of its own
vi.mock('@hud-host', async (importOriginal) => ({ ...(await importOriginal<object>()), isNativeHud: () => true }))

// the session the real App builds, kept so a test can read it and drive its state
vi.mock('../../features/session/useEngineSession', async (importOriginal) =>
  (await import('../capturedSession')).capturingSession(await importOriginal())
)

const NOTICE: AutoGraphicsNotice = { lowering: false, shadowsOff: true, renderScalePercent: 70, bloomOff: false }
const toast = (): HTMLElement | null => screen.queryByRole('button', { name: 'Open graphics settings' })

const snapshot = (): PhotoModeSnapshot => ({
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
})

const raise = (h: Harness): void => h.driver.emit({ kind: 'autoGraphics', notice: NOTICE })

afterEach(() => {
  act(() => {
    dismissToast(AUTO_GRAPHICS_TOAST_KEY)
    resetPopups()
    setSettingsTab(null)
  })
  forgetSession()
})

// DOMAIN: Auto Graphics message in the real HUD — App shows it only in the world with the chrome up.
describe('auto graphics toast in the HUD', () => {
  it('shows in the world with the chrome up', async () => {
    const h = renderHud()
    await enterAsGuest(h)
    raise(h)
    expect(await screen.findByRole('button', { name: 'Open graphics settings' })).toBeInTheDocument()
  })

  it('is dropped before the world, and does not appear after entering it', async () => {
    const h = renderHud()
    await waitFor(() => expect(h.session()).not.toBeNull())
    raise(h)
    await waitFor(() => expect(h.session().autoGraphics.notice).toBeNull())
    expect(toast()).toBeNull()
    await enterAsGuest(h)
    expect(toast()).toBeNull()
  })

  it('is dropped with photo mode open', async () => {
    const h = renderHud()
    await enterAsGuest(h)
    h.driver.emit({ kind: 'photoMode', state: snapshot() })
    await waitFor(() => expect(h.session().photoMode.active).toBe(true))
    raise(h)
    await waitFor(() => expect(h.session().autoGraphics.notice).toBeNull())
    expect(toast()).toBeNull()
  })

  it('is dropped with the HUD hidden', async () => {
    const h = renderHud()
    await enterAsGuest(h)
    h.driver.emit({ kind: 'systemAction', action: 'HideUi', pressed: true })
    await waitFor(() => expect(h.session().hudHidden).toBe(true))
    raise(h)
    await waitFor(() => expect(h.session().autoGraphics.notice).toBeNull())
    expect(toast()).toBeNull()
  })

  it('is dropped with a menu page open', async () => {
    const h = renderHud()
    await enterAsGuest(h)
    act(() => h.session().settings.openOn('Audio'))
    await waitFor(() => expect(h.session().settings.open).toBe(true))
    raise(h)
    await waitFor(() => expect(h.session().autoGraphics.notice).toBeNull())
    expect(toast()).toBeNull()
  })

  it('is dropped with a popup over the HUD', async () => {
    const h = renderHud()
    await enterAsGuest(h)
    act(() => {
      openPopup(() => <div>popup</div>)
    })
    raise(h)
    await waitFor(() => expect(h.session().autoGraphics.notice).toBeNull())
    expect(toast()).toBeNull()
  })

  it('goes when a popup opens over it, and does not return when the popup closes', async () => {
    const h = renderHud()
    await enterAsGuest(h)
    raise(h)
    expect(await screen.findByRole('button', { name: 'Open graphics settings' })).toBeInTheDocument()
    act(() => {
      openPopup(() => <div>popup</div>)
    })
    await waitFor(() => expect(toast()).toBeNull())
    act(() => resetPopups())
    expect(toast()).toBeNull()
  })
})
