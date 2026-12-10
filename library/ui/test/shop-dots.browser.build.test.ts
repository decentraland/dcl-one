import { appendFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { productionBrowser } from './production-browser.helpers'
import { waitForFixture } from './fixture-state.helpers'

const browser = productionBrowser('apps/hud/test/browser/shop-dots.tsx')

async function open(mode: string, width: number, height: number) {
  await browser.session.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false
  })
  const start = browser.session.runtimeErrors.length
  await browser.session.navigate(`${browser.origin}?mode=${mode}`)
  await waitForFixture(
    'Shop dots fixture',
    () => browser.evaluate<boolean>("Boolean(document.querySelector('main button'))"),
    Boolean,
    () => browser.evaluate('new Promise(resolve => requestAnimationFrame(resolve))'),
    () => browser.session.runtimeErrors.slice(start)
  )
}

type Geometry = {
  scale: number
  reserved: number
  bottom: number | null
  dot: number | null
  pill: number | null
  gap: number | null
  target: number[] | null
  pages: number
  current: string | null
  label: string | null
  card: number[]
  viewport: number
  arrow: number[] | null
}

function measure(selector: string) {
  return browser.evaluate<Geometry>(`(() => {
    const rail = document.querySelector(${JSON.stringify(selector)})
    const viewport = rail.firstElementChild
    const card = viewport.firstElementChild.firstElementChild
    const dotRow = rail.querySelector(':scope > :has(> button[aria-current])')
    const active = dotRow?.querySelector('[aria-current="true"]')
    const dot = dotRow?.querySelector('button:not([aria-current])')
    const arrow = rail.querySelector('button[aria-label="Next"]')
    const scale = Number(getComputedStyle(document.documentElement).getPropertyValue('--ui-scale'))
    const rect = element => element.getBoundingClientRect()
    const css = value => Math.round(value / scale * 10) / 10
    const target = dot && getComputedStyle(dot, '::after')
    const inset = name => parseFloat(target?.[name]) || 0
    return {
      scale, reserved: css(rect(rail).bottom - rect(card).bottom),
      bottom: dotRow ? css(rect(rail).bottom - rect(dotRow).bottom) : null,
      dot: dot ? css(rect(dot).width) : null, pill: active ? css(rect(active).width) : null,
      gap: dotRow ? parseFloat(getComputedStyle(dotRow).gap) : null,
      target: dot ? [css(rect(dot).width) - inset('left') - inset('right'), css(rect(dot).height) - inset('top') - inset('bottom')] : null,
      pages: dotRow?.children.length ?? 0, current: active?.getAttribute('aria-label') ?? null,
      label: dotRow?.getAttribute('aria-label') ?? null,
      card: [css(rect(card).width), css(rect(card).height)],
      viewport: css(rect(viewport).width),
      arrow: arrow ? [css(rect(arrow).width), css(rect(arrow).height), css(rect(arrow).top - rect(rail).top)] : null
    }
  })()`)
}

function record(mode: string, geometry: Geometry) {
  const path = process.env.SHOP_DOTS_MEASURE
  if (path) appendFileSync(path, JSON.stringify({ mode, ...geometry }) + '\n')
}

