import { render, screen } from '@testing-library/react'
import { act } from 'react'
import { hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Snowfall } from './Snowfall'

const motion = (reduce: boolean) =>
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: reduce && query.includes('reduce'), media: query, addEventListener() {}, removeEventListener() {} }))

/** jsdom draws nothing (`getContext` is null), so the loop never runs without a context to draw on and frames to ask for. */
function drawable() {
  const ctx = {
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    drawImage: vi.fn(),
    fillRect: vi.fn(),
    createRadialGradient: () => ({ addColorStop() {} }),
    fillStyle: '',
    globalAlpha: 1
  }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D)
  const frames = new Map<number, FrameRequestCallback>()
  let next = 0
  const request = vi.fn((cb: FrameRequestCallback) => {
    frames.set(++next, cb)
    return next
  })
  const cancel = vi.fn((id: number) => void frames.delete(id))
  vi.stubGlobal('requestAnimationFrame', request)
  vi.stubGlobal('cancelAnimationFrame', cancel)
  /** Runs the frames asked for so far, at `now`. */
  const tick = (now: number) => {
    const due = [...frames.values()]
    frames.clear()
    due.forEach((cb) => cb(now))
  }
  return { ctx, request, cancel, tick, pending: () => frames.size }
}

const hide = (hidden: boolean) => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  document.dispatchEvent(new Event('visibilitychange'))
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  Reflect.deleteProperty(document, 'hidden')
})

describe('when the Snowfall falls', () => {
  it('should draw each layer on its own canvas, hidden from assistive technology', () => {
    motion(false)
    render(
      <>
        <Snowfall depth="back" />
        <Snowfall depth="front" />
      </>
    )
    expect(screen.getByTestId('snowfall-back')).toHaveAttribute('aria-hidden', 'true')
    expect(screen.getByTestId('snowfall-back')).toHaveAttribute('data-depth', 'back')
    expect(screen.getByTestId('snowfall-front')).toHaveAttribute('data-depth', 'front')
  })

  it('should render nothing for a reader who asked for less motion', () => {
    motion(true)
    render(<Snowfall depth="back" />)
    expect(screen.queryByTestId('snowfall-back')).toBeNull()
  })
})

describe('when the snow runs', () => {
  it('should size its sheet to the window, at no more than 1.5 pixels per CSS pixel behind the page', () => {
    motion(false)
    drawable()
    vi.stubGlobal('innerWidth', 1280)
    vi.stubGlobal('innerHeight', 720)
    vi.stubGlobal('devicePixelRatio', 3)
    render(<Snowfall depth="back" />)
    const canvas = screen.getByTestId<HTMLCanvasElement>('snowfall-back')
    expect([canvas.width, canvas.height]).toEqual([1920, 1080])
    expect([canvas.style.width, canvas.style.height]).toEqual(['1280px', '720px'])
  })

  it('should draw the flakes on every frame and keep asking for the next', () => {
    motion(false)
    const { ctx, request, tick } = drawable()
    render(<Snowfall depth="back" />)
    expect(request).toHaveBeenCalledTimes(1)
    tick(16)
    tick(32)
    expect(ctx.clearRect).toHaveBeenCalledTimes(2)
    expect(ctx.drawImage).toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('should follow a resize of the window', () => {
    motion(false)
    drawable()
    vi.stubGlobal('devicePixelRatio', 1)
    vi.stubGlobal('innerWidth', 1280)
    vi.stubGlobal('innerHeight', 720)
    render(<Snowfall depth="front" />)
    const canvas = screen.getByTestId<HTMLCanvasElement>('snowfall-front')
    vi.stubGlobal('innerWidth', 390)
    vi.stubGlobal('innerHeight', 664)
    window.dispatchEvent(new Event('resize'))
    expect([canvas.width, canvas.height]).toEqual([390, 664])
    expect([canvas.style.width, canvas.style.height]).toEqual(['390px', '664px'])
  })

  it('should stop while the tab is hidden and pick up again when it is back', () => {
    motion(false)
    const { request, cancel, pending } = drawable()
    render(<Snowfall depth="back" />)
    hide(true)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(pending()).toBe(0)
    hide(false)
    expect(request).toHaveBeenCalledTimes(2)
    expect(pending()).toBe(1)
  })

  it('should stop and let go of the window when it unmounts', () => {
    motion(false)
    const { request, pending } = drawable()
    const { unmount } = render(<Snowfall depth="back" />)
    unmount()
    expect(pending()).toBe(0)
    hide(true)
    hide(false)
    window.dispatchEvent(new Event('resize'))
    expect(request).toHaveBeenCalledTimes(1)
  })
})

describe('when the Snowfall is rendered on the server and hydrated', () => {
  async function hydrate(reduceOnClient: boolean) {
    // The server has no window: it never knows the reader's preference.
    motion(false)
    const html = renderToString(<Snowfall depth="back" />)
    const container = document.createElement('div')
    container.innerHTML = html
    document.body.appendChild(container)
    motion(reduceOnClient)
    const errors = vi.fn()
    let root: ReturnType<typeof hydrateRoot> | undefined
    await act(async () => {
      root = hydrateRoot(container, <Snowfall depth="back" />, { onRecoverableError: errors })
    })
    const done = () => {
      act(() => root?.unmount())
      container.remove()
    }
    return { html, container, errors, done }
  }

  it('should hydrate a reduced-motion reader without a mismatch, and draw no snow', async () => {
    const { html, container, errors, done } = await hydrate(true)
    expect(html).not.toContain('<canvas')
    expect(errors).not.toHaveBeenCalled()
    expect(container.querySelector('canvas')).toBeNull()
    done()
  })

  it('should hydrate the same and start the snow once mounted when motion is allowed', async () => {
    const { request, pending } = drawable()
    const { container, errors, done } = await hydrate(false)
    expect(errors).not.toHaveBeenCalled()
    expect(container.querySelector('canvas[data-depth="back"]')).not.toBeNull()
    expect(request).toHaveBeenCalledTimes(1)
    done()
    expect(pending()).toBe(0)
  })
})
