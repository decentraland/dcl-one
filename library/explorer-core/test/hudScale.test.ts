import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { getHudScale, installHudScale, subscribeHudScale } from '../lib/hudScale'

const cssScale = (): string => document.documentElement.style.getPropertyValue('--ui-scale')

const frames: FrameRequestCallback[] = []
function runFrame(): void {
  for (const frame of frames.splice(0)) frame(0)
}
function setViewport(height: number, width = height * 3): void {
  Object.defineProperty(window, 'innerWidth', { value: width, configurable: true })
  Object.defineProperty(window, 'innerHeight', { value: height, configurable: true })
  window.dispatchEvent(new Event('resize'))
}
function resizeTo(height: number, width?: number): void {
  setViewport(height, width)
  runFrame()
}

beforeAll(() => {
  vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame))
  installHudScale()
})
afterAll(() => vi.unstubAllGlobals())

// --ui-scale follows the viewport against a 1920x1080 reference. Subscribers measure after the property is written, since the HUD is scaled by CSS transform.
describe('hud scale', () => {
  it('follows the viewport height at every window size', () => {
    resizeTo(1080)
    expect(cssScale()).toBe('1.0000')
    resizeTo(810)
    expect(cssScale()).toBe('0.7500')
    resizeTo(480)
    expect(cssScale()).toBe('0.4444')
    resizeTo(1440)
    expect(cssScale()).toBe('1.3333')
    resizeTo(2160)
    expect(cssScale()).toBe('2.0000')
    expect(getHudScale()).toBe(2)
  })

  it('stays finite in a collapsed or enormous frame', () => {
    resizeTo(0)
    expect(cssScale()).toBe('0.2500')
    resizeTo(8640)
    expect(cssScale()).toBe('4.0000')
  })

  it('uses the smaller of the width and height ratios, so the canvas expands along the longer axis', () => {
    resizeTo(960, 1536)
    expect(cssScale()).toBe('0.8000')
    resizeTo(1200, 1920)
    expect(cssScale()).toBe('1.0000')
    resizeTo(1080, 1280)
    expect(cssScale()).toBe('0.6667')
    resizeTo(1080, 900)
    expect(cssScale()).toBe('0.4688')
  })

  it('writes --ui-scale before waking subscribers, in the same frame', () => {
    resizeTo(1080)
    const seen: string[] = []
    const off = subscribeHudScale(() => seen.push(cssScale()))
    resizeTo(648)
    off()
    expect(seen).toEqual(['0.6000'])
  })

  it('does not wake subscribers when the scale is unchanged', () => {
    resizeTo(1080)
    let woken = 0
    const off = subscribeHudScale(() => woken++)
    resizeTo(1080)
    resizeTo(3000)
    off()
    expect(woken).toBe(1)
  })

  it('applies once per frame however many resize events arrive before it', () => {
    resizeTo(1080)
    const seen: string[] = []
    const off = subscribeHudScale(() => seen.push(cssScale()))
    for (const height of [1000, 900, 800, 700, 648]) setViewport(height)
    expect(frames).toHaveLength(1)
    expect(cssScale()).toBe('1.0000')
    expect(seen).toEqual([])
    runFrame()
    expect(seen).toEqual(['0.6000'])
    setViewport(1080)
    expect(frames).toHaveLength(1)
    runFrame()
    off()
    expect(seen).toEqual(['0.6000', '1.0000'])
  })
})
