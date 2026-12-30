import { afterEach, describe, expect, it } from 'vitest'
import { productionBrowser } from './production-browser.helpers'

const browser = productionBrowser('test/consumer/sites-footer.tsx')

afterEach(async () => {
  await browser.session.send('Emulation.clearDeviceMetricsOverride')
  expect(browser.session.runtimeErrors).toEqual([])
})

describe('when the Sites footer switches between accordion and columns', () => {
  it.each([
    [990, 16, true],
    [991, 32, false],
    [1920, 64, false]
  ] as const)('aligns the logo and switches links at %i px', async (width, left, accordion) => {
    await browser.session.send('Emulation.setDeviceMetricsOverride', {
      width,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false
    })
    await browser.session.navigate(browser.origin)
    const measured = await browser.evaluate(`(async () => {
      for (let i = 0; i < 120 && !document.querySelector('footer img'); i++)
        await new Promise(resolve => requestAnimationFrame(resolve))
      const logo = document.querySelector('footer img')
      await logo.decode()
      const box = logo.getBoundingClientRect()
      const desktopDownload = Array.from(document.querySelectorAll('footer a[href="/download"]'))
        .find(link => !link.closest('[role="region"]'))
      return {
        desktopLink: desktopDownload.checkVisibility(),
        left: box.left - logo.closest('footer').getBoundingClientRect().left,
        fits: box.width * logo.naturalHeight === box.height * logo.naturalWidth,
        accordion: document.querySelector('footer button[aria-expanded][aria-controls]').checkVisibility()
      }
    })()`)
    expect(measured).toEqual({ left, fits: true, accordion, desktopLink: !accordion })
  })
})
