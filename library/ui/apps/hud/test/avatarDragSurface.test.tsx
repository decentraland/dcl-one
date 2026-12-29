// The page's hold on the preview avatar: a drag turns it and it coasts after, and unmounting gives the turn back.
// The wheel either goes to the scene as it is, with the right button's drag (the Backpack), or zooms a camera of
// the page's own within its bounds toward the pointer's height, given back on unmount (the Shop).
import { describe, it, expect, vi, afterEach } from 'vitest'
import { useLayoutEffect } from 'react'
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import { AvatarDragSurface } from '../features/engine/AvatarDragSurface'
import { PREVIEW_MAX_ZOOM, PREVIEW_MIN_ZOOM, PREVIEW_SCROLL_PER_NOTCH } from '@explorer-core/engine/protocol'

function surface() {
  const onRotate = vi.fn()
  const onZoom = vi.fn()
  const view = render(<AvatarDragSurface onRotate={onRotate} onZoom={onZoom} fitClassName="fitView" />)
  const el = view.container.firstElementChild as HTMLElement
  return { el, onRotate, onZoom, view }
}

function sceneCamera(pan = true) {
  const onRotate = vi.fn()
  const onScroll = vi.fn()
  const onPan = vi.fn()
  const view = render(<AvatarDragSurface onRotate={onRotate} onScroll={onScroll} onPan={pan ? onPan : undefined} />)
  const el = view.container.firstElementChild as HTMLElement
  return { el, onRotate, onScroll, onPan, view }
}

const frame = (): Promise<void> => new Promise((r) => setTimeout(r, 40))
const sum = (calls: unknown[][]): number => calls.reduce((total, [d]) => total + (d as number), 0)

