// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { productionBrowser } from './production-browser.helpers'

const browser = productionBrowser('test/consumer/profile-friends-dialog.tsx')

it('fills the 24px picture with the wallet pattern on the mutual friends button', async () => {
  await browser.session.navigate(browser.origin + '?mutual')
  const size = await browser.evaluate<number[]>(`(async () => {
    for (let i = 0; i < 120 && !document.querySelector('main button'); i++) await new Promise(requestAnimationFrame);
    const pattern = document.querySelector('main button [data-fallback="blockie"]');
    const svg = pattern?.querySelector('svg');
    if (!svg) return [];
    const picture = svg.getBoundingClientRect();
    const {width, height} = pattern.getBoundingClientRect();
    return [width, height, picture.width, picture.height];
  })()`)
  expect(size).toEqual([28, 28, 24, 24])
})

describe('when loading more Profile friends on scroll fails', () => {
  it.each([
    { width: 1440, height: 631, mutual: true },
    { width: 390, height: 604, mutual: false }
  ])(
    'should keep the title, Close and Try again visible at $width by $height',
    async ({ width, height, mutual }) => {
      await browser.session.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: width < 600
      })
      await browser.session.navigate(browser.origin + (mutual ? '?mutual' : ''))

      const geometry = await browser.evaluate<{
        outerScroll: number
        innerScroll: number
        titleShift: number
        closeShift: number
        fadeBottom: string
        initialColor: string
        retryClipped: boolean
        rowsAfterRetry: number
      }>(`(async () => {
      const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      for (let i = 0; i < 120 && !document.querySelector('main button'); i++) await settle();
      document.querySelector('main button').click();
      await settle();
      for (let i = 0; i < 120 && !document.querySelector('dialog[open] ul'); i++) await settle();
      const dialog = document.querySelector('dialog[open]');
      if (!dialog?.querySelector('ul')) throw new Error('Friends list did not open');
      const button = (text) => [...dialog.querySelectorAll('button')].find(button => button.textContent.trim() === text);
      const list = dialog.querySelector('ul');
      // Keep the end visible even when a page arrives before the next intersection sample.
      const scrollToEnd = () => { list.scrollTop = list.scrollHeight; };
      const follow = new MutationObserver(scrollToEnd);
      follow.observe(list, { childList: true });
      scrollToEnd();
      try {
        for (let i = 0; i < 120 && !button('Try again'); i++) await settle();
      } finally {
        follow.disconnect();
      }

      const title = dialog.querySelector('h2');
      const close = dialog.querySelector('button[aria-label="Close"]');
      const retry = button('Try again');
      if (!retry) throw new Error('Missing retry after scrolling through ' + list.querySelectorAll('li a').length + ' friends');
      const initialTitleTop = title.getBoundingClientRect().top;
      const initialCloseTop = close.getBoundingClientRect().top;
      const retryBox = retry.getBoundingClientRect();
      const dialogBox = dialog.getBoundingClientRect();
      dialog.scrollTop = 100;
      list.scrollTop = 100;
      await settle();
      const area = dialog.querySelector('[data-more-below]');

      const result = {
        outerScroll: dialog.scrollTop,
        innerScroll: list.scrollTop,
        titleShift: title.getBoundingClientRect().top - initialTitleTop,
        closeShift: close.getBoundingClientRect().top - initialCloseTop,
        fadeBottom: getComputedStyle(area, '::after').bottom,
        initialColor: getComputedStyle(list.querySelector('[data-initial-tone="dark"] [aria-hidden="true"]')).color,
        retryClipped: retryBox.bottom > Math.min(dialogBox.bottom, innerHeight)
      };
      retry.click();
      await settle();
      return {...result, rowsAfterRetry: list.querySelectorAll('li').length};
    })()`)

      expect(geometry).toMatchObject({
        outerScroll: 0,
        titleShift: 0,
        closeShift: 0,
        fadeBottom: '0px',
        initialColor: 'rgb(0, 0, 0)',
        retryClipped: false,
        rowsAfterRetry: 41
      })
      expect(geometry.innerScroll).toBeGreaterThan(0)
    }
  )
})

describe('when the viewport is shorter than the friends dialog', () => {
  it('fits two rows and allows scrolling the list', async () => {
    await browser.session.send('Emulation.setDeviceMetricsOverride', {
      width: 844,
      height: 300,
      deviceScaleFactor: 1,
      mobile: false
    })
    await browser.session.navigate(browser.origin)
    const layout = await browser.evaluate<{
      height: number
      twoRows: number
      scrolled: boolean
      fadeBottom: string
    }>(`(async () => {
      const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      for (let i = 0; i < 120 && !document.querySelector('main button'); i++) await settle();
      document.querySelector('main button').click();
      await settle();
      const list = document.querySelector('dialog[open] ul');
      const rows = list.querySelectorAll('li');
      const twoRows = rows[1].getBoundingClientRect().bottom - rows[0].getBoundingClientRect().top;
      const fadeBottom = getComputedStyle(document.querySelector('[data-more-below]'), '::after').bottom;
      list.scrollTop = list.scrollHeight;
      return {height: list.clientHeight, twoRows, scrolled: list.scrollTop > 0, fadeBottom};
    })()`)
    expect(layout.twoRows).toBeGreaterThan(0)
    expect(layout.height).toBeGreaterThanOrEqual(layout.twoRows)
    expect(layout.scrolled).toBe(true)
    expect(layout.fadeBottom).toBe('-24px')
  })
})

describe('when a Profile friend row is hovered', () => {
  it('should show View profile at the row end and pass its press to the row link', async () => {
    await browser.session.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false
    })
    await browser.session.navigate(browser.origin)
    const row = await browser.evaluate<{ x: number; y: number; height: number }>(`(async () => {
      const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      for (let i = 0; i < 120 && !document.querySelector('main button'); i++) await settle();
      document.querySelector('main button').click();
      await settle();
      const box = document.querySelector('dialog[open] li').firstElementChild.getBoundingClientRect();
      return { x: box.left + box.width / 2, y: box.top + box.height / 2, height: box.height };
    })()`)
    await browser.session.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: row.x,
      y: row.y
    })

    const hovered = await browser.evaluate<{
      shown: boolean
      ctaHitsLink: boolean
      inRow: boolean
    }>(`(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const item = document.querySelector('dialog[open] li');
      const cta = [...item.querySelectorAll('button')].find(button => button.textContent.trim() === 'View profile');
      const box = cta.getBoundingClientRect();
      const rowBox = item.firstElementChild.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return {
        shown: box.width > 0 && box.height > 0,
        ctaHitsLink: hit?.closest('a') === item.querySelector('a'),
        inRow: box.right <= rowBox.right && box.top >= rowBox.top && box.bottom <= rowBox.bottom
      };
    })()`)

    expect(row.height).toBe(50)
    expect(hovered).toEqual({ shown: true, ctaHitsLink: true, inRow: true })
  })
})
