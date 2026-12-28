// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { waitForFixture } from './fixture-state.helpers'
import { productionBrowser } from './production-browser.helpers'

const thumb =
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#fff"/></svg>'
const b = productionBrowser('test/consumer/favorite-list-cards.tsx', {
  assets: new Map([['/thumb.svg', { contentType: 'image/svg+xml', body: thumb }]])
})

async function open(width: number) {
  await b.session.send('Emulation.setDeviceMetricsOverride', {
    width,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false
  })
  const errorStart = b.session.runtimeErrors.length
  await b.session.navigate(b.origin)
  await waitForFixture(
    'Favorite list cards fixture',
    () =>
      b.evaluate<boolean>(
        `document.querySelectorAll('[data-testid="shop-list-row"]').length === 6 && [...document.images].every((i) => i.complete && i.naturalWidth > 0)`
      ),
    Boolean,
    () => b.evaluate('new Promise(resolve=>requestAnimationFrame(()=>resolve(null)))'),
    () => b.session.runtimeErrors.slice(errorStart)
  )
}

type Card = {
  count: string | null
  glyph: number
  cells: { x: number; y: number; w: number; h: number }[]
  thumb: { w: number; h: number }
  links: number
}

const cards = () =>
  b.evaluate<Card[]>(
    `Array.from(document.querySelectorAll('[data-testid="shop-list-row"]'), (li) => {
      const mosaic = li.querySelector('[data-count]')
      const box = (mosaic ?? li.querySelector('svg')?.parentElement)?.parentElement.getBoundingClientRect()
      const cells = mosaic ? Array.from(mosaic.children, (cell) => {
        const r = cell.getBoundingClientRect()
        return { x: Math.round(r.x - box.x), y: Math.round(r.y - box.y), w: Math.round(r.width), h: Math.round(r.height) }
      }) : []
      const glyph = mosaic ? 0 : li.querySelector('svg').getBoundingClientRect().width
      const links = Array.from(li.querySelectorAll('a')).filter((a) => a.getAttribute('aria-hidden') !== 'true' && a.tabIndex >= 0).length
      return { count: mosaic ? mosaic.dataset.count : null, glyph, cells, thumb: { w: Math.round(box.width), h: Math.round(box.height) }, links }
    })`
  )

