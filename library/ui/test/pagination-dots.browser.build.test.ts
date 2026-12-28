// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { productionBrowser } from './production-browser.helpers'

const browser = productionBrowser('test/consumer/pagination-dots-browser.tsx')

type Dot = {
  x: number
  y: number
  width: number
  height: number
  background: string
  current: string | null
  target: { width: number; height: number; left: number; top: number }
}

const dots = (row: string) =>
  browser.evaluate<Dot[]>(`(async()=>{
    for (let n = 0; n < 100 && !document.querySelector('#${row} button'); n++) await new Promise((r) => setTimeout(r, 20))
    return Array.from(document.querySelectorAll('#${row} button')).map((b)=>{
      const r=b.getBoundingClientRect()
      const after=getComputedStyle(b,'::after')
      const width=parseFloat(after.width), height=parseFloat(after.height)
      return {x:r.x,y:r.y,width:r.width,height:r.height,background:getComputedStyle(b).backgroundColor,current:b.getAttribute('aria-current'),
        target:{width,height,left:r.x+parseFloat(after.left),top:r.y+parseFloat(after.top)}}
    })
  })()`)

async function accessibleArrows() {
  const tree = (await browser.session.send('Accessibility.getFullAXTree')) as {
    nodes: { ignored: boolean; role?: { value: string }; name?: { value: string } }[]
  }
  return tree.nodes
    .filter((node) => !node.ignored && node.role?.value === 'button')
    .map((node) => node.name?.value)
    .filter((name) => name === 'Previous slide' || name === 'Next slide')
}

const press = async (dot: Dot) => {
  for (const type of ['mousePressed', 'mouseReleased'] as const)
    await browser.session.send('Input.dispatchMouseEvent', {
      type,
      x: dot.target.left + 1,
      y: dot.target.top + 1,
      button: 'left',
      clickCount: 1
    })
}

beforeEach(async () => {
  await browser.session.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }]
  })
  await browser.session.navigate(browser.origin)
})

afterEach(async () => {
  await browser.session.send('Emulation.clearDeviceMetricsOverride')
  await browser.session.send('Emulation.setTouchEmulationEnabled', { enabled: false })
  expect(browser.session.runtimeErrors).toEqual([])
})

describe('when the default dots render', () => {
  it('should draw 14px dots 8px apart and a 40px ruby pill for the current page', async () => {
    const row = await dots('default')
    expect(row.map((d) => [d.width, d.height])).toEqual([
      [14, 14],
      [40, 14],
      [14, 14],
      [14, 14]
    ])
    expect(row[1]!.x - (row[0]!.x + row[0]!.width)).toBe(8)
    expect(row.map((d) => d.background)).toEqual([
      'rgba(255, 255, 255, 0.2)',
      'rgb(255, 45, 85)',
      'rgba(255, 255, 255, 0.2)',
      'rgba(255, 255, 255, 0.2)'
    ])
  })
})

