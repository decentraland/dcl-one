// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { productionBrowser } from './production-browser.helpers'

const browser = productionBrowser('test/consumer/modal-nested-portal.tsx')

async function clickControl(label: string) {
  const point = await browser.evaluate<{ x: number; y: number; hit: boolean }>(`(async () => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const label = ${JSON.stringify(label)};
    for (let i = 0; i < 60; i++) {
      const control = [...document.querySelectorAll('button,[role=menuitem],[role=option]')]
        .find(node => node.textContent.trim() === label || node.getAttribute('aria-label') === label || document.getElementById(node.getAttribute('aria-labelledby'))?.textContent.trim() === label);
      if (control) {
        const { left, top, width, height } = control.getBoundingClientRect();
        const x = left + width / 2;
        const y = top + height / 2;
        if (control.contains(document.elementFromPoint(x, y))) return { x, y, hit: true };
      }
      await frame();
    }
    return { x: 0, y: 0, hit: false };
  })()`)
  expect(point.hit).toBe(true)
  const { x, y } = point
  await browser.session.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button: 'left',
    clickCount: 1
  })
  await browser.session.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button: 'left',
    clickCount: 1
  })
}

async function escape() {
  const key = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }
  await browser.session.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key })
  await browser.session.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
}

describe('when opening an overlay inside a native modal', () => {
  it.each(['tooltip', 'menu', 'kebab', 'dropdown'])(
    'should receive pointer clicks in the %s',
    async (kind) => {
      await browser.session.navigate(browser.origin + '?kind=' + kind)
      await clickControl('Open overlay')
      await clickControl('Select')
      expect(await browser.evaluate('document.querySelector("output").value')).toBe('Selected')
    }
  )

  it.each(['tooltip', 'menu', 'kebab', 'dropdown'])(
    'should close the %s before the dialog on Escape',
    async (kind) => {
      await browser.session.navigate(browser.origin + '?kind=' + kind)
      await clickControl('Open overlay')
      expect(await browser.evaluate('document.querySelector("dialog:modal") !== null')).toBe(true)
      await escape()
      expect(
        await browser.evaluate(
          `[...document.querySelectorAll('button,[role=menuitem],[role=option]')].some(node => node.textContent.trim() === 'Select' && !node.closest('[hidden]'))`
        )
      ).toBe(false)
      expect(await browser.evaluate('document.querySelector("dialog:modal") !== null')).toBe(true)
      await escape()
      expect(await browser.evaluate('document.querySelector("dialog:modal") !== null')).toBe(false)
    }
  )
})

describe('when opening a portaled overlay outside a modal', () => {
  it.each(['tooltip', 'menu'])('should retain the body portal for the %s', async (kind) => {
    await browser.session.navigate(browser.origin + '?outside&kind=' + kind)
    await clickControl('Open overlay')
    expect(
      await browser.evaluate(
        `[...document.body.children].some(node => node.id !== 'root' && node.textContent.includes('Select'))`
      )
    ).toBe(true)
  })
})
