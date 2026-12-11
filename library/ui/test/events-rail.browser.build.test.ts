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
