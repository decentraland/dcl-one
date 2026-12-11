// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest'
import { productionBrowser } from './production-browser.helpers'

const browser = productionBrowser('test/consumer/events-rail-browser.tsx')

type Arrow = 'Show previous live events' | 'Show next live events'

/** Whether the pointer at the centre of the arrow hits the arrow itself, and where that centre is. */
const arrow = (name: Arrow) =>
  browser.evaluate<{ x: number; y: number; hitsArrow: boolean }>(`(async()=>{
    let button
    for (let n = 0; n < 100 && !(button = document.querySelector('button[aria-label="${name}"]')); n++)
      await new Promise((r) => setTimeout(r, 20))
    const r = button.getBoundingClientRect()
    const x = r.x + r.width / 2, y = r.y + r.height / 2
    return { x, y, hitsArrow: button.contains(document.elementFromPoint(x, y)) }
  })()`)

const currentPage = () =>
  browser.evaluate<
    string | null
  >(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() =>
    resolve(document.querySelector('[aria-current="true"]')?.getAttribute('aria-label') ?? null))))`)

const click = async ({ x, y }: { x: number; y: number }) => {
  for (const type of ['mousePressed', 'mouseReleased'] as const)
    await browser.session.send('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      button: 'left',
      clickCount: 1
    })
}

beforeEach(async () => {
  await browser.session.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }]
  })
  await browser.session.navigate(browser.origin)
})

describe('when the Live Now rail overlays its arrows on the cards', () => {
  it('should let the pointer press the next and then the previous arrow above the cards', async () => {
    const next = await arrow('Show next live events')
    expect(next.hitsArrow).toBe(true)
    await click(next)
    expect(await currentPage()).toBe('Page 2 of 2')
    const previous = await arrow('Show previous live events')
    expect(previous.hitsArrow).toBe(true)
    await click(previous)
    expect(await currentPage()).toBe('Page 1 of 2')
  })
})

describe.each([390, 1440])('when Live Now initially loads at %i pixels', (width) => {
  it.each([false, true])('keeps Upcoming in place when fallback is %s', async (fallback) => {
    await browser.session.send('Emulation.setDeviceMetricsOverride', {
      width,
      height: 900,
      deviceScaleFactor: 1,
      mobile: width < 768
    })
    await browser.session.navigate(
      new URL(fallback ? '?loading&fallback' : '?loading', browser.origin).href
    )
    await expect
      .poll(() =>
        browser.evaluate<boolean>(`!!document.querySelector('section[aria-busy="true"]')`)
      )
      .toBe(true)
    const initial = await browser.evaluate<number>(`(async () => {
      await document.fonts.ready
      return document.getElementById('upcoming').getBoundingClientRect().top
    })()`)
    const result = await browser.evaluate<{ y: number; count: number }>(`(async () => {
      document.querySelector('main > button').click()
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      return { y: document.getElementById('upcoming').getBoundingClientRect().top, count: document.querySelectorAll('article').length }
    })()`)
    expect(result.count).toBe(fallback ? 1 : 8)
    expect(Math.abs(result.y - initial)).toBeLessThan(1)
  })
})