describe('when Shop Home draws the Outfits rail in the scaled HUD', () => {
  it.each([
    ['wide', 1280, 720],
    ['narrow', 800, 600]
  ] as const)(
    'should reserve 54px and place the shared dots 10px from its bottom in the %s layout',
    async (mode, width, height) => {
      await open(mode, width, height)
      const geometry = await measure('#shop [aria-labelledby="shop-home-outfits"] > div')
      record(mode, geometry)
      expect(geometry).toMatchObject({
        reserved: 54,
        bottom: 10,
        dot: 14,
        pill: 40,
        gap: 10,
        target: [24, 24],
        label: 'Outfits pages',
        current: 'Outfits page 1'
      })
      expect(geometry.pages).toBeGreaterThan(1)
      expect(
        await browser.evaluate<string[]>(`(() => {
        const dot = document.querySelector('[aria-label="Outfits page 2"]')
        const box = dot.getBoundingClientRect()
        const scale = Number(getComputedStyle(document.documentElement).getPropertyValue('--ui-scale'))
        const x = box.left + box.width / 2, y = box.top + box.height / 2
        return [[x - 9 * scale, y], [x + 9 * scale, y], [x, y - 9 * scale], [x, y + 9 * scale]]
          .map(([x, y]) => { const hit = document.elementFromPoint(x, y); return hit === dot ? 'dot' : hit?.outerHTML.slice(0, 100) ?? 'none' })
      })()`)
      ).toEqual(['dot', 'dot', 'dot', 'dot'])
    }
  )

  it.each([
    ['none', 'var(--dcl-primary-alt-primary-alt)'],
    ['active', 'Highlight']
  ] as const)(
    "should outline the dot Tab reaches in the rail's focus colour, or the system's when forced colours are %s",
    async (forced, colour) => {
      await open('wide', 1280, 720)
      await browser.session.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'forced-colors', value: forced }]
      })
      try {
        await browser.evaluate(`document.querySelector('[aria-label="Outfits page 1"]').focus()`)
        for (const type of ['keyDown', 'keyUp'] as const)
          await browser.session.send('Input.dispatchKeyEvent', {
            type,
            key: 'Tab',
            code: 'Tab',
            windowsVirtualKeyCode: 9
          })
        const focus = await browser.evaluate<{
          name: string | null
          visible: boolean
          outline: string
          expected: string
        }>(`(() => {
          const dot = document.activeElement
          const probe = document.createElement('span')
          probe.style.forcedColorAdjust = 'none'
          probe.style.color = ${JSON.stringify(colour)}
          document.body.append(probe)
          const expected = getComputedStyle(probe).color
          probe.remove()
          const style = getComputedStyle(dot)
          return { name: dot.getAttribute('aria-label'), visible: dot.matches(':focus-visible'),
            outline: [style.outlineStyle, style.outlineWidth, style.outlineColor].join(' '), expected }
        })()`)
        expect(focus).toMatchObject({
          name: 'Outfits page 2',
          visible: true,
          outline: `solid 2px ${focus.expected}`
        })
      } finally {
        await browser.session.send('Emulation.setEmulatedMedia', { features: [] })
      }
    }
  )

  it('should keep Trending and New as arrows-only rails with no dots reservation', async () => {
    await open('wide', 1280, 720)
    for (const name of ['Trending', 'New']) {
      const geometry = await measure(`[aria-label="${name}"] > div:last-child`)
      record(name, geometry)
      expect(geometry).toMatchObject({ reserved: 0, bottom: null, pages: 0 })
      expect(geometry.arrow?.slice(0, 2)).toEqual([31, 40])
    }
  })

  it('should reserve the same space when all the outfits fit and render no dots', async () => {
    await open('single', 1280, 720)
    const geometry = await measure('#shop [aria-labelledby="shop-home-outfits"] > div')
    record('single', geometry)
    expect(geometry).toMatchObject({ reserved: 54, bottom: null, pages: 0 })
    expect(
      await browser.evaluate(`document.querySelectorAll('#shop [data-appearance="lobby"]').length`)
    ).toBe(0)
  })
})

describe('when the gallery and HUD showcase draw the original rail variants', () => {
  it('should preserve the default dots and the arrows-only geometry', async () => {
    await open('gallery', 1280, 720)
    for (const id of ['default', 'showcase', 'no-dots']) {
      const geometry = await measure(`#${id} > div`)
      record(id, geometry)
      expect(geometry.arrow?.slice(0, 2)).toEqual([31, 40])
      expect(geometry).toMatchObject(
        id === 'no-dots'
          ? { reserved: 0, pages: 0 }
          : {
              reserved: 16,
              bottom: 0,
              dot: 8,
              pill: 24,
              gap: 4,
              target: [8, 8],
              pages: 3
            }
      )
    }
  })
})