describe('when Weekly Rituals clips its slides', () => {
  it('should leave no pagination space below a single slide', async () => {
    await dots('default')
    const gap = await browser.evaluate<number>(`(() => {
      const rail = document.querySelector('#single-ritual [aria-roledescription="carousel"]')
      const slide = rail.querySelector('[aria-roledescription="slide"]')
      return rail.getBoundingClientRect().bottom - slide.getBoundingClientRect().bottom
    })()`)
    expect(Math.abs(gap)).toBeLessThan(1)
  })

  it.each([767, 768, 990, 991, 1440])(
    'should put arrows beside the slides only from desktop width at %ipx',
    async (width) => {
      await browser.session.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: false
      })
      const controls = await browser.evaluate<{
        arrows: number
        dots: number
        beside: boolean
      }>(`(async () => {
      for (let n = 0; n < 100 && !document.querySelector('#weekly-rituals [data-spacing]'); n++)
        await new Promise((resolve) => setTimeout(resolve, 20))
      const root = document.querySelector('#weekly-rituals')
      root.scrollIntoView({ block: 'center' })
      const slide = root.querySelector('[aria-roledescription="slide"]').getBoundingClientRect()
      const arrows = [...root.querySelectorAll('button[data-appearance]')].filter(a => getComputedStyle(a).display !== 'none')
      return {
        arrows: arrows.length,
        dots: root.querySelectorAll('[data-spacing] > button').length,
        beside: arrows.every((a, index) => {
          const box = a.getBoundingClientRect()
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
          return a.contains(hit) && box.top > slide.top && box.bottom < slide.bottom && (index ? box.left >= slide.right : box.right <= slide.left)
        })
      }
    })()`)
      expect(await accessibleArrows()).toEqual(width < 991 ? [] : ['Previous slide', 'Next slide'])
      expect(controls).toEqual({ arrows: width < 991 ? 0 : 2, dots: 3, beside: true })
    }
  )

  it('should keep adjacent idle dot targets reachable at their edges', async () => {
    await browser.evaluate(`(async () => {
      for (let n = 0; n < 100 && !document.querySelector('#weekly-rituals [data-spacing]'); n++)
        await new Promise((resolve) => setTimeout(resolve, 20))
      document.querySelector('#weekly-rituals [data-spacing]').scrollIntoView({ block: 'center' })
    })()`)
    const hit = await browser.evaluate<{
      hits: number[][]
      widths: number[]
      x: number
      y: number
    }>(`(() => {
      const buttons = Array.from(document.querySelectorAll('#weekly-rituals [data-spacing] > button'))
      const centres = buttons.map((button) => {
        const r = button.getBoundingClientRect()
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      })
      const hits = centres.map(({ x, y }) =>
        [-10, 10].flatMap((dx) => [-11, 11].map((dy) =>
          buttons.indexOf(document.elementFromPoint(x + dx, y + dy)))))
      const widths = buttons.map((button) => parseFloat(getComputedStyle(button, '::after').width))
      return { hits, widths, x: centres[1].x + 10, y: centres[1].y + 11 }
    })()`)
    expect(hit.widths).toEqual([50, 24, 24])
    expect(hit.hits).toEqual([
      [0, 0, 0, 0],
      [1, 1, 1, 1],
      [2, 2, 2, 2]
    ])
    for (const type of ['mousePressed', 'mouseReleased'] as const)
      await browser.session.send('Input.dispatchMouseEvent', {
        type,
        x: hit.x,
        y: hit.y,
        button: 'left',
        clickCount: 1
      })
    expect(
      await browser.evaluate(
        `document.querySelector('#weekly-rituals [aria-current="true"]').ariaLabel`
      )
    ).toBe('Go to slide 2')
  })
})

describe('when the yellow tone renders', () => {
  it('should fill only the current page with the brand yellow', async () => {
    const row = await dots('yellow')
    expect(row.map((d) => d.background)).toEqual([
      'rgba(255, 255, 255, 0.2)',
      'rgb(255, 201, 91)',
      'rgba(255, 255, 255, 0.2)',
      'rgba(255, 255, 255, 0.2)'
    ])
  })
})

describe('when the Lobby dots render', () => {
  it('should use the existing Lobby hover fill and select the pressed page', async () => {
    const row = await dots('lobby')
    expect(row.map((dot) => dot.width)).toEqual([14, 40, 14, 14])
    const last = row[3]!
    await browser.session.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: last.x + last.width / 2,
      y: last.y + last.height / 2
    })
    expect((await dots('lobby'))[3]!.background).toBe('rgba(255, 255, 255, 0.6)')
    await press(last)
    expect((await dots('lobby')).map((dot) => dot.current)).toEqual([null, null, null, 'true'])
  })

  it('should give adjacent inactive dots 24px square pointer targets that do not overlap', async () => {
    await dots('lobby')
    // The dot the pointer hits 11px left, right, above and below the centres of the two inactive dots at the end. Chrome
    // hit-tests whole pixels, so 11px right of a centre is inside a 24px wide target and outside a 22px one.
    const hits = await browser.evaluate<number[][]>(`(()=>{
      const buttons = Array.from(document.querySelectorAll('#lobby button'))
      return [2, 3].map((i) => {
        const r = buttons[i].getBoundingClientRect()
        const x = r.x + r.width / 2, y = r.y + r.height / 2
        return [[-11, 0], [11, 0], [0, -11], [0, 11]].map(([dx, dy]) =>
          buttons.indexOf(document.elementFromPoint(x + dx, y + dy)))
      })
    })()`)
    expect(hits).toEqual([
      [2, 2, 2, 2],
      [3, 3, 3, 3]
    ])
    const [left, right] = (await dots('lobby')).slice(2)
    expect(right!.x - left!.x).toBe(24)
    for (const dot of [left!, right!])
      expect([dot.target.width, dot.target.height]).toEqual([24, 24])
    expect(right!.target.left).toBe(left!.target.left + left!.target.width)
  })
})

