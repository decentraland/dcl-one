// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { waitForFixture } from './fixture-state.helpers'
import { productionBrowser } from './production-browser.helpers'

const b = productionBrowser('test/consumer/date-range-dropdown-browser.tsx')

async function open(width: number, align: string) {
  await b.session.send('Emulation.setDeviceMetricsOverride', {
    width,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false
  })
  const errorStart = b.session.runtimeErrors.length
  await b.session.navigate(`${b.origin}?align=${align}`)
  await waitForFixture(
    'Date range dropdown',
    () => b.evaluate<boolean>('Boolean(document.querySelector("button[aria-expanded]"))'),
    Boolean,
    () => b.evaluate('new Promise(resolve => requestAnimationFrame(() => resolve(null)))'),
    () => b.session.runtimeErrors.slice(errorStart)
  )
  await b.evaluate('document.querySelector("button[aria-expanded]").focus()')
  await b.evaluate('document.querySelector("button[aria-expanded]").click()')
  await b.evaluate(
    'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))'
  )
  return b.evaluate<{
    left: number
    right: number
    viewport: number
    scroll: number
    focused: string | null
  }>(`
    (() => {
      const trigger = document.querySelector('button[aria-expanded]')
      const dialog = document.getElementById(trigger.getAttribute('aria-controls'))
      const box = dialog.firstElementChild.getBoundingClientRect()
      return {
        left: box.left,
        right: box.right,
        viewport: document.documentElement.clientWidth,
        scroll: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        focused: dialog.contains(document.activeElement) ? document.activeElement.getAttribute('aria-label') ?? document.activeElement.textContent : null
      }
    })()
  `)
}

describe('when the date range dropdown opens', () => {
  afterEach(async () => {
    await b.session.send('Emulation.clearDeviceMetricsOverride')
  })

  it.each([
    [390, 'start'],
    [390, 'end'],
    [1440, 'start'],
    [1440, 'center'],
    [1440, 'end']
  ])(
    'should keep the picker 16px inside the viewport at %ipx with the trigger at the %s',
    async (width, align) => {
      const picker = await open(width, align)
      expect(picker.left).toBeGreaterThanOrEqual(16)
      expect(picker.right).toBeLessThanOrEqual(picker.viewport - 16)
      expect(picker.scroll).toBe(0)
    }
  )

  it.each([
    [390, 'Last 7 days'],
    [1440, 'Monday, October 26, 2026']
  ])('should move the focus into the picker at %ipx', async (width, focused) => {
    expect((await open(width, 'end')).focused).toBe(focused)
  })
})
