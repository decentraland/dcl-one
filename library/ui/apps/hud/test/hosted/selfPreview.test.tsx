import { expectConsoleOutput } from '@explorer-core/test/console'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import { BackpackPage } from '../../features/backpack/BackpackPage'
import { SELF_PREVIEW_NOTICE, SELF_PREVIEW_TOAST } from '../../features/backpack/selfPreview'
import { OUTFIT_FAILED_MESSAGE } from '../../features/session/useEngineSession'
import { ToastHost, dismissToast } from '../../design'
import { enterAsGuest, fakeProfileState, fakeSession, renderSession, type Harness } from '../harness'

function previewing(h: Harness, active: boolean): void {
  act(() => h.driver.emit({ kind: 'selfPreview', active }))
}
function loading(h: Harness, visible: boolean): void {
  act(() => h.driver.emit({ kind: 'sceneLoading', state: { visible, realmConnected: true, title: '', pendingAssets: null } }))
}

afterEach(() => {
  act(() => dismissToast(SELF_PREVIEW_TOAST))
})

// DOMAIN: the self-preview session. A session launched to preview items saves nothing; the
// player is told so once in the world, and the Backpack keeps saying it.
describe('self preview domain', () => {
  it('says once in the world that nothing is saved, not while loading', async () => {
    const h = renderSession()
    render(<ToastHost />)
    previewing(h, true)
    expect(screen.queryByText(SELF_PREVIEW_NOTICE)).toBeNull()
    await enterAsGuest(h)
    expect(screen.getByText(SELF_PREVIEW_NOTICE)).toBeInTheDocument()
    act(() => dismissToast(SELF_PREVIEW_TOAST))
    loading(h, true)
    loading(h, false)
    previewing(h, true)
    expect(screen.queryByText(SELF_PREVIEW_NOTICE)).toBeNull()
  })

  it('takes the notice down when a sign-out leaves the world', async () => {
    const h = renderSession()
    render(<ToastHost />)
    previewing(h, true)
    await enterAsGuest(h)
    expect(screen.getByText(SELF_PREVIEW_NOTICE)).toBeInTheDocument()
    await act(async () => h.session().logout())
    expect(screen.queryByText(SELF_PREVIEW_NOTICE)).toBeNull()
  })

  it('says nothing outside a self-preview session', async () => {
    const h = renderSession()
    render(<ToastHost />)
    previewing(h, false)
    await enterAsGuest(h)
    expect(screen.queryByText(SELF_PREVIEW_NOTICE)).toBeNull()
    expect(h.session().backpack.selfPreview.active).toBe(false)
  })

  it('a passport save says again that nothing was published', async () => {
    const h = renderSession()
    render(<ToastHost />)
    await enterAsGuest(h)
    const profile = { address: '0xme', name: 'Tester', hasClaimedName: true, isGuest: false, description: 'hi' }
    act(() => h.driver.emit({ kind: 'profile', profile }))
    previewing(h, true)
    act(() => dismissToast(SELF_PREVIEW_TOAST))
    act(() => h.session().profile.save({ description: 'gm' }))
    act(() => h.driver.emit({ kind: 'profileSaved', ok: true, profile: { ...profile, description: 'gm' } }))
    expect(screen.getByText(SELF_PREVIEW_NOTICE)).toBeInTheDocument()
  })

  it('asks again for the session after a failed read, on the grid Retry and the next Backpack open', async () => {
    expectConsoleOutput('error', [
      ['[bridge] getSelfPreview failed:', 'engine busy'],
      ['[bridge] getSelfPreview failed:', 'engine busy']
    ])
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().backpack.toggle())
    expect(h.driver.sentOf('getSelfPreview')).toHaveLength(1)
    act(() => h.driver.emit({ kind: 'requestFailed', request: 'getSelfPreview', error: 'engine busy' }))
    act(() => h.session().backpack.query({ page: 0, pageSize: 20 }))
    act(() => h.session().backpack.retry())
    expect(h.driver.sentOf('getSelfPreview')).toHaveLength(2)
    act(() => h.driver.emit({ kind: 'requestFailed', request: 'getSelfPreview', error: 'engine busy' }))
    act(() => h.session().backpack.toggle())
    act(() => h.session().backpack.toggle())
    expect(h.driver.sentOf('getSelfPreview')).toHaveLength(3)
    previewing(h, true)
    expect(h.session().backpack.selfPreview.active).toBe(true)
  })

  it("an outfit save refused in a self-preview session shows the engine's reason", async () => {
    expectConsoleOutput('error', [
      ['[outfits] save of slot 1 failed:', 'Error: Not saved.'],
      ['[outfits] save of slot 1 failed:', 'Error: HTTP 503: unavailable']
    ])
    const h = renderSession()
    await enterAsGuest(h)
    // the page's own session read has not answered: the bridge's refusal still stands
    act(() => h.driver.emit({ kind: 'outfitSaveFailed', slot: 1, action: 'save', message: 'Error: Not saved.', refusal: 'Not saved.' }))
    expect(h.session().backpack.outfitError).toBe('Not saved.')
    previewing(h, true)
    act(() => h.driver.emit({ kind: 'outfitSaveFailed', slot: 1, action: 'save', message: 'Error: HTTP 503: unavailable' }))
    expect(h.session().backpack.outfitError).toBe(OUTFIT_FAILED_MESSAGE.save)
  })
})

describe('the Backpack in a self-preview session', () => {
  function renderBackpack(active: boolean): void {
    const s = fakeSession()
    const backpack = { ...s.backpack, open: true, selfPreview: { active } }
    render(<BackpackPage backpack={backpack} emotes={s.emotes} profile={fakeProfileState()} onNavigate={vi.fn()} setEngineViewport={vi.fn()} />)
  }

  it('keeps a status notice that nothing is saved', () => {
    renderBackpack(true)
    expect(screen.getByRole('status', { name: 'Preview session' })).toHaveTextContent(SELF_PREVIEW_NOTICE)
  })

  it('has no notice outside one', () => {
    renderBackpack(false)
    expect(screen.queryByRole('status', { name: 'Preview session' })).toBeNull()
  })
})