describe('when the account’s lists are drawn as catalogue cards', () => {
  let caseErrorStart = 0
  beforeEach(() => {
    caseErrorStart = b.session.runtimeErrors.length
  })
  afterEach(async () => {
    expect(b.session.runtimeErrors.slice(caseErrorStart)).toEqual([])
    await b.session.send('Emulation.clearDeviceMetricsOverride')
  })

  it.each([1440, 390])(
    'should draw the lists mark for none and the collection layouts for one to four pictures, one link a card, at %ipx',
    async (width) => {
      await open(width)
      const drawn = await cards()
      expect(drawn.map((c) => c.count)).toEqual([null, '1', '2', '3', '4', '4'])
      expect(drawn.map((c) => c.links)).toEqual([1, 1, 1, 1, 1, 1])
      expect(drawn[0]!.glyph).toBe(40)
      // Cards in one row take the row's height, the long description's included, whatever number of columns the width
      // gives (five at 1440px, two at 390px, where the long card shares the last row).
      const boxes = await b.evaluate<
        {
          top: number
          height: number
          title: number
          titleLine: number
          text: number
          textLine: number
        }[]
      >(
        `Array.from(document.querySelectorAll('[data-testid="shop-list-row"] article'), (a) => {
          const box = a.getBoundingClientRect(), title = a.querySelector('h2'), text = a.querySelector('p')
          return { top: Math.round(box.top), height: Math.round(box.height),
            title: title.getBoundingClientRect().height, titleLine: parseFloat(getComputedStyle(title).lineHeight),
            text: text.getBoundingClientRect().height, textLine: parseFloat(getComputedStyle(text).lineHeight) }
        })`
      )
      const rows = new Map<number, number[]>()
      for (const { top, height } of boxes) rows.set(top, [...(rows.get(top) ?? []), height])
      for (const heights of rows.values()) expect(new Set(heights).size).toBe(1)
      if (width === 390) expect(rows.get(boxes.at(-1)!.top)).toHaveLength(2)
      // The long name and description are cut, not grown: one line of name, two of description.
      const long = boxes.at(-1)!
      expect(Math.round(long.title / long.titleLine)).toBe(1)
      expect(Math.round(long.text / long.textLine)).toBe(2)
      for (const card of drawn.slice(1)) {
        for (const cell of card.cells) {
          expect(cell.x).toBeGreaterThanOrEqual(0)
          expect(cell.y).toBeGreaterThanOrEqual(0)
          expect(cell.x + cell.w).toBeLessThanOrEqual(card.thumb.w)
          expect(cell.y + cell.h).toBeLessThanOrEqual(card.thumb.h)
        }
      }
      const [one, two, three, four] = drawn.slice(1).map((c) => c.cells)
      // One fills the picture; two sit side by side; three put the first across the top; four go two by two.
      expect([one![0]!.w, one![0]!.h]).toEqual([drawn[1]!.thumb.w, drawn[1]!.thumb.h])
      expect(two!.map((c) => [c.y, c.h])).toEqual([
        [0, drawn[2]!.thumb.h],
        [0, drawn[2]!.thumb.h]
      ])
      expect(two![1]!.x).toBeGreaterThan(two![0]!.x)
      expect(three![0]!.w).toBeGreaterThan(three![1]!.w * 1.9)
      expect(three![1]!.y).toBeGreaterThan(three![0]!.y)
      expect(new Set(four!.map((c) => `${c.x > 0}-${c.y > 0}`)).size).toBe(4)
    }
  )

  it('should fall back to the original picture when the resized one is missing', async () => {
    await open(1440)
    const fallback = await b.evaluate<[string, number]>(
      `(() => { const img = document.querySelector('[data-preview="l4-missing"]'); return [new URL(img.currentSrc).pathname, img.naturalWidth] })()`
    )
    expect(fallback).toEqual(['/thumb.svg', 64])
  })

  it.each([1440, 390])(
    'should cut a long name on one line and a long description after two, at %ipx',
    async (width) => {
      await open(width)
      const text = await b.evaluate<{
        nameLines: number
        cut: boolean
        descLines: number
        descCut: boolean
      }>(
        `(() => {
        const li = [...document.querySelectorAll('[data-testid="shop-list-row"]')].at(-1)
        const name = li.querySelector('h2'), desc = li.querySelector('p')
        const line = (el) => parseFloat(getComputedStyle(el).lineHeight)
        return {
          nameLines: Math.round(name.getBoundingClientRect().height / line(name)),
          cut: name.firstElementChild.scrollWidth > name.firstElementChild.clientWidth,
          descLines: Math.round(desc.getBoundingClientRect().height / line(desc)),
          descCut: desc.scrollHeight > desc.clientHeight
        }
      })()`
      )
      expect(text).toEqual({ nameLines: 1, cut: true, descLines: 2, descCut: true })
    }
  )

  it('should take the keyboard through each list’s link in turn, ringing the card that holds focus', async () => {
    await open(1440)
    const visits: { list: string; ring: string }[] = []
    for (let i = 0; i < 6; i += 1) {
      await b.session.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: 'Tab',
        code: 'Tab',
        windowsVirtualKeyCode: 9
      })
      await b.session.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Tab',
        code: 'Tab',
        windowsVirtualKeyCode: 9
      })
      visits.push(
        await b.evaluate<{ list: string; ring: string }>(
          `Promise.all(document.getAnimations().map((a) => a.finished)).then(() => {
            const a = document.activeElement, card = a.closest('article')
            return { list: a.getAttribute('href'), ring: getComputedStyle(card, '::after').opacity }
          })`
        )
      )
    }
    expect(visits).toEqual(
      ['#l0', '#l1', '#l2', '#l3', '#l4', '#long'].map((list) => ({ list, ring: '1' }))
    )
  })
})
