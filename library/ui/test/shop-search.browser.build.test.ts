// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { productionBrowser } from './production-browser.helpers'
import { waitForFixture } from './fixture-state.helpers'

// Figma searchbar-semi-transparent, product=web (DCL ONE Design System): the field and the panel of its open
// states, measured in the fixture at Figma's 364px width.
const browser = productionBrowser('test/consumer/shop-search.tsx')

async function open(state: 'results' | 'history' | 'not-found', width = 1440) {
  await browser.session.send('Emulation.setTouchEmulationEnabled', { enabled: false })
  await browser.session.send('Emulation.setDeviceMetricsOverride', {
    width,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false
  })
  await browser.session.navigate(`${browser.origin}?state=${state}`)
  await waitForFixture(
    `Shop search ${state}`,
    () => browser.evaluate("Boolean(document.querySelector('[data-testid=search-panel]'))"),
    Boolean,
    () => browser.evaluate('new Promise(resolve=>requestAnimationFrame(()=>resolve(null)))'),
    () => browser.session.runtimeErrors
  )
  await browser.evaluate("document.getElementById('root').style.width = '364px'")
  // The panel's entrance starts 6px higher: measure where it settles.
  await browser.evaluate(
    'Promise.all(document.getAnimations().map((animation) => animation.finished)).then(() => null)'
  )
}

