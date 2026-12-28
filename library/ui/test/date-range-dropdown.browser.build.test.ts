// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import { waitForFixture } from './fixture-state.helpers'
import { productionBrowser } from './production-browser.helpers'

const b = productionBrowser('test/consumer/date-range-dropdown-browser.tsx')

async function open(width: number, align: string, extra = '') {
  await resize(width)
  const errorStart = b.session.runtimeErrors.length
  await b.session.navigate(`${b.origin}?align=${align}${extra}`)
  await waitForFixture(
    'Date range dropdown',
    () => b.evaluate<boolean>('Boolean(document.querySelector("button[aria-expanded]"))'),
    Boolean,
    () => b.evaluate('new Promise(resolve => requestAnimationFrame(() => resolve(null)))'),
    () => b.session.runtimeErrors.slice(errorStart)
  )
  await b.evaluate('document.querySelector("button[aria-expanded]").focus()')
  await b.evaluate('document.querySelector("button[aria-expanded]").click()')
  return measure()
}

const frames = () =>
  b.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')

async function measure() {
  await frames()
  return b.evaluate<{
    left: number
    right: number
    viewport: number
    scroll: number
    focused: string | null
    calendar: boolean
  }>(`
    (() => {
      const trigger = document.querySelector('button[aria-expanded]')
      const dialog = document.getElementById(trigger.getAttribute('aria-controls'))
      if (!dialog) return { left: 0, right: 0, viewport: 0, scroll: 0, focused: null, calendar: false }
      const box = dialog.firstElementChild.getBoundingClientRect()
      return {
        left: box.left,
        right: box.right,
        viewport: document.documentElement.clientWidth,
        scroll: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        focused: dialog.contains(document.activeElement) ? document.activeElement.getAttribute('aria-label') ?? document.activeElement.textContent : null,
        calendar: Boolean(dialog.querySelector('[role="grid"]'))
      }
    })()
  `)
}

async function press(key: string, code: string, keyCode: number) {
  for (const type of ['keyDown', 'keyUp'])
    await b.session.send('Input.dispatchKeyEvent', {
      type,
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      text: type === 'keyDown' && key === 'Enter' ? '\r' : undefined
    })
}

const resize = (width: number) =>
  b.session.send('Emulation.setDeviceMetricsOverride', {
    width,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false
  })

