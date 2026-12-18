// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { productionBrowser } from './production-browser.helpers'

const browser = productionBrowser('apps/hud/test/browser/event-detail.tsx')

type Geometry = {
  dialog: { left: number; right: number; width: number }
  cover: { left: number; right: number }
  thumb: { visibility: string; width: number }
}

// The HUD opens the shared EventDetailPanel in its popup; these check the panel as the HUD frames it.
const ready = `for (let n = 0; n < 150 && !document.querySelector('[role=dialog] [data-tone=outline][data-scrolls]'); n++) await new Promise((r) => setTimeout(r, 20))`

describe('when the HUD event detail scrolls a description taller than the panel', () => {
  it('should frame the panel at the design width, draw the cover edge to edge and show its thumb', async () => {
    await browser.session.navigate(browser.origin)
    const geometry = await browser.evaluate<Geometry>(`(async()=>{
      ${ready}
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      const dialog = document.querySelector('[role=dialog]')
      const cover = dialog.querySelector('img')
      const pill = dialog.querySelector('[data-tone=outline] > span')
      const d = dialog.getBoundingClientRect(), c = cover.getBoundingClientRect()
      return {
        dialog: { left: d.left, right: d.right, width: d.width },
        cover: { left: c.left, right: c.right },
        thumb: { visibility: getComputedStyle(pill).visibility, width: pill.offsetWidth }
      }
    })()`)
    expect(geometry.dialog.width).toBeGreaterThan(0)
    expect(geometry.dialog.width).toBeLessThanOrEqual(880)
    expect(geometry.thumb.visibility).toBe('visible')
    expect(geometry.thumb.width).toBeGreaterThan(0)
    expect(geometry.cover.left).toBeCloseTo(geometry.dialog.left, 1)
    expect(geometry.cover.right).toBeCloseTo(geometry.dialog.right, 1)
  })

  it('should end the scroll with the place row and its Jump in inside the panel', async () => {
    await browser.session.navigate(browser.origin)
    const end = await browser.evaluate<{
      overflows: boolean
      jumpBottom: number
      scrollerBottom: number
    }>(`(async()=>{
      ${ready}
      const jump = document.querySelector('[role=dialog] [aria-describedby]')
      const scroller = jump.closest('[tabindex="0"]')
      const overflows = scroller.scrollHeight > scroller.clientHeight
      // Late layout (images, fonts) can grow the content after the first jump, so keep it pinned to the end.
      for (let n = 0; n < 10; n++) {
        scroller.scrollTop = scroller.scrollHeight
        await new Promise((r) => requestAnimationFrame(r))
      }
      return { overflows, jumpBottom: jump.getBoundingClientRect().bottom, scrollerBottom: scroller.getBoundingClientRect().bottom }
    })()`)
    expect(end.overflows).toBe(true)
    expect(end.jumpBottom).toBeLessThanOrEqual(end.scrollerBottom)
  })
})
