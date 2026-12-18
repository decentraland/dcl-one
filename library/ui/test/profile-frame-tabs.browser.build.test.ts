// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { productionBrowser } from './production-browser.helpers'

const browser = productionBrowser('test/consumer/profile-frame-tabs.tsx')

type Bar = {
  page: number
  viewport: number
  tab: [number, number]
  bar: [number, number]
  slider: [number, number]
}

describe("when the owner's six profile tabs are wider than the bar", () => {
  it.each([768, 900, 1024])(
    'should keep the page inside %ipx and every tab reachable',
    async (width) => {
      await browser.session.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 700,
        deviceScaleFactor: 1,
        mobile: false
      })
      await browser.session.navigate(browser.origin)

      const select = (index: number) =>
        browser.evaluate<Bar>(`(async () => {
      const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      for (let i = 0; i < 120 && !document.querySelector('[role="tablist"] [role="presentation"]'); i++) await settle();
      const bar = document.querySelector('[role="tablist"]');
      const tab = bar.querySelectorAll('[role="tab"]')[${index}];
      tab.click();
      // The indicator's move ends after 240ms.
      await new Promise(resolve => setTimeout(resolve, 400));
      await settle();
      const box = (element) => { const r = element.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right)]; };
      return {
        page: document.documentElement.scrollWidth,
        viewport: document.documentElement.clientWidth,
        tab: box(tab),
        bar: box(bar),
        slider: box(bar.querySelector('[role="presentation"]'))
      };
    })()`)

      const last = await select(5)
      expect(last.page).toBeLessThanOrEqual(last.viewport)
      expect(last.tab[0]).toBeGreaterThanOrEqual(last.bar[0])
      expect(last.tab[1]).toBeLessThanOrEqual(last.bar[1])
      expect(last.slider).toEqual(last.tab)

      const first = await select(0)
      expect(first.page).toBeLessThanOrEqual(first.viewport)
      expect(first.tab[0]).toBeGreaterThanOrEqual(first.bar[0])
      expect(first.slider).toEqual(first.tab)
    }
  )
})