describe('when the plain dots render', () => {
  it('should draw 8px dots on a 16px pitch, the current one white', async () => {
    const row = await dots('plain')
    expect(row.map((d) => [d.width, d.height])).toEqual(Array(4).fill([8, 8]))
    expect(row.slice(1).map((d, i) => d.x - row[i]!.x)).toEqual([16, 16, 16])
    expect(row.map((d) => d.background)).toEqual([
      'rgba(255, 255, 255, 0.4)',
      'rgb(255, 255, 255)',
      'rgba(255, 255, 255, 0.4)',
      'rgba(255, 255, 255, 0.4)'
    ])
  })

  it('should give each dot a 24px high target that meets its neighbours without overlapping them', async () => {
    const row = await dots('plain')
    for (const dot of row) expect([dot.target.width, dot.target.height]).toEqual([16, 24])
    for (let i = 1; i < row.length; i++)
      expect(row[i]!.target.left).toBe(row[i - 1]!.target.left + row[i - 1]!.target.width)
  })

  it('should move the current page to a dot pressed at the edge of its target', async () => {
    const row = await dots('plain')
    await press(row[3]!)
    expect((await dots('plain')).map((d) => d.current)).toEqual([null, null, null, 'true'])
  })
})

describe('when the plain dots use the wide spacing', () => {
  it('should draw them on a 32px pitch with 32x24 targets that do not overlap', async () => {
    const row = await dots('wide')
    expect(row.map((d) => [d.width, d.height])).toEqual(Array(4).fill([8, 8]))
    expect(row.slice(1).map((d, i) => d.x - row[i]!.x)).toEqual([32, 32, 32])
    for (const dot of row) expect([dot.target.width, dot.target.height]).toEqual([32, 24])
    for (let i = 1; i < row.length; i++)
      expect(row[i]!.target.left).toBe(row[i - 1]!.target.left + row[i - 1]!.target.width)
  })
})

describe('when colours are forced', () => {
  it('should keep a hovered default dot as a system button and outline the focus in the highlight', async () => {
    await browser.session.send('Emulation.setEmulatedMedia', {
      features: [
        { name: 'forced-colors', value: 'active' },
        { name: 'prefers-reduced-motion', value: 'reduce' }
      ]
    })
    const row = await dots('default')
    const at = row[0]!
    await browser.session.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: at.x + at.width / 2,
      y: at.y + at.height / 2
    })
    await browser.evaluate(`document.querySelectorAll('#default button')[1].focus()`)
    for (const type of ['keyDown', 'keyUp'] as const)
      await browser.session.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab' })
    const colours = await browser.evaluate<{
      hovered: string
      resting: string
      outline: string
      highlight: string
      focused: number
    }>(`(()=>{
      const buttons = Array.from(document.querySelectorAll('#default button'))
      const probe = document.createElement('span')
      probe.style.forcedColorAdjust = 'none'
      document.body.append(probe)
      probe.style.color = 'Highlight'
      const highlight = getComputedStyle(probe).color
      probe.remove()
      return { hovered: getComputedStyle(buttons[0]).backgroundColor, resting: getComputedStyle(buttons[3]).backgroundColor,
        outline: getComputedStyle(buttons[2]).outlineColor, highlight, focused: buttons.indexOf(document.activeElement) }
    })()`)
    expect(colours.focused).toBe(2)
    expect(colours.hovered).toBe(colours.resting)
    expect(colours.outline).toBe(colours.highlight)
  })
})

async function swipe(x: number, y: number, dx: number, dy: number) {
  for (let step = 0; step <= 6; step++) {
    await browser.session.send('Input.dispatchTouchEvent', {
      type: step === 0 ? 'touchStart' : 'touchMove',
      touchPoints: [{ x: x + (dx * step) / 6, y: y + (dy * step) / 6 }]
    })
  }
  await browser.session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}

