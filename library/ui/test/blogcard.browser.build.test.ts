// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { productionBrowser } from './production-browser.helpers'

const browser = productionBrowser('test/consumer/blogcard-browser.tsx')

type Box = { width: number; height: number; titleLines: number }

async function boxes(width: number, standard: number, related: number, title?: string) {
  await browser.session.send('Emulation.setDeviceMetricsOverride', {
    width,
    height: 900,
    deviceScaleFactor: 1,
    mobile: width < 768
  })
  const url = new URL(browser.origin)
  url.searchParams.set('standard', String(standard))
  url.searchParams.set('related', String(related))
  if (title) url.searchParams.set('title', title)
  await browser.session.navigate(url.href)
  return browser.evaluate<Record<string, Box>>(`(async () => {
    for (let n = 0; n < 100 && !document.querySelector('#related-loading article'); n++) await new Promise((r) => setTimeout(r, 20))
    await document.fonts.ready
    const out = {}
    for (const id of ['standard-loaded', 'standard-loading', 'related-loaded', 'related-loading']) {
      const card = document.querySelector('#' + id + ' article')
      const box = card.getBoundingClientRect()
      const heading = card.querySelector('h3')
      out[id] = {
        width: box.width,
        height: box.height,
        titleLines: Math.round(heading.getBoundingClientRect().height / parseFloat(getComputedStyle(heading).lineHeight))
      }
    }
    return out
  })()`)
}

describe('when a BlogCard loads', () => {
  // The column widths the gallery's Blog grids give each variant at that viewport (measured on the BlogCard page).
  it.each([
    [390, 324, 324],
    [768, 332, 332],
    [1440, 421, 377]
  ])(
    'should keep the size of a loaded card with a two-line title and a 24px category at %ipx, in both variants',
    async (width, standard, related) => {
      const cards = await boxes(width, standard, related)
      // The loaded cards carry the content the skeleton is sized for.
      expect(cards['standard-loaded']!.titleLines).toBe(2)
      expect(cards['related-loaded']!.titleLines).toBe(2)
      for (const variant of ['standard', 'related']) {
        const loaded = cards[`${variant}-loaded`]!
        const loading = cards[`${variant}-loading`]!
        expect(loading.width).toBeCloseTo(loaded.width, 1)
        expect(loading.height).toBeCloseTo(loaded.height, 1)
      }
    }
  )
})

describe('when a phone card has a long title', () => {
  it.each([390, 767])(
    'should show the full standard title at 20/25 semibold at %ipx',
    async (width) => {
      const title = 'A very long article title about games and wearables in Decentraland '
        .repeat(4)
        .trim()
      const cards = await boxes(width, 324, 324, title)
      const actual = await browser.evaluate<{
        text: string
        size: string
        leading: string
        weight: string
        clipped: boolean
      }>(`(() => {
        const heading = document.querySelector('#standard-loaded h3')
        const style = getComputedStyle(heading)
        return {
          text: heading.textContent,
          size: style.fontSize,
          leading: style.lineHeight,
          weight: style.fontWeight,
          clipped: heading.scrollHeight > heading.clientHeight || heading.scrollWidth > heading.clientWidth
        }
      })()`)
      expect(cards['standard-loaded']!.titleLines).toBeGreaterThan(3)
      expect(actual).toEqual({
        text: title,
        size: '20px',
        leading: '25px',
        weight: '600',
        clipped: false
      })
    }
  )
})