describe('when the date range dropdown opens', () => {
  afterEach(async () => {
    await b.session.send('Emulation.clearDeviceMetricsOverride')
  })

  it('should draw a focus ring on the trigger but not on the press fallback', async () => {
    await open(390, 'start')
    await press('Tab', 'Tab', 9)
    const fallback = await b.evaluate(`(() => {
      const root = document.querySelector('button[aria-expanded]').parentElement
      root.focus()
      return { focused: document.activeElement === root, outline: getComputedStyle(root).outlineStyle }
    })()`)
    expect(fallback).toEqual({ focused: true, outline: 'none' })
    await press('Escape', 'Escape', 27)
    await frames()
    expect(
      await b.evaluate(`(() => {
        const trigger = document.querySelector('button[aria-expanded]')
        return trigger.matches(':focus-visible') && getComputedStyle(trigger).outlineStyle !== 'none'
      })()`)
    ).toBe(true)
  })

  it.each([
    [390, 'start'],
    [390, 'end'],
    [1440, 'start'],
    [1440, 'center'],
    [1440, 'end']
  ])(
    'should keep the picker 16px inside the viewport at %ipx with the trigger at the %s',
    async (width, align) => {
      const picker = await open(width, align)
      expect(picker.left).toBeGreaterThanOrEqual(16)
      expect(picker.right).toBeLessThanOrEqual(picker.viewport - 16)
      expect(picker.scroll).toBe(0)
    }
  )

  it.each([
    [390, 'Last 7 days'],
    [1440, 'Monday, October 26, 2026']
  ])('should move the focus into the picker at %ipx', async (width, focused) => {
    expect((await open(width, 'end')).focused).toBe(focused)
  })

  it.each([
    [600, 1000],
    [1000, 600]
  ])(
    'should keep the open picker 16px inside the viewport when the viewport goes from %ipx to %ipx',
    async (from, to) => {
      await open(from, 'end')
      await resize(to)
      const picker = await measure()
      expect(picker.viewport).toBe(to)
      // From 768px the calendar always shows; narrowed with the focus on a day, it stays with the focus.
      expect(picker.calendar).toBe(true)
      if (to < from) expect(picker.focused).toBe('Monday, October 26, 2026')
      expect(picker.left).toBeGreaterThanOrEqual(16)
      expect(picker.right).toBeLessThanOrEqual(picker.viewport - 16)
      expect(picker.scroll).toBe(0)
    }
  )

  it('should size the compact calendar actions as the mobile medium Button at 390px', async () => {
    await open(390, 'start')
    await b.evaluate(
      '[...document.querySelectorAll("button")].find(b => /custom/i.test(b.textContent)).click()'
    )
    await frames()
    const actions = await b.evaluate<{ width: number; height: number }[]>(
      '[...document.querySelectorAll("button")].filter(b => /^(Cancel|Apply)$/.test(b.textContent.trim())).map(b => { const r = b.getBoundingClientRect(); return { width: Math.round(r.width), height: Math.round(r.height) } })'
    )
    expect(actions).toEqual([
      { width: 157, height: 48 },
      { width: 157, height: 48 }
    ])
  })

  it.each([390, 1440])(
    'should keep focus on a day when a month arrow reaches either limit at %ipx',
    async (width) => {
      await open(width, 'start', '&months=text&min=2026-07-01')
      for (const name of ['Previous month', 'Next month']) {
        const arrow = `document.querySelector('button[aria-label="${name}"]')`
        await b.evaluate(`${arrow}.focus()`)
        for (let step = 0; step < (width === 390 ? 3 : 2); step++) {
          expect((await measure()).focused).toBe(name)
          await press('Enter', 'Enter', 13)
          await frames()
        }
        expect(await b.evaluate(`${arrow}.disabled`)).toBe(true)
        expect(
          await b.evaluate(
            'document.activeElement.tabIndex === 0 && document.activeElement.matches("[data-date]:enabled:focus-visible")'
          )
        ).toBe(true)
      }
      await press('Escape', 'Escape', 27)
      await frames()
      expect(await b.evaluate('document.activeElement.getAttribute("aria-expanded")')).toBe('false')
    }
  )

  it('should open from the keyboard, move between days with the arrows and give the focus back on Escape', async () => {
    await open(1440, 'end')
    await press('Escape', 'Escape', 27)
    await frames()
    expect(await b.evaluate('document.activeElement.getAttribute("aria-expanded")')).toBe('false')
    await press('Enter', 'Enter', 13)
    expect((await measure()).focused).toBe('Monday, October 26, 2026')
    await press('ArrowLeft', 'ArrowLeft', 37)
    expect((await measure()).focused).toBe('Sunday, October 25, 2026')
    await press('Escape', 'Escape', 27)
    await frames()
    expect(await b.evaluate('document.activeElement.getAttribute("aria-expanded")')).toBe('false')
  })
})

describe.each(['text', 'select'])(
  'when the picker widens with the focus on an arrow, its month named by %s',
  (months) => {
    afterEach(async () => {
      await b.session.send('Emulation.clearDeviceMetricsOverride')
    })

    const arrow = (name: string) => `document.querySelector('button[aria-label="${name}"]')`
    const focused = () =>
      b.evaluate<{ inside: boolean; name: string | null; tabIndex: number; disabled: boolean }>(`
      (() => {
        const focus = document.activeElement
        return {
          inside: Boolean(document.querySelector('[role="dialog"]')?.contains(focus)),
          name: focus.getAttribute('aria-label'),
          tabIndex: focus.tabIndex,
          disabled: Boolean(focus.disabled)
        }
      })()
    `)

    async function escape() {
      await press('Escape', 'Escape', 27)
      await frames()
      return b.evaluate<string | null>('document.activeElement.getAttribute("aria-expanded")')
    }

    it.each([
      { name: 'Previous month', from: 'October', steps: 0, day: 'Monday, October 26, 2026' },
      { name: 'Next month', from: 'September', steps: 1, day: 'Monday, October 26, 2026' }
    ])(
      'should pass the focus of $name, disabled from $from on, to the active day',
      async ({ name, steps, day }) => {
        await open(390, 'start', `&months=${months}`)
        for (let step = 0; step < steps; step++)
          await b.evaluate(`${arrow('Previous month')}.click()`)
        await frames()
        await b.evaluate(`${arrow(name)}.focus()`)
        expect(await focused()).toMatchObject({ name, disabled: false })
        await resize(1440)
        await frames()
        expect(await b.evaluate<boolean>(`${arrow(name)}.disabled`)).toBe(true)
        expect(await focused()).toEqual({ inside: true, name: day, tabIndex: 0, disabled: false })
        expect(await escape()).toBe('false')
      }
    )

    it('should leave the focus on an arrow that still has a month to go to', async () => {
      await open(390, 'start', `&months=${months}&min=2026-01-01`)
      await b.evaluate(`${arrow('Previous month')}.focus()`)
      await resize(1440)
      await frames()
      expect(await focused()).toMatchObject({
        inside: true,
        name: 'Previous month',
        disabled: false
      })
      expect(await escape()).toBe('false')
    })
  }
)

