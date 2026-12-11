// The purchase dialog's avatar window (shell/shop/purchaseAvatar) as the shop overlay draws it: what it asks the app
// for, when it opens the dialog over the engine's picture, and STOP / PLAY for an emote.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import { holeClip } from '@explorer-core/lib/holeClip'
import type { ShopPreviewEvent, ShopPreviewState } from '@dcl/one-ui/apps/shop/purchasePreview'
import { createShopOverlay } from '../shell/shop/overlay'
import { windowCut, type ShopPreviewLink } from '../shell/shop/purchaseAvatar'

const URN = 'urn:decentraland:matic:collections-v2:0xabc:1'
const hat = { name: "Santa's Hat", creator: 'Aurora', rarity: 'mythic', credits: 13, urn: URN, category: 'hat' }
const emote = { ...hat, name: 'Backflip', category: 'emote' }
const WINDOW = { x: 100, y: 200, width: 283, height: 456 }

function link(): ShopPreviewLink & { posted: ShopPreviewEvent[]; answer: (state: ShopPreviewState) => void } {
  const listeners = new Set<(state: ShopPreviewState) => void>()
  const posted: ShopPreviewEvent[] = []
  return {
    posted,
    post: (event) => void posted.push(event),
    listen: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    answer: (state) => act(() => listeners.forEach((listener) => listener(state)))
  }
}
const opened = (l: ReturnType<typeof link>) => l.posted.at(-1)?.open
const dialogRoot = () => document.querySelector<HTMLElement>('[data-shell-dialog-layers]')!

