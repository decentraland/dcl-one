// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { productionBrowser } from './production-browser.helpers'

const browser = productionBrowser('test/consumer/toggle-icon-text-button.tsx')

const outline = (pressed: boolean) =>
  browser.evaluate<{ focused: boolean; offset: number; width: number }>(`(() => {
    const button = document.querySelector('button[aria-pressed="${pressed}"]')
    const style = getComputedStyle(button)
    return {
      focused: button.matches(':focus-visible'),
      offset: Number.parseFloat(style.outlineOffset),
      width: Number.parseFloat(style.outlineWidth)
    }
  })()`)

async function tab() {
  for (const type of ['keyDown', 'keyUp'] as const) {
    await browser.session.send('Input.dispatchKeyEvent', {
      type,
      key: 'Tab',
      code: 'Tab',
      windowsVirtualKeyCode: 9
    })
  }
}

describe('when forced colors are active', () => {
  it('should show keyboard focus outside the selected and unselected buttons', async () => {
    const errorStart = browser.session.runtimeErrors.length
    await browser.session.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'forced-colors', value: 'active' }]
    })
    try {
      await browser.session.navigate(browser.origin)
      await browser.session.send('Page.bringToFront')
      expect(await outline(true)).toEqual({ focused: false, offset: -3, width: 2 })
      await tab()
      expect(await outline(true)).toEqual({ focused: true, offset: 2, width: 2 })
      await tab()
      expect(await outline(false)).toEqual({ focused: true, offset: 2, width: 2 })
      expect(await outline(true)).toEqual({ focused: false, offset: -3, width: 2 })
      expect(browser.session.runtimeErrors.slice(errorStart)).toEqual([])
    } finally {
      await browser.session.send('Emulation.setEmulatedMedia', { features: [] })
    }
  })
})