describe('Shop search with only the shared foundations loaded', () => {
  it('should draw the field at lg on a desktop and at md/mobile on a phone, over the overlay panel', async () => {
    await open('not-found')
    for (const [width, touch, height] of [
      [1440, false, 42],
      [768, false, 42],
      [390, false, 40],
      [1440, true, 40]
    ] as const) {
      await browser.session.send('Emulation.setTouchEmulationEnabled', { enabled: touch })
      await browser.session.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: false
      })
      expect(
        await browser.evaluate(`(() => {
          const field = document.querySelector('[role=combobox]')
          const panel = document.querySelector('[data-testid=search-panel]')
          return [
            field.closest('form').getBoundingClientRect().height,
            getComputedStyle(field).fontSize,
            getComputedStyle(panel).backgroundColor,
            getComputedStyle(panel).color
          ]
        })()`)
      ).toEqual([height, '16px', 'rgba(38, 38, 38, 0.8)', 'rgb(252, 252, 252)'])
    }
  })

  it('should lay out results-shop: headings, 72px entries and See all under them, 704px in all', async () => {
    await open('results')
    expect(
      await browser.evaluate(`(() => {
        const form = document.querySelector('form').getBoundingClientRect()
        const panelElement = document.querySelector('[data-testid=search-panel]')
        const panel = panelElement.getBoundingClientRect()
        const style = getComputedStyle(panelElement)
        const heads = [...panelElement.querySelectorAll('[role=group] > [role=presentation]')].map((head) => {
          const s = getComputedStyle(head)
          return [head.getBoundingClientRect().height, s.paddingTop, s.paddingLeft, s.fontSize, s.fontWeight, s.textTransform, s.color]
        })
        const entries = [...panelElement.querySelectorAll('[role=option]:not([data-kind=see-all])')].map((option) => {
          const r = option.getBoundingClientRect()
          return [r.left - panel.left, r.width, r.height]
        })
        const seeAllElement = panelElement.querySelector('[data-kind=see-all]')
        const seeAll = seeAllElement.getBoundingClientRect()
        const s = getComputedStyle(seeAllElement)
        const entry = panelElement.querySelector('[role=option] > [data-product]')
        const name = entry.querySelector('[title]')
        const creator = name.nextElementSibling
        const text = name.parentElement.getBoundingClientRect()
        return {
          gap: panel.top - form.bottom,
          height: panel.height,
          panel: [style.paddingTop, style.borderRadius, style.backdropFilter, style.boxShadow],
          heads,
          entries,
          seeAll: [seeAll.height, panel.bottom - seeAll.bottom, s.color, s.fontSize, s.fontWeight, s.boxShadow],
          text: [
            text.left - entry.getBoundingClientRect().left,
            text.top - entry.getBoundingClientRect().top,
            text.height,
            getComputedStyle(entry).borderRadius,
            getComputedStyle(name).color,
            getComputedStyle(name.querySelector('strong')).color,
            getComputedStyle(creator).color
          ]
        }
      })()`)
    ).toEqual({
      gap: 10,
      height: 704,
      panel: ['8px', '12px', 'blur(12.5px)', 'rgba(0, 0, 0, 0.4) 0px 4px 8px 0px'],
      heads: [
        [34, '12px', '8px', '14px', '600', 'uppercase', 'rgb(160, 155, 168)'],
        [34, '12px', '8px', '14px', '600', 'uppercase', 'rgb(160, 155, 168)']
      ],
      entries: Array.from({ length: 8 }, () => [8, 348, 72]),
      seeAll: [
        44,
        8,
        'rgb(255, 45, 85)',
        '16px',
        '600',
        'rgba(255, 255, 255, 0.1) 0px 1px 0px 0px inset'
      ],
      text: [80, 14, 44, '8px', 'rgb(160, 155, 168)', 'rgb(252, 252, 252)', 'rgb(160, 155, 168)']
    })
  })

  // Figma item-card size=small (the thumbnail of results-asset-entry), legendary: Brand/Purple under the rarity's glow
  // from the bottom right and its Light from the top left, and a 1px inside shine of the Light drawn over the image.
  it("should draw each thumbnail as the small item-card: its rarity's glows on Brand/Purple and a 1px shine", async () => {
    await open('results')
    expect(
      await browser.evaluate(`(() => {
        const entry = document.querySelector('[data-testid=search-panel] [role=option] > [data-product]')
        const thumb = entry.querySelector('[data-rarity]')
        const r = thumb.getBoundingClientRect()
        const s = getComputedStyle(thumb)
        const shine = getComputedStyle(thumb, '::after')
        const image = thumb.querySelector('img, svg').getBoundingClientRect()
        return {
          box: [r.left - entry.getBoundingClientRect().left, r.width, r.height, s.borderRadius],
          fill: [s.backgroundColor, s.backgroundImage],
          shine: [shine.position, shine.zIndex, shine.width, shine.height, shine.borderTopWidth, shine.borderRadius, shine.backgroundImage],
          mask: [shine.maskImage, shine.maskClip, shine.maskComposite],
          imageUnderShine: image.left >= r.left && image.right <= r.right
        }
      })()`)
    ).toEqual({
      box: [8, 56, 56, '8px'],
      fill: [
        'rgb(105, 31, 169)',
        'radial-gradient(78% 78% at 8% 4%, rgb(232, 185, 255) 0%, rgba(0, 0, 0, 0) 100%), radial-gradient(100% 100% at 70% 68%, rgb(161, 75, 243) 0%, rgba(0, 0, 0, 0) 100%), none'
      ],
      shine: [
        'absolute',
        '1',
        '56px',
        '56px',
        '1px',
        '8px',
        'conic-gradient(from 220.7deg at 52.74% 52.49%, rgb(232, 185, 255) 0deg, rgba(0, 0, 0, 0) 131.44deg, rgba(0, 0, 0, 0) 154.86deg, rgb(232, 185, 255) 180deg, color(srgb 0.909804 0.72549 1 / 0.5) 218.62deg, color(srgb 0.909804 0.72549 1 / 0.5) 308.73deg, rgb(232, 185, 255) 360deg)'
      ],
      mask: [
        'linear-gradient(rgb(0, 0, 0) 0px, rgb(0, 0, 0) 0px), linear-gradient(rgb(0, 0, 0) 0px, rgb(0, 0, 0) 0px)',
        'padding-box, border-box',
        'exclude, exclude'
      ],
      imageUnderShine: true
    })
  })

  it('should lay out history: the heading with Clear all, then 36px rows with their crosses at the right end', async () => {
    await open('history')
    expect(
      await browser.evaluate(`(() => {
        const form = document.querySelector('form').getBoundingClientRect()
        const panelElement = document.querySelector('[data-testid=search-panel]')
        const panel = panelElement.getBoundingClientRect()
        const clear = panelElement.querySelector('button')
        const head = clear.parentElement
        const rows = [...panelElement.querySelectorAll('[data-kind=recent]')]
        const crosses = [...panelElement.querySelectorAll('ul button')]
        return {
          gap: panel.top - form.bottom,
          height: panel.height,
          head: [
            head.getBoundingClientRect().height,
            head.firstElementChild.getBoundingClientRect().left - head.getBoundingClientRect().left,
            head.getBoundingClientRect().right - clear.getBoundingClientRect().right,
            getComputedStyle(head).fontSize,
            getComputedStyle(head).fontWeight,
            getComputedStyle(head).color,
            getComputedStyle(clear).fontSize,
            getComputedStyle(clear).color
          ],
          rows: rows.map((row, i) => {
            const r = row.getBoundingClientRect()
            const icon = row.querySelector('svg').getBoundingClientRect()
            const text = row.querySelector('span').getBoundingClientRect()
            const cross = crosses[i].getBoundingClientRect()
            return [
              r.height,
              icon.left - r.left,
              icon.top - r.top,
              icon.width,
              text.left - r.left,
              r.right - cross.right,
              cross.top - r.top,
              cross.width,
              getComputedStyle(row).backgroundColor
            ]
          })
        }
      })()`)
    ).toEqual({
      gap: 12,
      height: 164,
      head: [40, 4, 4, '16px', '600', 'rgb(160, 155, 168)', '14px', 'rgb(255, 45, 85)'],
      rows: [
        [36, 4, 6, 24, 36, 4, 8, 20, 'rgba(0, 0, 0, 0)'],
        [36, 4, 6, 24, 36, 4, 8, 20, 'rgba(255, 255, 255, 0.1)'],
        [36, 4, 6, 24, 36, 4, 8, 20, 'rgba(0, 0, 0, 0)']
      ]
    })
  })

  it('should draw not-found as one centred line, 20px from the panel edges', async () => {
    await open('not-found')
    const [gap, height, inset, align, color] = await browser.evaluate<
      [number, number, number, string, string]
    >(`(() => {
      const form = document.querySelector('form').getBoundingClientRect()
      const panel = document.querySelector('[data-testid=search-panel]').getBoundingClientRect()
      const line = document.querySelector('[data-testid=search-panel] p')
      // The line box, not the glyphs: the fixture's fallback face may draw them taller than Inter.
      return [
        panel.top - form.bottom,
        panel.height,
        line.getBoundingClientRect().top + parseFloat(getComputedStyle(line).paddingTop) - panel.top,
        getComputedStyle(line).textAlign,
        getComputedStyle(line).color
      ]
    })()`)
    expect([gap, align, color]).toEqual([10, 'center', 'rgb(160, 155, 168)'])
    expect(height).toBeCloseTo(59, 0)
    expect(inset).toBeCloseTo(20, 0)
  })

  it('should keep both edges of the open panel aligned with its field in a narrow container', async () => {
    for (const width of [768, 390]) {
      await open('not-found', width)
      for (const parentWidth of ['100%', '250px']) {
        const bounds = await browser.evaluate<{ field: number[]; panel: number[] }>(`(() => {
          document.getElementById('root').style.width = ${JSON.stringify(parentWidth)}
          const rect = (element) => {
            const { left, right } = element.getBoundingClientRect()
            return [left, right]
          }
          return {
            field: rect(document.querySelector('form')),
            panel: rect(document.querySelector('[data-testid=search-panel]'))
          }
        })()`)
        expect(bounds.panel).toEqual(bounds.field)
        expect(bounds.panel[0]).toBeGreaterThanOrEqual(0)
        expect(bounds.panel[1]).toBeLessThanOrEqual(width)
      }
    }
  })
})
