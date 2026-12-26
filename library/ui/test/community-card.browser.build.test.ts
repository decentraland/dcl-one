import { describe, expect, it } from 'vitest'
import { productionBrowser } from './production-browser.helpers'

const browser = productionBrowser('test/consumer/community-card-browser.tsx')
const TEST_TIMEOUT = 15_000

const dimensions = () =>
  browser.evaluate<{ height: number; cover: number; description: number }>(`(() => {
    const card = document.querySelector('article')
    return {
      height: card.getBoundingClientRect().height,
      cover: card.firstElementChild.getBoundingClientRect().height,
      description: card.querySelector('p[class*="descriptionText"]').parentElement.getBoundingClientRect().height
    }
  })()`)

async function loadCard(query = '') {
  await browser.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 })
  await browser.session.navigate(new URL(query || '/', browser.origin).href, 10_000)
  await browser.evaluate(`(async () => {
    for (let i = 0; i < 120 && !document.querySelector('article, [role="progressbar"]'); i++)
      await new Promise(resolve => requestAnimationFrame(resolve))
    if (!document.querySelector('article, [role="progressbar"]')) throw new Error('CommunityCard fixture did not render')
    await document.fonts.ready
  })()`)
}

describe('when a 280px community card opens its description', () => {
  it.each([
    ['', 155],
    ['?private', 123],
    ['?private&sent', 155]
  ])(
    'should preserve its height in state %s while the cover changes to %i px',
    async (query, expected) => {
      await loadCard(query)
      const rest = await dimensions()
      await browser.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 60, y: 60 })
      await browser.evaluate(`(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        await Promise.all(document.querySelector('article')
          .getAnimations({ subtree: true }).map(animation => animation.finished))
      })()`)
      const hover = await dimensions()
      expect(rest.cover).toBe(200)
      expect(hover.cover).toBe(expected)
      expect(hover.description).toBe(200 - expected)
      expect(hover.height).toBe(rest.height)
    },
    TEST_TIMEOUT
  )

  it(
    'should route a cover click to Open and an action click only to Join',
    async () => {
      await loadCard()
      const actionOwnsPoint = await browser.evaluate<boolean>(`(() => {
      const action = Array.from(document.querySelectorAll('button')).find(node => node.textContent.trim() === 'Join')
      const box = action.getBoundingClientRect()
      const target = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
      target.click()
      return target.closest('button') === action && document.querySelector('output').value === 'Acted'
    })()`)
      expect(actionOwnsPoint).toBe(true)
      const coverOpens = await browser.evaluate<boolean>(`(() => {
      document.elementFromPoint(60, 60).click()
      return document.querySelector('output').value === 'Opened'
    })()`)
      expect(coverOpens).toBe(true)
    },
    TEST_TIMEOUT
  )
})

describe('when Sites shows a community on a profile', () => {
  it.each([
    { width: 1440, mobile: false, joined: false, label: 'View' },
    { width: 390, mobile: true, joined: true, label: 'Joined' }
  ])(
    'should give $label the whole row below a wide cover at $width px',
    async ({ width, mobile, joined, label }) => {
      await browser.session.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 900,
        deviceScaleFactor: 1,
        mobile
      })
      await browser.session.send('Emulation.setTouchEmulationEnabled', { enabled: mobile })
      await loadCard(joined ? '?sites&joined' : '?sites')
      const card = await browser.evaluate<{
        height: number
        label: string
        fullWidth: boolean
        ratio: number
        buttons: number
      }>(`(() => {
        const article = document.querySelector('article')
        const primary = article.querySelector('span[class*="cta"]')
        const cover = article.querySelector('[class*="media"]').getBoundingClientRect()
        return {
          height: primary.getBoundingClientRect().height,
          label: primary.textContent.trim(),
          fullWidth: primary.offsetWidth === primary.parentElement.offsetWidth,
          ratio: cover.width / cover.height,
          buttons: article.querySelectorAll('button').length
        }
      })()`)
      expect(card).toMatchObject({ height: 40, label, fullWidth: true, buttons: 0 })
      expect(card.ratio).toBeCloseTo(16 / 9, 2)
    },
    TEST_TIMEOUT
  )
})

describe('when profile communities load', () => {
  it.each(['?sites', '?sites&phone'])(
    'reserves six cards at the loaded height for %s',
    async (query) => {
      await loadCard(query + '&loading')
      const heights = await browser.evaluate<number[]>(
        `Array.from(document.querySelectorAll('[role="progressbar"]'), node => node.getBoundingClientRect().height)`
      )
      await loadCard(query)
      const height = await browser.evaluate<number>(
        "document.querySelector('article').getBoundingClientRect().height"
      )
      expect(heights).toEqual(Array(6).fill(height))
    },
    TEST_TIMEOUT
  )
})
