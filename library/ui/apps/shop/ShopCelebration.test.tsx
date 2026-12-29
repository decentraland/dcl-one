import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ShopConfetti } from './ShopCelebration'

describe('ShopConfetti', () => {
  let frames: Map<number, FrameRequestCallback>
  let context: Record<string, unknown>
  let drawn: number
  let cleared: number

  beforeEach(() => {
    frames = new Map()
    drawn = 0
    cleared = 0
    let id = 0
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++id, callback)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (frame: number) => frames.delete(frame))
    const nothing = () => {}
    context = {
      setTransform: nothing,
      save: nothing,
      restore: nothing,
      translate: nothing,
      rotate: nothing,
      scale: nothing,
      beginPath: nothing,
      arc: nothing,
      roundRect: nothing,
      rect: nothing,
      fill: () => drawn++,
      clearRect: () => cleared++
    }
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      context as unknown as RenderingContext
    )
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  /** Draws at `hz` until no frame is asked for, and returns how long that took, in seconds. */
  function play(hz: number): number {
    let now = 5000
    let count = 0
    while (frames.size && count < hz * 30) {
      const [id, callback] = [...frames][0]!
      frames.delete(id)
      callback(now)
      now += 1000 / hz
      count++
    }
    return count / hz
  }

  it.each([60, 120])('should last about as long on a %iHz screen', (hz) => {
    render(<ShopConfetti />)
    const seconds = play(hz)
    expect(seconds).toBeGreaterThan(5)
    expect(seconds).toBeLessThan(9)
    expect(drawn).toBeGreaterThan(100)
    expect(frames.size).toBe(0)
  })

  it('should play the same in a browser with no rounded rectangles', () => {
    context.roundRect = undefined
    const rect = vi.fn()
    context.rect = rect
    render(<ShopConfetti />)
    expect(play(60)).toBeGreaterThan(5)
    expect(rect).toHaveBeenCalled()
  })

  it('should go on from where it was after its tab was left for a minute', () => {
    render(<ShopConfetti />)
    const draw = (now: number) => {
      const [id, callback] = [...frames][0]!
      frames.delete(id)
      callback(now)
    }
    draw(0)
    draw(16)
    draw(60_000)
    expect(frames.size).toBe(1)
    expect(play(60)).toBeGreaterThan(5)
  })

  it('should stop when it leaves the page', () => {
    const { unmount } = render(<ShopConfetti />)
    expect(frames.size).toBe(1)
    unmount()
    expect(frames.size).toBe(0)
  })

  it('should draw nothing for a visitor who asked for reduced motion', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce') }))
    act(() => {
      render(<ShopConfetti />)
    })
    expect(screen.queryByTestId('confetti')).toBeNull()
    expect(frames.size).toBe(0)
  })
})