describe('the purchase dialog’s avatar window', () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ ...WINDOW, left: WINDOW.x, top: WINDOW.y, right: WINDOW.x + WINDOW.width, bottom: WINDOW.y + WINDOW.height, toJSON: () => null } as DOMRect)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  it('asks the app for the buyer wearing the one wearable, where the window is, and waits for it with a spinner', async () => {
    const l = link()
    const ui = createShopOverlay(vi.fn(), l)
    await act(async () => ui.show({ step: 'confirm', items: [hat], balance: 700 }, { onClose: vi.fn(), onConfirm: vi.fn() }))
    expect(opened(l)).toMatchObject({ urn: URN, emote: false, category: 'hat', rect: WINDOW, radius: 12, playing: true })
    expect(screen.getByRole('status', { name: 'Loading your avatar' })).toBeInTheDocument()
    // Not open before the avatar is drawn: the app's page, not the avatar, would show through.
    expect(dialogRoot().style.clipPath).toBe('')
  })

  it('opens the dialog over the window once the app says the avatar is drawn, and closes it with the dialog', async () => {
    const l = link()
    const ui = createShopOverlay(vi.fn(), l)
    await act(async () => ui.show({ step: 'confirm', items: [hat], balance: 700 }, { onClose: vi.fn(), onConfirm: vi.fn() }))
    const id = opened(l)!.id
    const root = dialogRoot()
    l.answer({ type: 'bevy-app:shop-preview', v: 1, id: id + 1, state: 'ready' })
    expect(root.style.clipPath).toBe('')
    l.answer({ type: 'bevy-app:shop-preview', v: 1, id, state: 'ready' })
    expect(root.style.clipPath).toBe(windowCut(WINDOW, 12))
    expect(screen.queryByRole('status', { name: 'Loading your avatar' })).toBeNull()
    await act(async () => ui.hide())
    expect(l.posted.at(-1)).toMatchObject({ open: null })
    expect(root.style.clipPath).toBe('')
  })

  it('leaves the window closed and empty when the avatar can’t be drawn', async () => {
    const l = link()
    const ui = createShopOverlay(vi.fn(), l)
    await act(async () => ui.show({ step: 'insufficient', items: [hat], balance: 4, need: 9 }, { onClose: vi.fn(), onBuyCredits: vi.fn() }))
    l.answer({ type: 'bevy-app:shop-preview', v: 1, id: opened(l)!.id, state: 'failed' })
    expect(dialogRoot().style.clipPath).toBe('')
    expect(screen.queryByRole('status', { name: 'Loading your avatar' })).toBeNull()
  })

  it('plays an emote, stops it with STOP and plays it again with PLAY, keeping the button out of the opening', async () => {
    const l = link()
    const ui = createShopOverlay(vi.fn(), l)
    await act(async () => ui.show({ step: 'confirm', items: [emote], balance: 700 }, { onClose: vi.fn(), onConfirm: vi.fn() }))
    expect(opened(l)).toMatchObject({ urn: URN, emote: true, category: null, playing: true })
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
    l.answer({ type: 'bevy-app:shop-preview', v: 1, id: opened(l)!.id, state: 'ready' })
    const stop = screen.getByRole('button', { name: 'Stop' })
    expect(stop).toHaveAttribute('aria-pressed', 'true')
    // The button's own box (here the mocked window's) is shut again inside the opening.
    expect(dialogRoot().style.clipPath).toBe(windowCut(WINDOW, 12, stop.getBoundingClientRect()))
    expect(dialogRoot().style.clipPath).not.toBe(windowCut(WINDOW, 12))
    fireEvent.click(stop)
    expect(opened(l)).toMatchObject({ playing: false })
    fireEvent.click(screen.getByRole('button', { name: 'Play' }))
    expect(opened(l)).toMatchObject({ playing: true })
  })

  it('asks again when the window moves: the dialog scrolls or the page is resized', async () => {
    const l = link()
    const ui = createShopOverlay(vi.fn(), l)
    await act(async () => ui.show({ step: 'confirm', items: [hat], balance: 700 }, { onClose: vi.fn(), onConfirm: vi.fn() }))
    const moved = { ...WINDOW, y: 150 }
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue({ ...moved, left: moved.x, top: moved.y, right: moved.x + moved.width, bottom: moved.y + moved.height, toJSON: () => null } as DOMRect)
    await act(async () => void dialogRoot().querySelector('[role="dialog"]')!.dispatchEvent(new Event('scroll')))
    expect(opened(l)).toMatchObject({ rect: moved })
    const lower = { ...WINDOW, y: 260 }
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue({ ...lower, left: lower.x, top: lower.y, right: lower.x + lower.width, bottom: lower.y + lower.height, toJSON: () => null } as DOMRect)
    await act(async () => void window.dispatchEvent(new Event('resize')))
    expect(opened(l)).toMatchObject({ rect: lower })
  })

  it('draws no avatar for a cart, a NAME, or where the page has no line to the app', async () => {
    const l = link()
    const ui = createShopOverlay(vi.fn(), l)
    await act(async () => ui.show({ step: 'confirm', items: [hat, emote], balance: 700 }, { onClose: vi.fn(), onConfirm: vi.fn() }))
    await act(async () => ui.show({ step: 'confirm', items: [{ kind: 'name' as const, name: 'Mojito', creator: '', rarity: '', credits: 94 }], balance: 700 }, { onClose: vi.fn(), onConfirm: vi.fn() }))
    expect(l.posted).toEqual([])
    await act(async () => ui.hide())
    const alone = createShopOverlay(vi.fn())
    await act(async () => alone.show({ step: 'confirm', items: [hat], balance: 700 }, { onClose: vi.fn(), onConfirm: vi.fn() }))
    expect(screen.getByRole('group', { name: "Santa's Hat" })).toBeVisible()
    expect(screen.queryByRole('status', { name: 'Loading your avatar' })).toBeNull()
  })
})

describe('windowCut', () => {
  it('is the rounded window alone, without a button', () => {
    expect(windowCut(WINDOW, 12)).toBe(holeClip(WINDOW, { topLeft: 12, topRight: 12, bottomRight: 12, bottomLeft: 12 }).clipPath)
  })

  it('shuts the button’s box again inside the window (evenodd), back at the corner after it', () => {
    const cut = windowCut(WINDOW, 12, { left: 180, top: 600, right: 308, bottom: 632 })
    expect(cut.startsWith('polygon(evenodd,')).toBe(true)
    expect(cut.endsWith(', 0 0, 180px 600px, 308px 600px, 308px 632px, 180px 632px, 180px 600px, 0 0)')).toBe(true)
  })
})