describe.each(['catch-the-vibe', 'jump-into', 'weekly-rituals'])('when swiping %s', (id) => {
  it.each([768, 990])(
    'should page horizontally and allow vertical scrolling at %ipx',
    async (width) => {
      await browser.session.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false
      })
      await browser.session.send('Emulation.setTouchEmulationEnabled', { enabled: true })
      await dots('default')
      const root = `document.querySelector('#${id} [aria-roledescription="carousel"]')`
      const page = () =>
        browser.evaluate<string>(
          `${root}.querySelector('[aria-roledescription="slide"]').getAttribute('aria-label')`
        )
      const { x, y } = await browser.evaluate<{
        x: number
        y: number
      }>(`(() => {
      const rail = ${root}
      const slide = rail.querySelector('[aria-roledescription="slide"]')
      slide.scrollIntoView({ block: 'center' })
      const box = slide.getBoundingClientRect()
      return { x: box.left + box.width * 0.65, y: box.top + box.height * 0.4 }
    })()`)
      expect(await accessibleArrows()).toEqual([])
      expect(await page()).toBe('Slide 1 of 3')
      await swipe(x, y, -150, 0)
      await vi.waitFor(async () => expect(await page()).toBe('Slide 2 of 3'))
      const hit = await browser.evaluate<string | null>(
        `document.elementFromPoint(${x}, ${y})?.closest('[aria-roledescription="slide"]')?.getAttribute('aria-label') ?? null`
      )
      expect(hit).toBe('Slide 2 of 3')
      const before = await browser.evaluate<number>('scrollY')
      await swipe(x, y, 0, 150)
      await vi.waitFor(async () =>
        expect(await browser.evaluate<number>('scrollY')).toBeLessThan(before)
      )
      expect(await page()).toBe('Slide 2 of 3')
    }
  )
})

