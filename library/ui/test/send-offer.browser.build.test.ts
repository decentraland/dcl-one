// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { productionBrowser } from './production-browser.helpers'

const browser = productionBrowser('test/consumer/send-offer-browser.tsx')

describe('when the offer dialog has no amount yet', () => {
  it.each([1440, 390])('should end its form with the fields at %ipx', async (width) => {
    await browser.session.send('Emulation.setDeviceMetricsOverride', {
      width,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false
    })
    await browser.session.navigate(browser.origin)
    const under = await browser.evaluate<number>(`(async () => {
      for (let i = 0; i < 120 && !document.querySelector('dialog[open] form'); i++) await new Promise((resolve) => requestAnimationFrame(resolve))
      const form = document.querySelector('dialog form')
      const fields = form.querySelector('input[type="date"]').closest('form > div')
      return Math.round(form.getBoundingClientRect().bottom - fields.getBoundingClientRect().bottom)
    })()`)
    expect(under).toBe(0)
  })
})
