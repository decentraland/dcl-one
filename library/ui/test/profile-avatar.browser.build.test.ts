// @vitest-environment node
import { beforeAll, describe, expect, it } from 'vitest'
import { productionBrowser } from './production-browser.helpers'
import { waitForFixture } from './fixture-state.helpers'

const browser = productionBrowser('test/consumer/profile-avatar.tsx')

it('should show the snapshot and hide the mounted Profile preview while loading', async () => {
  const { session, evaluate } = browser
  await session.navigate(`${browser.origin}?loading`)
  await session.send('Page.bringToFront')
  await waitForFixture(
    'Profile portrait canvas',
    () => evaluate<boolean>('document.querySelector("main canvas") !== null'),
    Boolean,
    () => evaluate('new Promise(resolve => requestAnimationFrame(() => resolve(null)))'),
    () => session.runtimeErrors
  )

  const portrait = await evaluate<{
    snapshotVisible: boolean
    previewVisibility: string
    canvasVisibility: string
  }>(`(async () => {
    const canvas = document.querySelector('main canvas')
    const preview = canvas.closest('[role="img"]')
    const snapshot = document.querySelector('main img')
    if (!preview || !snapshot) throw new Error('Expected both the preview and snapshot during loading')
    await snapshot.decode()
    const box = snapshot.getBoundingClientRect()
    return {
      snapshotVisible: box.width > 0 && box.height > 0 &&
        snapshot.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
      previewVisibility: getComputedStyle(preview).visibility,
      canvasVisibility: getComputedStyle(canvas).visibility
    }
  })()`)
  expect(portrait.snapshotVisible).toBe(true)
  expect(portrait.previewVisibility).toBe('hidden')
  expect(portrait.canvasVisibility).toBe('hidden')
  expect(session.runtimeErrors).toEqual([])
})

describe('when swiping over the ready Profile portrait on mobile', () => {
  beforeAll(async () => {
    await browser.session.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 700,
      deviceScaleFactor: 1,
      mobile: true
    })
    await browser.session.send('Emulation.setTouchEmulationEnabled', {
      enabled: true,
      maxTouchPoints: 1
    })
    await browser.session.navigate(browser.origin)
  })

  it('should let the canvas receive a drag', async () => {
    expect(
      await browser.evaluate<boolean>(`(() => {
      const canvas = document.querySelector('canvas');
      const box = canvas.getBoundingClientRect();
      return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === canvas;
    })()`)
    ).toBe(true)
  })

  it('should scroll the page', async () => {
    const start = await browser.evaluate<{ x: number; y: number; top: number }>(`(async () => {
      const frame = () => new Promise(requestAnimationFrame);
      const selector = '[role="img"][aria-hidden="false"] canvas';
      for (let i = 0; i < 120 && !document.querySelector(selector); i++) await frame();
      const box = document.querySelector(selector).getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2, top: scrollY };
    })()`)
    const point = { x: start.x, y: start.y, id: 1 }
    await browser.session.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [point]
    })
    try {
      for (const distance of [25, 50, 75, 100, 125, 150]) {
        await browser.session.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ ...point, y: point.y - distance }]
        })
      }
    } finally {
      await browser.session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    }
    const scroll = await browser.evaluate<number>(`(async () => {
      for (let i = 0; i < 50 && scrollY <= ${start.top}; i++) {
        await new Promise(requestAnimationFrame);
      }
      return scrollY;
    })()`)
    expect(scroll).toBeGreaterThan(start.top)
  })
})
