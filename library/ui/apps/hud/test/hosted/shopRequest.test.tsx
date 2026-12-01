// A scene's request to open the Shop on a section (openExplorerUi with EU_SHOP or EU_SHOP_NAMES):
// the session opens the Shop and reports it as the open menu page, which is the engine's answer to
// the scene, or refuses.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import { renderSession, enterAsGuest, type FakeDriver, type Harness } from '../harness'
import { openPopup, resetPopups, PopupHost } from '../../design'
import type { ShopRequestMessage } from '@explorer-core/engine/protocol'

const host = vi.hoisted(() => ({ inWorldShop: true }))
vi.mock('@hud-host', async (original) => ({
  ...(await original<object>()),
  get IN_WORLD_SHOP() {
    return host.inWorldShop
  }
}))

const NAMES: ShopRequestMessage = { kind: 'shopRequest', id: 4, section: 'names' }

const refusals = (driver: FakeDriver): unknown[] => driver.sent.filter((m) => m.kind === 'shopRequestRefused')

async function world(): Promise<Harness> {
  const h = renderSession({ userId: null })
  await enterAsGuest(h)
  return h
}

afterEach(() => {
  host.inWorldShop = true
  resetPopups()
  document.body.innerHTML = ''
})

describe('shop request domain', () => {
  it('opens the Shop on the section asked for and reports it as the open menu page', async () => {
    const h = await world()
    h.driver.clearSent()
    h.driver.emit(NAMES)
    await waitFor(() => expect(h.driver.last('uiFocus')).toMatchObject({ kind: 'uiFocus', covered: true, menu: 'Shop' }))
    expect(h.session().shop).toMatchObject({ open: true, request: NAMES })
    expect(refusals(h.driver)).toEqual([])
  })

  it('forgets the section once the Shop closes, and reports no menu page', async () => {
    const h = await world()
    h.driver.emit(NAMES)
    await waitFor(() => expect(h.session().shop.open).toBe(true))
    act(() => h.session().shop.toggle())
    await waitFor(() => expect(h.session().shop.request).toBeNull())
    expect(h.driver.last('uiFocus')).toMatchObject({ kind: 'uiFocus', covered: false, menu: null })
  })

  it('reports the Shop a player opened by hand as the open menu page too', async () => {
    const h = await world()
    act(() => h.session().shop.toggle())
    await waitFor(() => expect(h.driver.last('uiFocus')).toMatchObject({ kind: 'uiFocus', menu: 'Shop' }))
    expect(h.session().shop.request).toBeNull()
  })

  it('refuses as unavailable where the host has no in-world Shop', async () => {
    host.inWorldShop = false
    const h = await world()
    h.driver.emit(NAMES)
    expect(refusals(h.driver)).toEqual([{ kind: 'shopRequestRefused', id: 4, reason: 'unavailable' }])
    expect(h.session().shop.open).toBe(false)
  })

  it('refuses as busy while a popup is open', async () => {
    const h = await world()
    render(<PopupHost />)
    act(() => {
      openPopup(() => <div>a popup</div>)
    })
    expect(screen.getByText('a popup')).toBeTruthy()
    h.driver.emit(NAMES)
    expect(refusals(h.driver)).toEqual([{ kind: 'shopRequestRefused', id: 4, reason: 'busy' }])
    expect(h.session().shop.open).toBe(false)
  })

  it('refuses as busy while another panel is open, and leaves that panel open', async () => {
    const h = await world()
    h.driver.emit({ kind: 'systemAction', action: 'Places', pressed: true })
    expect(h.session().places.open).toBe(true)
    h.driver.emit(NAMES)
    expect(refusals(h.driver)).toEqual([{ kind: 'shopRequestRefused', id: 4, reason: 'busy' }])
    expect(h.session().places.open).toBe(true)
    expect(h.session().shop.open).toBe(false)
  })

  it('refuses as busy before the world', async () => {
    const h = renderSession({ userId: null })
    await waitFor(() => expect(h.session().login.status).toBe('sign-in-or-guest'))
    h.driver.emit(NAMES)
    expect(refusals(h.driver)).toEqual([{ kind: 'shopRequestRefused', id: 4, reason: 'busy' }])
  })

  it('acts once on a request relayed again', async () => {
    const h = await world()
    h.driver.emit(NAMES)
    await waitFor(() => expect(h.session().shop.open).toBe(true))
    h.driver.emit(NAMES)
    expect(h.session().shop.open).toBe(true)
    expect(refusals(h.driver)).toEqual([])
  })
})
