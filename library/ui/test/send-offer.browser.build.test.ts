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

describe('when an offer could not be sent, on a phone', () => {
  it('should keep Send offer whole under the reason, with what the offer takes still said', async () => {
    await browser.session.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: false
    })
    // A hash alone doesn't load the page again.
    await browser.session.navigate('about:blank')
    await browser.session.navigate(`${browser.origin}#failed`)
    const shown = await browser.evaluate<{ over: number; takes: boolean }>(`(async () => {
      for (let i = 0; i < 120 && !document.querySelector('dialog[open] [role="alert"]'); i++) await new Promise((resolve) => requestAnimationFrame(resolve))
      const dialog = document.querySelector('dialog[open]')
      const send = [...dialog.querySelectorAll('button')].find((button) => button.textContent === 'Send offer')
      return { over: Math.max(0, Math.round(send.getBoundingClientRect().bottom - Math.min(innerHeight, dialog.getBoundingClientRect().bottom))), takes: dialog.textContent.includes('will leave your account only if') }
    })()`)
    expect(shown).toEqual({ over: 0, takes: true })
  })
})
