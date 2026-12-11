// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest'
import { productionBrowser } from './production-browser.helpers'
import { waitForFixture } from './fixture-state.helpers'

const browser = productionBrowser('test/consumer/weekly-rituals-browser.tsx')

type Sample = {
  /**
   * For each neighbour that shows, how far five pixels stand from the section's background (the same
   * pixels with the slides hidden), from the carousel's edge to the neighbour's inner edge.
   */
  ramps: number[][]
  /** The middle and both sides of the current slide. */
  current: number[][]
  mask: string
}

async function show(width: number) {
  await browser.session.send('Emulation.setDeviceMetricsOverride', {
    width,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false
  })
  await browser.session.navigate(browser.origin)
  await waitForFixture(
    'weekly rituals',
    () =>
      browser.evaluate<boolean>(
        `(() => {
          const visible = [...document.querySelectorAll('img')].filter((image) => {
            const box = image.getBoundingClientRect()
            return box.right > 0 && box.left < innerWidth
          })
          return visible.length > 0 && visible.every((image) => image.complete && image.naturalWidth > 0)
        })()`
      ),
    Boolean,
    () => browser.evaluate('new Promise((resolve) => requestAnimationFrame(() => resolve(null)))'),
    () => browser.session.runtimeErrors
  )
}

const distance = (a: number[], b: number[]) =>
  Math.max(...a.map((value, i) => Math.abs(value - b[i]!)))

/** Samples the screenshot across each neighbour, where a hard cut would show, and the current slide. */
async function sample(): Promise<Sample> {
  const geometry = await browser.evaluate<{
    middle: number
    current: number[]
    ramps: number[][]
    mask: string
  }>(`(() => {
    const current = document.querySelector('[aria-roledescription="slide"]')
    const track = current.parentElement
    const c = current.closest('[aria-roledescription="carousel"]').getBoundingClientRect()
    const s = current.getBoundingClientRect()
    const left = Math.ceil(c.left), right = Math.floor(Math.min(c.right, innerWidth)) - 1
    return {
      middle: Math.round(s.top + s.height / 2),
      current: [Math.ceil(s.left) + 2, Math.round(s.left + s.width / 2), Math.floor(s.right) - 3],
      ramps: [...track.children]
        .filter((slide) => slide !== current && Number(getComputedStyle(slide).opacity) > 0)
        .map((slide) => slide.getBoundingClientRect())
        .filter((box) => box.right > left && box.left < right)
        .map((box) => {
          const [edge, inner] = box.left > s.left ? [right, Math.ceil(box.left) + 2] : [left, Math.floor(box.right) - 3]
          return [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(edge + (inner - edge) * f))
        }),
      mask: getComputedStyle(track.parentElement).maskImage
    }
  })()`)
  const xs = [...geometry.current, ...geometry.ramps.flat()]
  const points = JSON.stringify(xs.map((x) => [x, geometry.middle]))
  const pixels = async () => {
    const png = (await browser.session.send('Page.captureScreenshot', { format: 'png' })) as {
      data: string
    }
    return browser.evaluate<number[][]>(
      `(async()=>{const image=new Image();image.src='data:image/png;base64,${png.data}';await image.decode();const canvas=document.createElement('canvas');canvas.width=image.width;canvas.height=image.height;const ctx=canvas.getContext('2d');ctx.drawImage(image,0,0);return ${points}.map(([x,y])=>Array.from(ctx.getImageData(x,y,1,1).data.slice(0,3)))})()`
    )
  }
  const shown = await pixels()
  await browser.evaluate(
    `document.querySelector('[aria-roledescription="slide"]').parentElement.style.visibility = 'hidden'`
  )
  const background = await pixels()
  const contrast = shown.map((pixel, i) => distance(pixel, background[i]!)).slice(3)
  return {
    ramps: geometry.ramps.map((_, n) => contrast.slice(n * 5, n * 5 + 5)),
    current: shown.slice(0, 3),
    mask: geometry.mask
  }
}

beforeEach(async () => {
  // No autoplay: the slides stay where the screenshot measures them.
  await browser.session.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }]
  })
})

describe('when the side rituals peek past the edges of the Weekly Rituals carousel', () => {
  it.each([600, 768, 991, 1440, 2400])(
    'should fade each one in steadily from the carousel edge to its inner edge at %ipx, with the current ritual whole',
    async (width) => {
      await show(width)
      const { ramps, current, mask } = await sample()
      expect(ramps).toHaveLength(2)
      for (const ramp of ramps) {
        // At the carousel's edge the neighbour is gone; next to the current slide it keeps most of its 70%.
        expect(ramp[0]).toBeLessThanOrEqual(6)
        expect(ramp[4]).toBeGreaterThan(80)
        // In between it rises at every step, half-way at about half: a fade, not a cut one pixel in.
        ramp.slice(1).forEach((value, i) => expect(value).toBeGreaterThan(ramp[i]!))
        expect(ramp[2]! / ramp[4]!).toBeGreaterThan(0.25)
        expect(ramp[2]! / ramp[4]!).toBeLessThan(0.75)
      }
      expect(mask).toContain('linear-gradient')
      expect(current).toEqual([
        [255, 255, 255],
        [255, 255, 255],
        [255, 255, 255]
      ])
    }
  )
})

describe('when no ritual peeks past the edges of the Weekly Rituals carousel', () => {
  it('should not fade the carousel at 390px', async () => {
    await show(390)
    const { ramps, current, mask } = await sample()
    expect(mask).toBe('none')
    expect(ramps).toEqual([])
    expect(current).toEqual([
      [255, 255, 255],
      [255, 255, 255],
      [255, 255, 255]
    ])
  })
})
