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
    for (let i = 0; i < 120 && !document.querySelector('article'); i++)
      await new Promise(resolve => requestAnimationFrame(resolve))
    if (!document.querySelector('article')) throw new Error('CommunityCard fixture did not render')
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
