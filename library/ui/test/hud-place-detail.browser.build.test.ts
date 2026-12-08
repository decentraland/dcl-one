// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { productionBrowser } from './production-browser.helpers'

const browser = productionBrowser('apps/hud/test/browser/place-detail.tsx')

describe('when the HUD place detail scrolls a description taller than its body', () => {
  it('should end the scroll with the last row above the bottom fade', async () => {
    await browser.session.navigate(browser.origin)
    const end = await browser.evaluate<{ lastBottom: number; fadeTop: number }>(`(async()=>{
      for (let n = 0; n < 150 && !document.querySelector('[role=dialog] [data-tone=dark][data-scrolls]'); n++) await new Promise((r) => setTimeout(r, 20))
      const scroller = document.querySelector('[role=dialog] [tabindex="0"]')
      scroller.scrollTop = scroller.scrollHeight
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      const fade = Number(/calc\\(100% - (\\d+(?:\\.\\d+)?)px\\)/.exec(getComputedStyle(scroller).maskImage)[1])
      const k = scroller.getBoundingClientRect().height / scroller.offsetHeight
      return { lastBottom: scroller.lastElementChild.getBoundingClientRect().bottom, fadeTop: scroller.getBoundingClientRect().bottom - fade * k }
    })()`)
    expect(end.lastBottom).toBeLessThanOrEqual(end.fadeTop + 1) // offsetHeight rounds to whole pixels
  })
})
