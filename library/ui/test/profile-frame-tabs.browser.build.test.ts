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

describe("when a member profile is open inside the owner's phone menu", () => {
  it("should show the member's section and move the focus with each view", async () => {
    await browser.session.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true
    })
    await browser.session.navigate(browser.origin + '?nested')

    const result = await browser.evaluate<{
      section: boolean
      back: boolean
      ownerSection: boolean
      focusInSection: string | null
      focusOnMenu: string | null
    }>(`(async () => {
      const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      for (let i = 0; i < 120 && document.querySelectorAll('[data-mobile-view]').length < 2; i++) await settle();
      const member = document.querySelectorAll('[data-mobile-view]')[1];
      const shown = (element) => Boolean(element) && element.getClientRects().length > 0;
      const row = member.querySelector('[data-menu-row="my-places"]');
      row.focus();
      row.click();
      await settle();
      const result = {
        section: shown(member.querySelector('[data-section="Member"]')),
        back: shown(member.querySelector('[data-section-row]')),
        ownerSection: shown(document.querySelector('[data-section="Owner"]')),
        focusInSection: document.activeElement?.getAttribute('aria-label')
      };
      member.querySelector('[data-section-row]').click();
      await settle();
      return { ...result, focusOnMenu: document.activeElement?.getAttribute('data-menu-row') };
    })()`)

    expect(result).toEqual({
      section: true,
      back: true,
      ownerSection: false,
      focusInSection: 'My Places, back to the profile menu',
      focusOnMenu: 'my-places'
    })
  })
})

describe('when a phone returns from a section to the menu on the page', () => {
  it('should focus the row of the section just left, though Overview is the active tab again', async () => {
    await browser.session.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true
    })
    await browser.session.navigate(browser.origin + '?page')

    const focused = await browser.evaluate<string | null>(`(async () => {
      const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      for (let i = 0; i < 120 && !document.querySelector('[data-menu-row="my-photos"]'); i++) await settle();
      const row = document.querySelector('[data-menu-row="my-photos"]');
      row.focus();
      row.click();
      await settle();
      document.querySelector('[data-section-row]').click();
      await settle();
      return document.activeElement?.getAttribute('data-menu-row');
    })()`)

    expect(focused).toBe('my-photos')
  })
})