describe('when Weekly Rituals rotates automatically', () => {
  const current = () =>
    browser.evaluate<string>(
      `document.querySelector('#weekly-rituals [aria-current="true"]').ariaLabel`
    )

  beforeEach(async () => {
    await browser.session.send('Emulation.setDeviceMetricsOverride', {
      width: 1200,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false
    })
    await browser.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 })
    await vi.waitFor(async () => expect(await current()).toBe('Go to slide 1'))
    await browser.evaluate(
      `document.querySelector('#weekly-rituals [aria-label="Next slide"]').scrollIntoView({ block: 'center' })`
    )
    await browser.session.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }]
    })
    await vi.waitFor(async () =>
      expect(
        await browser.evaluate(
          `document.querySelector('#weekly-rituals [aria-live="off"]') !== null`
        )
      ).toBe(true)
    )
  })

  const nextPoint = () =>
    browser.evaluate<{ x: number; y: number }>(`(() => {
      const box = document.querySelector('#weekly-rituals [aria-label="Next slide"]').getBoundingClientRect()
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    })()`)
  const clickNext = async (abandon = false) => {
    const point = await nextPoint()
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'] as const) {
      if (abandon && type === 'mouseReleased') await leave()
      await browser.session.send('Input.dispatchMouseEvent', {
        type,
        ...(abandon && type === 'mouseReleased' ? { x: 1, y: 1 } : point),
        button: 'left',
        clickCount: 1
      })
    }
  }

  const leave = () =>
    browser.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 })

  async function pressKey(key: 'Tab' | 'Enter' | 'ArrowRight') {
    for (const type of ['keyDown', 'keyUp'] as const) {
      await browser.session.send('Input.dispatchKeyEvent', {
        type,
        key,
        code: key,
        windowsVirtualKeyCode: key === 'Tab' ? 9 : key === 'ArrowRight' ? 39 : 13,
        text: type === 'keyDown' && key === 'Enter' ? '\r' : undefined
      })
    }
  }

  const state = () =>
    browser.evaluate(`(() => {
    const root = document.querySelector('#weekly-rituals')
    const slide = root.querySelector('[aria-roledescription="slide"]')
    return {
      focused: document.activeElement === root.querySelector('[aria-label="Next slide"]'),
      slide: slide.ariaLabel,
      live: slide.ariaLive
    }
  })()`)

  async function expectPaused(page: number, focused = true) {
    const expected = { focused, slide: `Slide ${page} of 3`, live: 'polite' }
    await vi.waitFor(async () => expect(await state()).toEqual(expected))
    // Wait past the four-second rotation interval.
    await browser.evaluate('new Promise(resolve => setTimeout(resolve, 4500))')
    expect(await state()).toEqual(expected)
  }

  it('pauses while hovered and resumes after the pointer leaves', async () => {
    await clickNext()
    await expectPaused(2)
    await leave()
    await vi.waitFor(async () => expect(await current()).toBe('Go to slide 3'), { timeout: 6500 })
  }, 15000)

  it.each(['Enter', 'counted screen reader click', 'mouse then Enter'])(
    'keeps focus and pauses after Tab and %s',
    async (input) => {
      await browser.evaluate(
        `document.querySelector('#weekly-rituals [aria-label="Previous slide"]').focus()`
      )
      await pressKey('Tab')
      expect(await browser.evaluate('document.activeElement.ariaLabel')).toBe('Next slide')
      if (input === 'mouse then Enter') {
        await clickNext()
        await vi.waitFor(async () => expect(await current()).toBe('Go to slide 2'))
        await leave()
        await vi.waitFor(async () => expect(await state()).toMatchObject({ live: 'off' }))
      }
      if (input === 'counted screen reader click') {
        await browser.evaluate(`document.activeElement.dispatchEvent(new MouseEvent('click', {
          bubbles: true, cancelable: true, detail: 1, sourceCapabilities: null
        }))`)
      } else {
        await pressKey('Enter')
      }
      await expectPaused(input === 'mouse then Enter' ? 3 : 2)
    },
    10000
  )
  async function withoutCapabilities() {
    expect(
      await browser.evaluate(`(() => {
      delete UIEvent.prototype.sourceCapabilities
      return 'sourceCapabilities' in new MouseEvent('click')
    })()`)
    ).toBe(false)
  }

  const assisted = (direction: 'Next' | 'Previous') =>
    browser.evaluate(`document.querySelector('#weekly-rituals [aria-label="${direction} slide"]')
      .dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1, sourceCapabilities: null }))`)

  it('resumes after an abandoned press', async () => {
    await clickNext(true)
    await vi.waitFor(async () =>
      expect(await state()).toEqual({ focused: true, slide: 'Slide 1 of 3', live: 'off' })
    )
    await vi.waitFor(async () => expect(await current()).toBe('Go to slide 2'), { timeout: 6500 })
  }, 10000)

  it('does not reuse an abandoned press for an assisted click without sourceCapabilities', async () => {
    await withoutCapabilities()
    await clickNext(true)
    await assisted('Next')
    await expectPaused(2)
  }, 10000)

  it('pauses when an assisted press activates the other arrow', async () => {
    await clickNext()
    await leave()
    await vi.waitFor(async () => expect(await state()).toMatchObject({ live: 'off' }))
    await assisted('Previous')
    await expectPaused(1)
  }, 10000)

  it('pauses on an assisted press from outside and resumes when focus leaves', async () => {
    await assisted('Next')
    await expectPaused(2)
    await browser.evaluate('document.activeElement.blur()')
    await vi.waitFor(async () => expect(await state()).toMatchObject({ live: 'off' }))
    await vi.waitFor(async () => expect(await current()).toBe('Go to slide 3'), { timeout: 6500 })
  }, 15000)

  it('pauses after a mouse click, pointer exit and ArrowRight', async () => {
    await clickNext()
    await leave()
    await vi.waitFor(async () => expect(await state()).toMatchObject({ live: 'off' }))
    await pressKey('ArrowRight')
    await expectPaused(3)
  }, 10000)

  async function tabToLink() {
    await browser.evaluate(`(() => {
      const before = document.querySelector('#weekly-rituals h2')
      before.tabIndex = -1
      before.focus()
    })()`)
    await pressKey('Tab')
    expect(await browser.evaluate("document.activeElement.matches('#weekly-rituals a')")).toBe(true)
  }

  it('keeps the pause when an assisted click makes the focused slide inert', async () => {
    await tabToLink()
    await assisted('Next')
    await expectPaused(2)
  }, 10000)

  it('pauses on Tab into the slide link without activation', async () => {
    await tabToLink()
    await expectPaused(1, false)
  }, 10000)

  it('resumes after a touch tap without sourceCapabilities', async () => {
    await withoutCapabilities()
    await browser.session.send('Emulation.setTouchEmulationEnabled', { enabled: true })
    await browser.session.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [await nextPoint()]
    })
    await browser.session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await vi.waitFor(async () => expect(await current()).toBe('Go to slide 2'))
    await vi.waitFor(async () => expect(await current()).toBe('Go to slide 3'), { timeout: 6500 })
  }, 10000)
})
