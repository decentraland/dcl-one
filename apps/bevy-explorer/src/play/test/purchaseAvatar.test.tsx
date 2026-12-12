// The purchase dialog's avatar window (shell/shop/purchaseAvatar) as the shop overlay draws it: what it asks the app
// for, when it opens the dialog over the engine's picture, the hint at the avatar's feet, and STOP / PLAY for an emote.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { holeClip } from '@explorer-core/lib/holeClip'
import { SHOP_PREVIEW_EVENT, SHOP_PREVIEW_INPUT, type ShopPreviewEvent, type ShopPreviewInput, type ShopPreviewState } from '@dcl/one-ui/apps/shop/purchasePreview'
import { createShopOverlay } from '../shell/shop/overlay'
import { ANSWER_TIMEOUT_MS, windowCut, type ShopPreviewLink } from '../shell/shop/purchaseAvatar'

const URN = 'urn:decentraland:matic:collections-v2:0xabc:1'
const hat = { name: "Santa's Hat", creator: 'Aurora', rarity: 'mythic', credits: 13, urn: URN, category: 'hat' }
const emote = { ...hat, name: 'Backflip', category: 'emote' }
const WINDOW = { x: 100, y: 200, width: 283, height: 456 }

function link(): ShopPreviewLink & { posted: Array<ShopPreviewEvent | ShopPreviewInput>; answer: (state: ShopPreviewState) => void } {
  const listeners = new Set<(state: ShopPreviewState) => void>()
  const posted: Array<ShopPreviewEvent | ShopPreviewInput> = []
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
const asks = (l: ReturnType<typeof link>) => l.posted.filter((e): e is ShopPreviewEvent => e.type === SHOP_PREVIEW_EVENT)
const opened = (l: ReturnType<typeof link>) => asks(l).at(-1)?.open
const hands = (l: ReturnType<typeof link>) => l.posted.flatMap((e) => (e.type === SHOP_PREVIEW_INPUT ? [e] : []))
const overlayRoot = () => document.querySelector<HTMLElement>('[data-shell-dialog]')!
const dialogRoot = () => document.querySelector<HTMLElement>('[data-shell-dialog-layers]')!
const HINT = 'Drag to rotate · Scroll to zoom'
const hint = () => screen.queryByText(HINT)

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
    expect(hint()).toBeNull()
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
    // Open, but for the hint's box (here the mocked window's).
    expect(root.style.clipPath).toBe(windowCut(WINDOW, 12, [hint()!.getBoundingClientRect()]))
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
    expect(hint()).toBeNull()
  })

  it('plays an emote, stops it with STOP and plays it again with PLAY, keeping the button out of the opening', async () => {
    const l = link()
    const ui = createShopOverlay(vi.fn(), l)
    await act(async () => ui.show({ step: 'confirm', items: [emote], balance: 700 }, { onClose: vi.fn(), onConfirm: vi.fn() }))
    expect(opened(l)).toMatchObject({ urn: URN, emote: true, category: null, playing: true })
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
    l.answer({ type: 'bevy-app:shop-preview', v: 1, id: opened(l)!.id, state: 'ready' })
    const stop = screen.getByRole('button', { name: 'Stop' })
    // named for what a press does, with no pressed state to read as "Stop, pressed"
    expect(stop).not.toHaveAttribute('aria-pressed')
    // The button's own box and the hint's (here the mocked window's) are shut again inside the opening; the hint stands
    // over the button.
    expect(dialogRoot().style.clipPath).toBe(windowCut(WINDOW, 12, [stop.getBoundingClientRect(), hint()!.getBoundingClientRect()]))
    expect(dialogRoot().style.clipPath).not.toBe(windowCut(WINDOW, 12))
    expect(hint()).toHaveAttribute('data-over-play')
    // a press on it is the button's, not a drag of the avatar
    fireEvent.pointerDown(stop, { pointerId: 1, button: 0, clientX: 200, clientY: 620 })
    fireEvent.pointerMove(overlayRoot(), { pointerId: 1, clientX: 240, clientY: 620 })
    fireEvent.pointerUp(stop, { pointerId: 1, clientX: 240, clientY: 620 })
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))
    expect(hands(l)).toEqual([])
    fireEvent.click(stop)
    expect(opened(l)).toMatchObject({ playing: false })
    expect(screen.getByRole('button', { name: 'Play' })).not.toHaveAttribute('aria-pressed')
    fireEvent.click(screen.getByRole('button', { name: 'Play' }))
    expect(opened(l)).toMatchObject({ playing: true })
  })

  it('stops waiting when the app never answers, and still opens for a late answer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const l = link()
      const ui = createShopOverlay(vi.fn(), l)
      await act(async () => ui.show({ step: 'confirm', items: [hat], balance: 700 }, { onClose: vi.fn(), onConfirm: vi.fn() }))
      // past the app's own wait for the engine (15s): by then its answer, if it can give one, is on its way
      act(() => vi.advanceTimersByTime(15_000))
      expect(screen.getByRole('status', { name: 'Loading your avatar' })).toBeInTheDocument()
      act(() => vi.advanceTimersByTime(ANSWER_TIMEOUT_MS - 15_001))
      expect(screen.getByRole('status', { name: 'Loading your avatar' })).toBeInTheDocument()
      act(() => vi.advanceTimersByTime(1))
      expect(screen.queryByRole('status', { name: 'Loading your avatar' })).toBeNull()
      expect(dialogRoot().style.clipPath).toBe('')
      expect(hint()).toBeNull()
      l.answer({ type: 'bevy-app:shop-preview', v: 1, id: opened(l)!.id, state: 'ready' })
      expect(dialogRoot().style.clipPath).toBe(windowCut(WINDOW, 12, [hint()!.getBoundingClientRect()]))
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a drawn avatar open past that wait', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const l = link()
      const ui = createShopOverlay(vi.fn(), l)
      await act(async () => ui.show({ step: 'confirm', items: [hat], balance: 700 }, { onClose: vi.fn(), onConfirm: vi.fn() }))
      l.answer({ type: 'bevy-app:shop-preview', v: 1, id: opened(l)!.id, state: 'ready' })
      act(() => vi.advanceTimersByTime(2 * ANSWER_TIMEOUT_MS))
      expect(dialogRoot().style.clipPath).toBe(windowCut(WINDOW, 12, [hint()!.getBoundingClientRect()]))
    } finally {
      vi.useRealTimers()
    }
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

  it('turns the drawn avatar with a drag in the window, and only there', async () => {
    const l = link()
    const ui = createShopOverlay(vi.fn(), l)
    await act(async () => ui.show({ step: 'confirm', items: [hat], balance: 700 }, { onClose: vi.fn(), onConfirm: vi.fn() }))
    const id = opened(l)!.id
    const root = overlayRoot()
    // not before the avatar is drawn
    fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 200, clientY: 400 })
    fireEvent.pointerMove(root, { pointerId: 1, clientX: 230, clientY: 400 })
    fireEvent.pointerUp(root, { pointerId: 1, clientX: 230, clientY: 400 })
    l.answer({ type: 'bevy-app:shop-preview', v: 1, id, state: 'ready' })
    expect(hands(l)).toEqual([])
    // outside the window, the press is the dialog's own
    fireEvent.pointerDown(root, { pointerId: 2, button: 0, clientX: 50, clientY: 400 })
    fireEvent.pointerMove(root, { pointerId: 2, clientX: 90, clientY: 400 })
    fireEvent.pointerUp(root, { pointerId: 2, clientX: 90, clientY: 400 })
    // in it
    expect(fireEvent.pointerDown(root, { pointerId: 3, button: 0, clientX: 200, clientY: 400 })).toBe(false)
    expect(root.style.cursor).toBe('grabbing')
    fireEvent.pointerMove(root, { pointerId: 3, clientX: 230, clientY: 410 })
    await waitFor(() => expect(hands(l)).toHaveLength(1))
    expect(hands(l)[0]).toMatchObject({ type: SHOP_PREVIEW_INPUT, v: 1, id, hand: { kind: 'drag', dx: 30 } })
    expect((hands(l)[0]!.hand as { seconds: number }).seconds).toBeGreaterThan(0)
    fireEvent.pointerUp(root, { pointerId: 3, clientX: 230, clientY: 410 })
    expect(root.style.cursor).toBe('grab')
    await act(async () => ui.hide())
    expect(root.style.cursor).toBe('')
  })

  it('says at the avatar’s feet what the window does until the buyer first turns it, and a press on the hint turns it', async () => {
    const l = link()
    const ui = createShopOverlay(vi.fn(), l)
    await act(async () => ui.show({ step: 'confirm', items: [hat], balance: 700 }, { onClose: vi.fn(), onConfirm: vi.fn() }))
    const id = opened(l)!.id
    l.answer({ type: 'bevy-app:shop-preview', v: 1, id, state: 'ready' })
    const shown = hint()!
    expect(shown).toHaveAttribute('aria-hidden', 'true')
    expect(shown).not.toHaveAttribute('data-over-play')
    // Where its box is shut again, a press lands on the window under the hint (which takes none): still the avatar's.
    const pane = shown.parentElement!
    fireEvent.pointerDown(pane, { pointerId: 1, button: 0, clientX: 240, clientY: 630 })
    // a press alone says nothing yet
    expect(hint()).not.toBeNull()
    fireEvent.pointerMove(overlayRoot(), { pointerId: 1, clientX: 260, clientY: 630 })
    await waitFor(() => expect(hands(l)).toHaveLength(1))
    expect(hands(l)[0]).toMatchObject({ id, hand: { kind: 'drag', dx: 20 } })
    // turned once: the hint is gone, and the window open where it was
    expect(hint()).toBeNull()
    expect(dialogRoot().style.clipPath).toBe(windowCut(WINDOW, 12))
    fireEvent.pointerUp(overlayRoot(), { pointerId: 1, clientX: 260, clientY: 630 })
  })

  it('takes the hint away at the first zoom too', async () => {
    const l = link()
    const ui = createShopOverlay(vi.fn(), l)
    await act(async () => ui.show({ step: 'confirm', items: [hat], balance: 700 }, { onClose: vi.fn(), onConfirm: vi.fn() }))
    l.answer({ type: 'bevy-app:shop-preview', v: 1, id: opened(l)!.id, state: 'ready' })
    // a wheel outside the window is not the avatar's
    fireEvent.wheel(overlayRoot(), { deltaY: -200, clientX: 50, clientY: 314 })
    expect(hint()).not.toBeNull()
    fireEvent.wheel(overlayRoot(), { deltaY: -200, clientX: 200, clientY: 314 })
    expect(hint()).toBeNull()
  })

  it('zooms the drawn avatar with the wheel toward the pointer, between the Shop’s bounds, and leaves the wheel alone elsewhere', async () => {
    const l = link()
    const ui = createShopOverlay(vi.fn(), l)
    await act(async () => ui.show({ step: 'confirm', items: [hat], balance: 700 }, { onClose: vi.fn(), onConfirm: vi.fn() }))
    const id = opened(l)!.id
    l.answer({ type: 'bevy-app:shop-preview', v: 1, id, state: 'ready' })
    const root = overlayRoot()
    expect(fireEvent.wheel(root, { deltaY: -200, clientX: 50, clientY: 314 })).toBe(true)
    expect(fireEvent.wheel(root, { deltaY: -200, clientX: 200, clientY: 314 })).toBe(false)
    await waitFor(() => expect(hands(l)).toHaveLength(1))
    expect(hands(l)[0]!.hand).toEqual({ kind: 'zoom', zoom: Math.exp(0.3), anchor: 0.25 })
    for (let i = 0; i < 20; i++) fireEvent.wheel(root, { deltaY: -400, clientX: 200, clientY: 314 })
    await waitFor(() => expect(hands(l).at(-1)!.hand).toMatchObject({ zoom: 2.5 }))
  })

  it('starts the wheel over from the whole body once the avatar is drawn anew, as a passport over the dialog leaves it', async () => {
    const l = link()
    const ui = createShopOverlay(vi.fn(), l)
    await act(async () => ui.show({ step: 'confirm', items: [hat], balance: 700 }, { onClose: vi.fn(), onConfirm: vi.fn() }))
    const id = opened(l)!.id
    l.answer({ type: 'bevy-app:shop-preview', v: 1, id, state: 'ready' })
    fireEvent.wheel(overlayRoot(), { deltaY: -200, clientX: 200, clientY: 314 })
    await waitFor(() => expect(hands(l)).toHaveLength(1))
    // a passport takes the stage, and gives it back once closed: the engine draws the whole body again
    l.answer({ type: 'bevy-app:shop-preview', v: 1, id, state: 'failed' })
    expect(dialogRoot().style.clipPath).toBe('')
    l.answer({ type: 'bevy-app:shop-preview', v: 1, id, state: 'ready' })
    fireEvent.wheel(overlayRoot(), { deltaY: -200, clientX: 200, clientY: 314 })
    await waitFor(() => expect(hands(l)).toHaveLength(2))
    expect(hands(l)[1]!.hand).toEqual({ kind: 'zoom', zoom: Math.exp(0.3), anchor: 0.25 })
  })

  it('keeps the wheel waiting for its frame through a move of the window, at the point it was asked at', async () => {
    const l = link()
    const ui = createShopOverlay(vi.fn(), l)
    await act(async () => ui.show({ step: 'confirm', items: [hat], balance: 700 }, { onClose: vi.fn(), onConfirm: vi.fn() }))
    l.answer({ type: 'bevy-app:shop-preview', v: 1, id: opened(l)!.id, state: 'ready' })
    // Frames run only when the test says.
    const waiting: FrameRequestCallback[] = []
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => waiting.push(callback))
    const nextFrame = (): void => act(() => waiting.splice(0).forEach((callback) => callback(0)))
    fireEvent.wheel(overlayRoot(), { deltaY: -200, clientX: 200, clientY: 314 })
    expect(hands(l)).toEqual([])
    const moved = { ...WINDOW, y: 150 }
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue({ ...moved, left: moved.x, top: moved.y, right: moved.x + moved.width, bottom: moved.y + moved.height, toJSON: () => null } as DOMRect)
    await act(async () => void window.dispatchEvent(new Event('resize')))
    expect(opened(l)).toMatchObject({ rect: moved })
    expect(hands(l)).toEqual([])
    nextFrame()
    expect(hands(l).map((h) => h.hand)).toEqual([{ kind: 'zoom', zoom: Math.exp(0.3), anchor: 0.25 }])
    // the next turn of the wheel is read against where the window is now
    fireEvent.wheel(overlayRoot(), { deltaY: -200, clientX: 200, clientY: 264 })
    nextFrame()
    const second = hands(l).at(-1)?.hand as { kind: string; zoom: number; anchor: number }
    expect(second.kind).toBe('zoom')
    expect(second.zoom).toBeCloseTo(Math.exp(0.6), 10)
    // (264 - 150) / 456: against the window where it was first measured it would be (264 - 200) / 456
    expect(second.anchor).toBe(0.25)
    frame.mockRestore()
  })

  it('keeps turning the avatar through a move of the window mid-drag', async () => {
    const l = link()
    const ui = createShopOverlay(vi.fn(), l)
    await act(async () => ui.show({ step: 'confirm', items: [hat], balance: 700 }, { onClose: vi.fn(), onConfirm: vi.fn() }))
    const id = opened(l)!.id
    l.answer({ type: 'bevy-app:shop-preview', v: 1, id, state: 'ready' })
    const root = overlayRoot()
    fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 200, clientY: 400 })
    fireEvent.pointerMove(root, { pointerId: 1, clientX: 230, clientY: 400 })
    await waitFor(() => expect(hands(l)).toHaveLength(1))
    // the card re-centres (a notice appears) or the page is resized while the buyer holds the avatar
    const moved = { ...WINDOW, y: 150 }
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue({ ...moved, left: moved.x, top: moved.y, right: moved.x + moved.width, bottom: moved.y + moved.height, toJSON: () => null } as DOMRect)
    await act(async () => void window.dispatchEvent(new Event('resize')))
    expect(opened(l)).toMatchObject({ rect: moved })
    expect(root.style.cursor).toBe('grabbing')
    fireEvent.pointerMove(root, { pointerId: 1, clientX: 250, clientY: 400 })
    await waitFor(() => expect(hands(l)).toHaveLength(2))
    expect(hands(l)[1]).toMatchObject({ id, hand: { kind: 'drag', dx: 20 } })
    fireEvent.pointerUp(root, { pointerId: 1, clientX: 250, clientY: 400 })
    expect(root.style.cursor).toBe('grab')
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
  it('is the rounded window alone, without a box', () => {
    expect(windowCut(WINDOW, 12)).toBe(holeClip(WINDOW, { topLeft: 12, topRight: 12, bottomRight: 12, bottomLeft: 12 }).clipPath)
    expect(windowCut(WINDOW, 12, [])).toBe(windowCut(WINDOW, 12))
  })

  it('shuts the button’s box again inside the window (evenodd), back at the corner after it', () => {
    const cut = windowCut(WINDOW, 12, [{ left: 180, top: 600, right: 308, bottom: 632 }])
    expect(cut.startsWith('polygon(evenodd,')).toBe(true)
    expect(cut.endsWith(', 0 0, 180px 600px, 308px 600px, 308px 632px, 180px 632px, 180px 600px, 0 0)')).toBe(true)
  })

  it('shuts each box in turn, back at the corner after each', () => {
    const cut = windowCut(WINDOW, 12, [
      { left: 180, top: 600, right: 308, bottom: 632 },
      { left: 150, top: 570, right: 340, bottom: 592 }
    ])
    expect(cut.endsWith(', 0 0, 180px 600px, 308px 600px, 308px 632px, 180px 632px, 180px 600px, 0 0, 150px 570px, 340px 570px, 340px 592px, 150px 592px, 150px 570px, 0 0)')).toBe(true)
  })
})