describe('when the first month is named by its month and year selects', () => {
  afterEach(async () => {
    await b.session.send('Emulation.clearDeviceMetricsOverride')
  })

  // A select's scrollWidth says nothing about its text, so each is compared with the width its longest option asks for.
  const selects = () =>
    b.evaluate<{ count: number; clipped: string[]; underArrow: boolean; scroll: number }>(`
      (() => {
        const dialog = document.querySelector('[role="dialog"]')
        const all = [...dialog.querySelectorAll('select')]
        const clipped = all.filter(select => {
          const natural = select.cloneNode(true)
          natural.style.cssText = 'position: absolute; visibility: hidden; flex: none; width: max-content'
          select.parentElement.append(natural)
          const asked = natural.getBoundingClientRect().width
          natural.remove()
          return select.getBoundingClientRect().width < asked - 0.5
        })
        const frames = all.map(select => select.parentElement.getBoundingClientRect())
        const arrows = [...dialog.querySelectorAll('button[aria-label="Previous month"], button[aria-label="Next month"]')]
          .map(arrow => arrow.getBoundingClientRect())
        return {
          count: all.length,
          clipped: clipped.map(select => select.getAttribute('aria-label')),
          underArrow: arrows.some(a => frames.some(f => a.left < f.right && f.left < a.right && a.top < f.bottom && f.top < a.bottom)),
          scroll: document.documentElement.scrollWidth - document.documentElement.clientWidth
        }
      })()
    `)
  const whole = { count: 2, clipped: [], underArrow: false, scroll: 0 }

  // The page's font is the machine's, so the text is drawn wider than any of them would: in a wide font, spaced out.
  const openWide = async (width: number, extra: string) => {
    await open(width, 'start', extra)
    await b.evaluate(`
      (() => {
        const style = document.createElement('style')
        style.textContent = '* { font-family: Verdana, "DejaVu Sans", sans-serif !important; letter-spacing: 2px !important }'
        document.head.append(style)
      })()
    `)
  }

  // Spanish has the longest month name of the languages tried: septiembre.
  describe.each(['default', 'shop'])('in the %s look', (variant) => {
    const query = `&months=select&presets=1&min=2020-01-01&locale=es&variant=${variant}`

    it.each([320, 360, 389, 390, 767, 768, 820, 1023, 1024, 1440])(
      'should show them whole and clear of the arrows beside the presets at %ipx',
      async (width) => {
        await openWide(width, query)
        await b.evaluate(
          '[...document.querySelectorAll("[role=dialog] button")].find(b => b.textContent === "Custom")?.click()'
        )
        await frames()
        expect(await selects()).toEqual(whole)
      }
    )

    it.each([320, 360, 389, 390, 641, 767])(
      'should show them whole in the two-month layout a host keeps at %ipx',
      async (width) => {
        await openWide(width, `${query}&compact=0`)
        await frames()
        expect(await selects()).toEqual(whole)
      }
    )
  })
})

describe("when the Shop's trigger has a long period", () => {
  afterEach(async () => {
    await b.session.send('Emulation.clearDeviceMetricsOverride')
  })

  const label = 'Dec 20, 2025 – Jan 9, 2026'
  const trigger = () =>
    b.evaluate<{ overflow: number; cut: boolean; text: string }>(`
      (() => {
        const button = document.querySelector('button[aria-expanded]')
        const span = button.querySelector('span')
        const row = document.querySelector('main').getBoundingClientRect()
        return {
          overflow: Math.max(0, Math.ceil(button.getBoundingClientRect().right - row.right)),
          cut: span.scrollWidth > span.clientWidth,
          text: button.textContent.trim()
        }
      })()
    `)

  it.each([
    [288, false],
    [160, true]
  ])(
    'should stay inside a row of %ipx, cutting its text short only when it has to',
    async (row, cut) => {
      await open(
        390,
        'start',
        `&months=select&presets=1&min=2020-01-01&variant=shop&row=${row}&label=${encodeURIComponent(label)}`
      )
      expect(await trigger()).toEqual({ overflow: 0, cut, text: label })
    }
  )
})
