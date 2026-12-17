// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { productionBrowser } from './production-browser.helpers'

const browser = productionBrowser('apps/hud/test/browser/place-detail.tsx')

describe('when the HUD place detail scrolls a description taller than its body', () => {
  it('should end the scroll with the last row inside the inset panel', async () => {
    await browser.session.navigate(browser.origin)
    const end = await browser.evaluate<{
      overflows: boolean
      lastBottom: number
      panelBottom: number
    }>(`(async()=>{
      for (let n = 0; n < 150 && !document.querySelector('[role=dialog] [data-tone=outline][data-scrolls]'); n++) await new Promise((r) => setTimeout(r, 20))
      const updated = [...document.querySelectorAll('[role=dialog] h3')].find((h) => h.textContent === 'UPDATED').parentElement
      const scroller = updated.closest('[tabindex="0"]')
      if (!document.querySelector('[role=dialog] [data-tone=outline][data-scrolls]')) throw new Error('Missing detail scroll thumb')
      const overflows = scroller.scrollHeight > scroller.clientHeight
      // Late layout (images, fonts) can grow the content after the first jump, so keep it pinned to the end.
      for (let n = 0; n < 10; n++) {
        scroller.scrollTop = scroller.scrollHeight
        await new Promise((r) => requestAnimationFrame(r))
      }
      return { overflows, lastBottom: updated.getBoundingClientRect().bottom, panelBottom: scroller.getBoundingClientRect().bottom }
    })()`)
    expect(end.overflows).toBe(true)
    expect(end.lastBottom).toBeLessThanOrEqual(end.panelBottom + 1) // offsetHeight rounds to whole pixels
  })
})
