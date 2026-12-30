// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { waitForFixture } from './fixture-state.helpers'
import { productionBrowser } from './production-browser.helpers'

const b = productionBrowser('test/consumer/shop-card-price-row.tsx')

type Card = {
  top: number
  bottom: number
  middle: number
  tags: { bottom: number; middle: number }
  right: number
  edge: number
}

async function open(width: number) {
  await b.session.send('Emulation.setDeviceMetricsOverride', {
    width,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false
  })
  await b.session.navigate(b.origin)
  await waitForFixture(
    'Shop card price row',
    () =>
      b.evaluate<boolean>(
        `document.querySelectorAll('[data-testid="card-price"]').length === 5 && document.fonts.status === 'loaded'`
      ),
    Boolean,
    () => b.evaluate('new Promise(resolve => requestAnimationFrame(() => resolve(null)))'),
    () => b.session.runtimeErrors
  )
}

const row = (id: string) =>
  b.evaluate<Card[]>(
    `Array.from(document.querySelectorAll('[data-row="${id}"] [data-testid="card"]'), (card) => {
      const price = card.querySelector('[data-testid="card-price"]').getBoundingClientRect()
      const tags = [...card.querySelectorAll('span')].find((e) => e.textContent === 'Legendary').getBoundingClientRect()
      const middle = (box) => (box.top + box.bottom) / 2
      return { top: price.top, bottom: price.bottom, middle: middle(price), right: price.right, tags: { bottom: tags.bottom, middle: middle(tags) }, edge: card.getBoundingClientRect().right }
    })`
  )

describe('when a row of cards puts its prices at the bottom', () => {
  afterEach(() => b.session.send('Emulation.clearDeviceMetricsOverride'))

  it('should centre the price on the tags while it fits beside them', async () => {
    await open(1440)
    for (const { middle, tags } of await row('wide')) expect(middle).toBeCloseTo(tags.middle, 0)
  })

  it('should leave 4px at least between the tags and the price before the price goes under them', async () => {
    await open(1440)
    const long = `document.querySelectorAll('[data-row="wide"] [data-testid="card"]')[1]`
    await b.evaluate(
      `(() => {
        const card = ${long}, price = card.querySelector('[data-testid="card-price"]').parentElement, tags = price.parentElement.firstElementChild
        const around = card.getBoundingClientRect().width - price.parentElement.getBoundingClientRect().width
        const width = around + tags.getBoundingClientRect().width + price.getBoundingClientRect().width + 4.5
        card.closest('[data-row]').style.gridTemplateColumns = 'repeat(2, ' + width + 'px)'
      })()`
    )
    const [, tight] = await row('wide')
    expect(tight!.middle).toBeCloseTo(tight!.tags.middle, 0)
  })

  it('should keep the tags and the prices of a row on their own lines when one price goes under its tags', async () => {
    await open(1440)
    // At this width a short price fits beside the tags, and a long one doesn't.
    const [alone] = await row('short')
    expect(alone!.top).toBeLessThan(alone!.tags.bottom)
    const [short, long] = await row('narrow')
    expect(long!.top).toBeGreaterThanOrEqual(long!.tags.bottom)
    expect(short!.bottom).toBeCloseTo(long!.bottom, 0)
    expect(short!.tags.bottom).toBeCloseTo(long!.tags.bottom, 0)
    for (const { right, edge } of [short!, long!]) expect(right).toBeLessThanOrEqual(edge)
    expect(b.session.runtimeErrors).toEqual([])
  })
})