describe('AvatarDragSurface', () => {
  describe('when the avatar is dragged', () => {
    it('should turn it the way the pointer goes', async () => {
      const { el, onRotate } = surface()
      fireEvent.pointerDown(el, { pointerId: 1, button: 0, clientX: 100 })
      fireEvent.pointerMove(el, { pointerId: 1, clientX: 110 })
      fireEvent.pointerMove(el, { pointerId: 1, clientX: 140 })
      await waitFor(() => expect(onRotate).toHaveBeenCalled())
      expect(onRotate.mock.calls.every(([d]) => (d as number) < 0)).toBe(true)
    })

    describe('and the drag ends', () => {
      afterEach(() => {
        vi.useRealTimers()
      })

      it('should keep turning it, a little less each frame, then stop', () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame', 'performance'] })
        const { el, onRotate } = surface()
        const run = (ms: number): void => {
          for (let t = 0; t < ms; t += 16) vi.advanceTimersByTime(16)
        }
        fireEvent.pointerDown(el, { pointerId: 1, button: 0, clientX: 100 })
        fireEvent.pointerMove(el, { pointerId: 1, clientX: 300 })
        fireEvent.pointerUp(el, { pointerId: 1, clientX: 300 })
        // past the drag window (0.1s), where only coasting turns it
        run(128)
        const held = onRotate.mock.calls.length
        run(1000)
        const coasting = onRotate.mock.calls.slice(held).map(([d]) => Math.abs(d as number))
        expect(coasting.length).toBeGreaterThan(3)
        coasting.slice(1).forEach((d, i) => expect(d).toBeLessThan(coasting[i]!))
        // a move after the drag ended turns nothing
        const stopped = onRotate.mock.calls.length
        fireEvent.pointerMove(el, { pointerId: 1, clientX: 500 })
        run(100)
        expect(onRotate).toHaveBeenCalledTimes(stopped)
      })
    })
  })

  it('ignores another button, and a pointer other than the one dragging', async () => {
    const { el, onRotate } = surface()
    fireEvent.pointerDown(el, { pointerId: 1, button: 2, clientX: 100 })
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 150 })
    fireEvent.pointerDown(el, { pointerId: 2, button: 0, clientX: 100 })
    fireEvent.pointerMove(el, { pointerId: 3, clientX: 150 })
    await frame()
    expect(onRotate).not.toHaveBeenCalled()
  })

  it('releases focus on a pointer click and keeps it on keyboard activation', () => {
    const { view, onZoom } = surface()
    const fit = view.getByRole('button', { name: 'Fit avatar in view' })
    fit.focus()
    fireEvent.click(fit, { detail: 1 })
    expect(fit).not.toHaveFocus()
    fit.focus()
    fireEvent.click(fit, { detail: 0 })
    expect(fit).toHaveFocus()
    expect(onZoom).toHaveBeenCalledTimes(2)
  })

  it('reports the panel and button in screen pixels and continues wheeling from the measured scale', async () => {
    const { el, onZoom, view } = surface()
    const fit = view.getByRole('button', { name: 'Fit avatar in view' })
    Object.defineProperty(el, 'offsetHeight', { value: 800 })
    el.getBoundingClientRect = () => new DOMRect(10, 60, 250, 400)
    fit.getBoundingClientRect = () => new DOMRect(230, 420, 20, 20)
    fireEvent.click(fit)
    const request = onZoom.mock.calls[0][2]
    expect(request.panel).toEqual({ x: 10, y: 60, width: 250, height: 400 })
    expect(request.button).toEqual({ x: 230, y: 420 })
    expect(request.lastZoom).toBe(1)
    expect(request.inset).toBe(16)
    act(() => request.applied(0.8))
    act(() => request.updated(0.67, 'reframe'))
    fireEvent.wheel(el, { deltaY: -10 })
    await frame()
    const zoom = onZoom.mock.calls[1][0]
    expect(zoom).toBeGreaterThan(0.67)
    expect(zoom).toBeLessThan(0.7)
  })

  it.each(['wearables', 'emotes'])('returns to the category on inward scroll after Fit at normal size (%s)', async (tab) => {
    const framePreview = vi.fn()
    const onZoom = vi.fn()
    const onScroll = vi.fn()
    const view = render(<AvatarDragSurface onRotate={vi.fn()} onZoom={onZoom} onScroll={tab === 'wearables' ? onScroll : null} framePreview={framePreview} fitClassName="fitView" />)
    const el = view.getByTestId('avatar-drag-surface')
    Object.defineProperty(el, 'offsetHeight', { value: 400 })
    el.getBoundingClientRect = () => new DOMRect(0, 0, 240, 400)
    const button = view.getByRole('button', { name: 'Fit avatar in view' })
    button.getBoundingClientRect = () => new DOMRect(200, 360, 40, 40)
    fireEvent.click(button)
    expect(onZoom.mock.calls[0][2].panel.height).toBe(360)
    act(() => onZoom.mock.calls[0][2].applied(1))
    framePreview.mockClear()
    fireEvent.wheel(el, { deltaY: -100 })
    await waitFor(() => expect(framePreview).toHaveBeenLastCalledWith(false))
    expect(onScroll).not.toHaveBeenCalled()
    fireEvent.wheel(el, { deltaY: -100 })
    await frame()
    expect(onScroll).toHaveBeenCalledTimes(tab === 'wearables' ? 1 : 0)
    expect(onZoom).toHaveBeenCalledTimes(2)
  })

  it('keeps the current Backpack Fit across late equipped lists until the bridge resets it', async () => {
    const onZoom = vi.fn()
    const onScroll = vi.fn()
    const props = { onZoom, onScroll, onRotate: vi.fn(), framePreview: vi.fn(), fitClassName: 'fitView' }
    const view = render(<AvatarDragSurface {...props} lookKey="hat" />)
    const el = view.getByTestId('avatar-drag-surface')
    Object.defineProperty(el, 'offsetHeight', { value: 400 })
    el.getBoundingClientRect = () => new DOMRect(0, 0, 240, 400)
    fireEvent.click(view.getByRole('button', { name: 'Fit avatar in view' }))
    const request = onZoom.mock.calls[0][2]
    view.rerender(<AvatarDragSurface {...props} lookKey="wings" />)
    act(() => request.applied(0.6))
    view.rerender(<AvatarDragSurface {...props} lookKey="skirt" />)
    expect(onZoom).toHaveBeenCalledTimes(1)
    act(() => request.updated(1, 'reset'))
    fireEvent.wheel(el, { deltaY: -100 })
    await frame()
    expect(onScroll).toHaveBeenCalledTimes(1)
  })

  it('prioritizes a category change that coincides with the equipped list', () => {
    const onZoom = vi.fn()
    const props = { onZoom, onRotate: vi.fn(), fitClassName: 'fitView' }
    const view = render(<AvatarDragSurface {...props} framePreview={vi.fn()} lookKey="hat" />)
    const el = view.getByTestId('avatar-drag-surface')
    Object.defineProperty(el, 'offsetHeight', { value: 400 })
    el.getBoundingClientRect = () => new DOMRect(0, 0, 240, 400)
    fireEvent.click(view.getByRole('button', { name: 'Fit avatar in view' }))
    const nextCategory = vi.fn()
    view.rerender(<AvatarDragSurface {...props} framePreview={nextCategory} lookKey="wings" />)
    expect(onZoom).toHaveBeenLastCalledWith(1, 0.5)
    expect(nextCategory).toHaveBeenLastCalledWith(false)
  })

  it('keeps the displayed zoom while Fit waits and after a cancellation', async () => {
    const { el, onZoom, view } = surface()
    const fit = view.getByRole('button', { name: 'Fit avatar in view' })
    Object.defineProperty(el, 'offsetHeight', { value: 400 })
    el.getBoundingClientRect = () => new DOMRect(0, 0, 240, 400)
    fit.getBoundingClientRect = () => new DOMRect(200, 360, 40, 40)
    fireEvent.click(fit)
    await waitFor(() => expect(fit).toHaveAttribute('aria-busy', 'true'))
    fireEvent.click(fit)
    expect(onZoom).toHaveBeenCalledTimes(1)
    act(() => onZoom.mock.calls[0][2].applied(1, true))
    expect(fit).not.toHaveAttribute('aria-busy')
    fireEvent.click(fit)
    fireEvent.wheel(el, { deltaY: -100 })
    await frame()
    expect(onZoom.mock.calls.at(-1)![0]).toBeGreaterThan(1)
    onZoom.mock.calls[1][2].applied(0.45)
    fireEvent.wheel(el, { deltaY: -100 })
    await frame()
    expect(onZoom.mock.calls.at(-1)![0]).toBeGreaterThan(1)
  })

  it('fits the avatar on every click and cancels a queued wheel zoom', async () => {
    const { el, onZoom, view } = surface()
    const fit = view.getByRole('button', { name: 'Fit avatar in view' })
    fireEvent.wheel(el, { deltaY: -200 })
    fireEvent.click(fit)
    await frame()
    expect(onZoom).toHaveBeenCalledTimes(1)
    expect(onZoom).toHaveBeenLastCalledWith(PREVIEW_MIN_ZOOM, 0.5)
    fireEvent.click(fit)
    expect(onZoom).toHaveBeenCalledTimes(2)
    expect(onZoom).toHaveBeenLastCalledWith(PREVIEW_MIN_ZOOM, 0.5)
  })

  it('drops pending wheel input and resets the zoom when the worn look changes', async () => {
    const onZoom = vi.fn()
    const props = { onZoom, onRotate: vi.fn(), fitClassName: 'fitView' }
    const view = render(<AvatarDragSurface {...props} lookKey="hat" />)
    const el = view.getByTestId('avatar-drag-surface')
    fireEvent.click(view.getByRole('button', { name: 'Fit avatar in view' }))
    fireEvent.wheel(el, { deltaY: -150 })
    view.rerender(<AvatarDragSurface {...props} lookKey="wings" />)
    await frame()
    expect(onZoom.mock.calls).toEqual([[PREVIEW_MIN_ZOOM, 0.5], [1, 0.5, 'outfit']])
    fireEvent.wheel(el, { deltaY: -100 })
    await waitFor(() => expect(onZoom.mock.calls.at(-1)![0]).toBeGreaterThan(1))
  })

  it('zooms in with the wheel up to its bound, out past the framing to its own, and gives the zoom back on unmount', async () => {
    const { el, onZoom, view } = surface()
    // Out from the framing as it is (an emote's props reach past it), down to the furthest bound and no further.
    fireEvent.wheel(el, { deltaY: 100 })
    await waitFor(() => expect(onZoom).toHaveBeenCalled())
    expect(onZoom.mock.calls.at(-1)![0]).toBeLessThan(1)
    expect(onZoom.mock.calls.at(-1)![0]).toBeGreaterThan(PREVIEW_MIN_ZOOM)
    for (let i = 0; i < 20; i++) fireEvent.wheel(el, { deltaY: 500 })
    await waitFor(() => expect(onZoom.mock.calls.at(-1)![0]).toBe(PREVIEW_MIN_ZOOM))
    const calls = onZoom.mock.calls.length
    fireEvent.wheel(el, { deltaY: 500 })
    await frame()
    expect(onZoom).toHaveBeenCalledTimes(calls)
    onZoom.mockClear()
    // Back in: past the framing as it is, to the bound.
    for (let i = 0; i < 2; i++) fireEvent.wheel(el, { deltaY: -500 })
    await waitFor(() => expect(onZoom.mock.calls.at(-1)![0]).toBeGreaterThan(1))
    onZoom.mockClear()
    fireEvent.wheel(el, { deltaY: -200 })
    await waitFor(() => expect(onZoom).toHaveBeenCalled())
    const zoomed = onZoom.mock.calls.at(-1)![0] as number
    expect(zoomed).toBeGreaterThan(1)
    expect(zoomed).toBeLessThan(PREVIEW_MAX_ZOOM)
    for (let i = 0; i < 20; i++) fireEvent.wheel(el, { deltaY: -500 })
    await waitFor(() => expect(onZoom.mock.calls.at(-1)![0]).toBe(PREVIEW_MAX_ZOOM))
    view.unmount()
    expect(onZoom).toHaveBeenLastCalledWith(1, 0.5)
  })

  it('zooms toward the height the pointer is at, measured on its own box', async () => {
    // The layer runs from 100px to 500px down the screen: a wheel at 200px is a quarter of the way down it.
    const { el, onZoom } = surface()
    el.getBoundingClientRect = () => ({ top: 100, height: 400 }) as DOMRect
    fireEvent.wheel(el, { deltaY: -200, clientY: 200 })
    await waitFor(() => expect(onZoom).toHaveBeenCalled())
    expect(onZoom.mock.calls.at(-1)![1]).toBe(0.25)
    // Past either end of the view, the anchor stays on its edge.
    fireEvent.wheel(el, { deltaY: -200, clientY: 900 })
    await waitFor(() => expect(onZoom.mock.calls.at(-1)![1]).toBe(1))
  })

  it('gives the turn back on unmount, coasting stopped, so the next page starts facing the way it did', async () => {
    const { el, onRotate, view } = surface()
    fireEvent.pointerDown(el, { pointerId: 1, button: 0, clientX: 100 })
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 140 })
    await waitFor(() => expect(onRotate).toHaveBeenCalled())
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 400 })
    await waitFor(() => expect(onRotate.mock.calls.length).toBeGreaterThan(1))
    const turned = sum(onRotate.mock.calls)
    view.unmount()
    // All it turned, back the other way, and nothing after.
    expect(onRotate.mock.calls.at(-1)![0]).toBeCloseTo(-turned)
    const given = onRotate.mock.calls.length
    await frame()
    expect(onRotate).toHaveBeenCalledTimes(given)
  })

  it('gives back the zoom it last sent on unmount, even when a way back to 1 was still waiting for its frame', async () => {
    const { el, onZoom, view } = surface()
    fireEvent.wheel(el, { deltaY: -200 })
    await waitFor(() => expect(onZoom).toHaveBeenCalled())
    expect(onZoom.mock.calls.at(-1)![0]).toBeGreaterThan(1)
    // Back out to 1, then gone before that change is sent: the scene still has the zoom sent last.
    fireEvent.wheel(el, { deltaY: 2000 })
    view.unmount()
    expect(onZoom).toHaveBeenLastCalledWith(1, 0.5)
  })

  it('gives its changes back before the next page reports its own preview (the lobby after the Backpack)', async () => {
    const log: string[] = []
    // As EngineViewport does: the page that takes over reports its region from its layout effect.
    function NextPage(): null {
      useLayoutEffect(() => {
        log.push('lobby:open')
      }, [])
      return null
    }
    let turned = 0
    function Host({ open }: { open: boolean }): React.JSX.Element {
      const rotate = (d: number): void => {
        turned += d
        log.push('rotate')
      }
      return open ? <AvatarDragSurface onRotate={rotate} onZoom={(z) => log.push(`zoom:${z}`)} /> : <NextPage />
    }
    const view = render(<Host open />)
    const el = view.container.firstElementChild as HTMLElement
    fireEvent.pointerDown(el, { pointerId: 1, button: 0, clientX: 100 })
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 140 })
    fireEvent.wheel(el, { deltaY: -200 })
    await waitFor(() => expect(log).toContain('rotate'))
    view.rerender(<Host open={false} />)
    // The Backpack's avatar is turned back and its zoom given back while it is still the one on show.
    expect(log.slice(-3)).toEqual(['rotate', 'zoom:1', 'lobby:open'])
    expect(turned).toBeCloseTo(0)
  })

  it('leaves the turn and the zoom alone on unmount when neither was changed', () => {
    const { onRotate, onZoom, view } = surface()
    view.unmount()
    expect(onRotate).not.toHaveBeenCalled()
    expect(onZoom).not.toHaveBeenCalled()
  })

  it('hands the wheel to the scene, a notch at a time and summed over a frame, wheel up to zoom in', async () => {
    const { el, onScroll, view } = sceneCamera()
    fireEvent.wheel(el, { deltaY: -100 })
    await waitFor(() => expect(onScroll).toHaveBeenCalledTimes(1))
    expect(onScroll).toHaveBeenLastCalledWith(PREVIEW_SCROLL_PER_NOTCH)
    fireEvent.wheel(el, { deltaY: 100 })
    fireEvent.wheel(el, { deltaY: 50 })
    await waitFor(() => expect(onScroll).toHaveBeenCalledTimes(2))
    expect(onScroll).toHaveBeenLastCalledWith(-1.5 * PREVIEW_SCROLL_PER_NOTCH)
    fireEvent.wheel(el, { deltaY: -3, deltaMode: 1 })
    await waitFor(() => expect(onScroll).toHaveBeenCalledTimes(3))
    expect(onScroll).toHaveBeenLastCalledWith(PREVIEW_SCROLL_PER_NOTCH)
    view.unmount()
    expect(onScroll).toHaveBeenCalledTimes(3)
  })

  it('moves the view with the right button, by the distance dragged down, and shows no menu over the avatar', async () => {
    const { el, onPan, onRotate } = sceneCamera()
    fireEvent.pointerDown(el, { button: 2, pointerId: 1, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 140, clientY: 130 })
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 140, clientY: 120 })
    await waitFor(() => expect(onPan).toHaveBeenCalledTimes(1))
    expect(onPan).toHaveBeenLastCalledWith(20)
    expect(onRotate).not.toHaveBeenCalled()
    fireEvent.pointerUp(el, { pointerId: 1 })
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 140, clientY: 300 })
    await frame()
    expect(onPan).toHaveBeenCalledTimes(1)
    expect(fireEvent.contextMenu(el)).toBe(false)
  })

  it('counts a drag in the pixels the page is laid out in, whatever scale it is drawn at', async () => {
    const { el, onPan } = sceneCamera()
    // laid out 942px tall, drawn at half that
    Object.defineProperty(el, 'offsetHeight', { value: 942 })
    el.getBoundingClientRect = () => ({ top: 0, height: 471 }) as DOMRect
    fireEvent.pointerDown(el, { button: 2, pointerId: 1, clientX: 0, clientY: 100 })
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 0, clientY: 110 })
    await waitFor(() => expect(onPan).toHaveBeenLastCalledWith(20))
  })

  it('leaves the right button and the wheel alone when the page takes neither (the emotes)', async () => {
    const onRotate = vi.fn()
    const view = render(<AvatarDragSurface onRotate={onRotate} />)
    const el = view.container.firstElementChild as HTMLElement
    fireEvent.wheel(el, { deltaY: -100 })
    fireEvent.pointerDown(el, { button: 2, pointerId: 1, clientX: 0, clientY: 100 })
    fireEvent.pointerMove(el, { pointerId: 1, clientX: 30, clientY: 110 })
    await frame()
    expect(onRotate).not.toHaveBeenCalled()
    expect(fireEvent.contextMenu(el)).toBe(true)
    const wheelOnly = sceneCamera(false)
    fireEvent.pointerDown(wheelOnly.el, { button: 2, pointerId: 1, clientX: 0, clientY: 100 })
    fireEvent.pointerMove(wheelOnly.el, { pointerId: 1, clientX: 0, clientY: 110 })
    await frame()
    expect(wheelOnly.onPan).not.toHaveBeenCalled()
  })
})
