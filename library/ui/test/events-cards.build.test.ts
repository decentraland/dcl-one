import type { ViteDevServer } from 'vite'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { findBrowser, openSession } from '../figma/review/scripts/capture-browser.mjs'
import { serveConsumerPage } from './consumer-page.helpers'
import { HARNESS_START_TIMEOUT } from './harness-timeout'

let server: ViteDevServer
let disruptions: string[] = []
let session: Awaited<ReturnType<typeof openSession>>

async function evaluate<T = unknown>(expression: string): Promise<T> {
  const result = (await session.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  })) as {
    result: { value: T }
    exceptionDetails?: { text: string; exception?: { description?: string } }
  }
  if (result.exceptionDetails)
    throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
  return result.result.value
}

beforeAll(async () => {
  ;({ server, disruptions } = await serveConsumerPage(
    'test/consumer/events-cards-browser.tsx',
    '<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;background:#21102f}main{margin:0 auto;padding:0 32px;max-width:1280px}[data-day],[data-live-day],[data-live-small]{width:300px}[data-calendar]{width:360px}</style>'
  ))
  session = await openSession(await findBrowser())
}, HARNESS_START_TIMEOUT)

afterAll(async () => {
  try {
    await session?.close()
  } finally {
    await server?.close()
  }
})

const rect = (selector: string) =>
  evaluate<{ width: number; height: number; x: number; y: number }>(
    `document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect().toJSON()`
  )
const hover = async (selector: string) => {
  await evaluate(
    `document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'center'})`
  )
  const box = await rect(selector)
  await session.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: box.x + box.width / 2,
    y: box.y + box.height / 2
  })
  await evaluate(`new Promise(r=>setTimeout(r,350))`)
}
const LIVE_NOW = 'main > section[aria-labelledby]:first-of-type'
const LIVE_NOW_CARD = LIVE_NOW + ' article[class*="isLive"]'
const UPCOMING = 'article[class*="small"]:not([class*="isLive"])'

describe('when Events cards reveal their controls', () => {
  // Turning touch emulation off gives the open document the host's own hover and pointer media; only the next
  // document gets the capture browser's desktop defaults. Tests reset input here, before navigating, never after.
  beforeEach(async () => {
    await session.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false
    })
    await session.send('Emulation.setTouchEmulationEnabled', {
      enabled: false,
      configuration: 'desktop'
    })
    await session.navigate(server.resolvedUrls!.local[0]!)
    await session.send('Page.bringToFront')
    await evaluate(
      `(async()=>{for(let n=0;n<100 && (document.querySelectorAll('article').length!==16||document.querySelectorAll(${JSON.stringify(LIVE_NOW_CARD)}).length!==2);n++)await new Promise(r=>setTimeout(r,100));await document.fonts.ready})()`
    )
    await evaluate(`document.activeElement?.blur();scrollTo(0,0)`)
    await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 })
  })

  it.each([390, 1440])(
    'should keep Live Now and the next section stable at %ipx',
    async (width) => {
      await session.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: false
      })
      await evaluate(`scrollTo(0,0);document.activeElement?.blur()`)
      await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 })
      const selector = LIVE_NOW_CARD
      const shadow = () =>
        evaluate<string>(
          `getComputedStyle(document.querySelector(${JSON.stringify(selector)})).boxShadow`
        )
      const restingShadow = await shadow()
      const before = await rect(selector)
      const sectionBefore = await rect('section[aria-labelledby]:nth-of-type(2)')
      await hover(selector)
      const after = await rect(selector)
      const sectionAfter = await rect('section[aria-labelledby]:nth-of-type(2)')
      expect(await shadow()).toBe(restingShadow)
      expect(after.width).toBeCloseTo(before.width, 1)
      expect(after.height).toBeCloseTo(before.height, 1)
      expect(sectionAfter.y - after.y).toBeCloseTo(sectionBefore.y - before.y, 1)
    }
  )
  // The design's open text block (160px, centred) leaves 13.5px under JUMP IN with the 24px phone time
  // tag and 12.5px with the 26px desktop one; at 390px the row is open without hover.
  it.each([
    { width: 390, hovered: false, title: 9.5, bottom: 13.5 },
    { width: 1440, hovered: true, title: 8.5, bottom: 12.5 }
  ])(
    'should keep JUMP IN $bottom px above the Live Now card edge at $width px',
    async ({ width, hovered, title, bottom }) => {
      await session.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: false
      })
      await evaluate(`scrollTo(0,0);document.activeElement?.blur()`)
      if (hovered) await hover(LIVE_NOW_CARD)
      const inset = await evaluate<{ title: number; bottom: number }>(`(() => {
        const card = document.querySelector(${JSON.stringify(LIVE_NOW_CARD)})
        const box = el => el.getBoundingClientRect()
        return {
          title: box(card.querySelector('h3')).top - box(card.querySelector('[class*="body"]')).top,
          bottom: box(card).bottom - box(card.querySelector('a[href^="/play"]')).bottom
        }
      })()`)
      expect(inset.title).toBeCloseTo(title, 1)
      expect(inset.bottom).toBeCloseTo(bottom, 1)
    }
  )
  it.each([390, 1024, 1440, 1920, 2560, 3200])(
    'should hold the Live Now cards and the Genesis Plaza fallback to the 629px desktop cap at %ipx',
    async (width) => {
      await session.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: false
      })
      // The page's own column is 1280px; the cap must hold however wide the host lets the rail grow.
      await evaluate(`document.querySelector('main').style.maxWidth='none';scrollTo(0,0)`)
      const size = (selector: string) =>
        evaluate<{ card: [number, number]; cover: number }[]>(
          `[...document.querySelectorAll(${JSON.stringify(selector)})].map(card=>{const r=card.getBoundingClientRect();return {card:[r.width,r.height],cover:card.querySelector('img').closest('[class*="media"]').getBoundingClientRect().height}})`
        )
      try {
        const events = await size(LIVE_NOW_CARD)
        const [fallback] = await size('[data-live-fallback] article')
        expect(events).toHaveLength(2)
        expect(fallback).toBeDefined()
        for (const { card, cover } of [...events, fallback!]) {
          expect(card[0]).toBeLessThanOrEqual(629.5)
          expect(cover).toBeLessThanOrEqual((629 * 9) / 16 + 0.5)
        }
        // The fallback shares the event cards' frame: the same 16:9 cover and, where the body holds no
        // revealed actions row, the same body. Below 768px it lacks only the events' time row.
        expect(fallback!.cover / fallback!.card[0]).toBeCloseTo(
          events[0]!.cover / events[0]!.card[0],
          2
        )
        if (width >= 768)
          expect(fallback!.card[1] - fallback!.cover).toBeCloseTo(
            events[0]!.card[1] - events[0]!.cover,
            0
          )
        expect(
          await evaluate(
            `/\\bLIVE\\b/.test(document.querySelector('[data-live-fallback]').innerText)`
          )
        ).toBe(false)
      } finally {
        await evaluate(`document.querySelector('main').style.maxWidth=''`)
      }
    }
  )
  it('should draw Genesis Plaza on the live surface without live metadata, the size of an event card', async () => {
    await session.send('Emulation.setDeviceMetricsOverride', {
      width: 1920,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false
    })
    await evaluate(`document.querySelector('main').style.maxWidth='none';scrollTo(0,0)`)
    try {
      const card = await evaluate<{
        live: boolean
        surface: string
        eventSurface: string
        text: string
        times: number
        jump: string | null
        size: [number, number]
        event: [number, number]
      }>(
        `(()=>{const f=document.querySelector('[data-live-fallback] article'),e=document.querySelector(${JSON.stringify(LIVE_NOW_CARD)}),box=el=>{const r=el.getBoundingClientRect();return [r.width,r.height]};return {live:/isLive/.test(f.className),surface:getComputedStyle(f).backgroundColor,eventSurface:getComputedStyle(e).backgroundColor,text:f.innerText,times:f.querySelectorAll('time').length,jump:f.querySelector('a[aria-label^="Jump in"]')?.getAttribute('href')??null,size:box(f),event:box(e)}})()`
      )
      expect(card.live).toBe(true)
      expect(card.surface).toBe(card.eventSurface)
      expect(card.text).not.toMatch(/\bLIVE\b|online|Started|Tomorrow/)
      expect(card.times).toBe(0)
      expect(card.jump).toBe('/play?position=0%2C0')
      expect(card.size[0]).toBeCloseTo(card.event[0], 0)
      expect(card.size[1]).toBeCloseTo(card.event[1], 0)
    } finally {
      await evaluate(`document.querySelector('main').style.maxWidth=''`)
    }
  })
  it.each(['[data-day] article', '[data-live-fallback] article'])(
    'should keep the actions unclipped while they fade out after the pointer leaves %s',
    async (selector) => {
      await session.send('Emulation.setDeviceMetricsOverride', {
        width: 1440,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: false
      })
      await evaluate(`document.activeElement?.blur()`)
      const overflow = () =>
        evaluate<string>(
          `getComputedStyle(document.querySelector(${JSON.stringify(selector)}).querySelector('[class*="showOnHover"] [class*="revealInner"]')).overflow`
        )
      await hover(selector)
      expect(await overflow()).toBe('visible')
      await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 })
      await evaluate(`new Promise(r=>setTimeout(r,60))`)
      expect(await overflow()).toBe('visible')
      await evaluate(`new Promise(r=>setTimeout(r,400))`)
      expect(await overflow()).toBe('hidden')
    }
  )
  it('should open the actions under the time without resizing the day card on hover and focus', async () => {
    await session.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false
    })
    await evaluate(`document.activeElement?.blur()`)
    expect(await evaluate(`matchMedia('(hover: hover)').matches`)).toBe(true)
    await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 })
    const selector = '[data-day] article'
    const before = await rect(selector)
    await hover(selector)
    const after = await rect(selector)
    expect(after.width).toBeCloseTo(before.width, 1)
    expect(after.height).toBeCloseTo(before.height, 1)
    const state = await evaluate<{
      opacity: string
      time: string
      buttons: number
      sizes: number[]
      timeAboveActions: boolean
    }>(
      `(()=>{const card=document.querySelector(${JSON.stringify(selector)}),row=card.querySelector('[class*="showOnHover"]'),time=card.querySelector('[class*="time"]'),buttons=[...card.querySelectorAll('button,a[aria-label*="calendar"]')];return {opacity:getComputedStyle(row).opacity,time:getComputedStyle(time).opacity,buttons:buttons.length,sizes:buttons.map(b=>b.getBoundingClientRect().height),timeAboveActions:time.getBoundingClientRect().bottom<=buttons[0].getBoundingClientRect().top}})()`
    )
    expect(state).toEqual({
      opacity: '1',
      time: '1',
      buttons: 3,
      sizes: [48, 48, 48],
      timeAboveActions: true
    })
    await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 })
    await evaluate(
      `document.querySelector(${JSON.stringify(selector)}).querySelector('h3 a').focus()`
    )
    // Leaving the card starts the fold; focus reverses it from wherever it is, so read it once it ends.
    expect(
      await evaluate(
        `(async()=>{const row=document.querySelector(${JSON.stringify(selector)}).querySelector('[class*="showOnHover"]');await new Promise(r=>setTimeout(r,50));await Promise.all(row.getAnimations().map(a=>a.finished));return getComputedStyle(row).opacity})()`
      )
    ).toBe('1')
    expect((await rect(selector)).height).toBeCloseTo(before.height, 1)
  })
  describe('and a live event is in the desktop day column', () => {
    it('should yield the lower part of the cover to JUMP IN on hover, keeping the card in place', async () => {
      const card = '[data-live-day] article'
      const cover = card + ' [class*="cover"]'
      const before = await rect(card)
      const originalCover = await rect(cover)
      await hover(card)
      const after = await rect(card)
      expect(after.width).toBe(before.width)
      expect(after.height).toBeCloseTo(before.height, 1)
      expect((await rect(cover)).height).toBeCloseTo(originalCover.height - 64, 1)
      expect(await evaluate(`document.querySelector('${card} time').textContent`)).toBe(
        'Tomorrow at noon'
      )
      expect(await evaluate(`getComputedStyle(document.querySelector('${card}')).boxShadow`)).toBe(
        'none'
      )
      expect(
        await evaluate(`(() => {
          const link = document.querySelector('${card} a[href^="/play"]')
          const r = link.getBoundingClientRect()
          return r.height === 48 && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('a') === link
        })()`)
      ).toBe(true)
    })
  })

  describe('and All Events cards sit inside a scrolling day column', () => {
    const column = '[data-calendar] ul[aria-label="Events for Today"]'
    const live = column + ' li:first-child article'
    const future = column + ' li:nth-child(2) article'

    describe('and the first cover expands above a stationary pointer', () => {
      it('should keep the live accent and the card steady under a stationary pointer', async () => {
        await evaluate(`document.querySelector('${column}').scrollIntoView({block:'center'})`)
        const box = await rect(live)
        await session.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: box.x + box.width / 2,
          y: box.y + 40
        })
        const result = await evaluate<{
          heights: number[]
          accent: string
          shadow: string
        }>(`(async () => {
        const card = document.querySelector('${live}')
        const heights = []
        for (let i = 0; i < 8; i++) {
          await new Promise(resolve => setTimeout(resolve, 55))
          heights.push(card.getBoundingClientRect().height)
        }
        return { heights, accent: getComputedStyle(card, '::before').width, shadow: getComputedStyle(card).boxShadow }
      })()`)
        expect(result.accent).toBe('5px')
        expect(result.shadow).toBe('none')
        expect(new Set(result.heights).size).toBe(1)
        expect(result.heights[0]).toBeCloseTo(box.height, 1)
        expect((await rect(live)).x).toBe(box.x)
      })
    })

    it('should show the future hover state with the card partly clipped by the column, without a line around it', async () => {
      await evaluate(`(() => {
        const column = document.querySelector('${column}')
        column.scrollIntoView({block:'center'})
        const card = document.querySelector('${future}')
        column.scrollTop = card.getBoundingClientRect().top - column.getBoundingClientRect().top + 12
      })()`)
      const before = await rect(future)
      const bounds = await rect(column)
      expect(before.y).toBeLessThan(bounds.y)
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: before.x + before.width / 2,
        y: bounds.y + 20
      })
      // The reveal runs the card's motion: wait for it to end, whatever its length.
      await evaluate(`(async () => {
        await new Promise(resolve => setTimeout(resolve, 50))
        const row = document.querySelector('${future} [class*="_actions_"]')
        await Promise.all(row.getAnimations().map(animation => animation.finished))
      })()`)
      expect(await rect(future)).toEqual(before)
      expect(
        await evaluate(`(() => {
          const card = document.querySelector('${future}')
          return {
            hovered: card.matches(':hover'),
            actions: getComputedStyle(card.querySelector('[class*="_actions_"]')).opacity,
            shadow: getComputedStyle(card).boxShadow,
            outline: getComputedStyle(card).outlineStyle
          }
        })()`)
      ).toEqual({ hovered: true, actions: '1', shadow: 'none', outline: 'none' })
      expect(
        await evaluate(`getComputedStyle(document.querySelector('${column}')).overflowY`)
      ).toBe('auto')
    })

    it.each(['hover', 'keyboard focus'])(
      'should fit the reminder label before the calendar action on %s',
      async (interaction) => {
        if (interaction === 'hover') {
          await hover(future)
        } else {
          await evaluate(`document.querySelector('${future} h3 a').focus()`)
          for (let i = 0; i < 2; i++) {
            await session.send('Input.dispatchKeyEvent', {
              type: 'rawKeyDown',
              key: 'Tab',
              code: 'Tab'
            })
            await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab' })
          }
          expect(await evaluate(`document.activeElement.getAttribute('aria-label')`)).toBe(
            'Remind me: Future event 1'
          )
        }

        const layout = await evaluate(`(async () => {
          const card = document.querySelector('${future}')
          const button = card.querySelector('button[aria-label^="Remind me:"]')
          const row = button.parentElement
          await Promise.all(row.getAnimations().map(animation => animation.finished))
          const label = button.lastElementChild.getBoundingClientRect()
          const bounds = button.getBoundingClientRect()
          const calendar = card.querySelector('a[aria-label^="Add to calendar:"]').getBoundingClientRect()
          return {
            visible: getComputedStyle(row).opacity === '1',
            fitsButton: label.width > 0 && label.left >= bounds.left && label.right <= bounds.right,
            beforeCalendar: label.right <= calendar.left
          }
        })()`)
        expect(layout).toEqual({ visible: true, fitsButton: true, beforeCalendar: true })
      }
    )

    it('should keep all three future actions inside a narrow desktop day card', async () => {
      await evaluate(`document.querySelector('[data-calendar]').style.width = '208px'`)
      await hover(future)
      const fits = await evaluate(`(() => {
        const card = document.querySelector('${future}')
        const button = card.querySelector('button[aria-pressed]')
        const row = button.parentElement
        const label = button.lastElementChild
        const bounds = card.getBoundingClientRect()
        const controls = [...row.querySelectorAll('a, button')]
        return getComputedStyle(label).display === 'none' && button.getAttribute('aria-label')?.includes('Remind me') &&
          controls.length === 3 && controls.every((control) => {
            const target = control.getBoundingClientRect()
            return target.width >= 44 && target.height >= 44 && target.left >= bounds.left && target.right <= bounds.right
          })
      })()`)
      expect(fits).toBe(true)
    })

    it('should reach the live card and Jump In by keyboard with a visible focus outline', async () => {
      const cardLink = live + ' h3 a'
      await evaluate(`document.querySelector('${cardLink}').focus()`)
      await session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab' })
      await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab' })
      await session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab' })
      await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab' })
      expect(await evaluate(`document.activeElement.getAttribute('href')`)).toBe(
        '/play?realm=gallery.dcl.eth'
      )
      expect(await evaluate(`getComputedStyle(document.activeElement).outlineStyle`)).not.toBe(
        'none'
      )
    })
    it('should skip the cover transition with reduced motion enabled', async () => {
      await session.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }]
      })
      try {
        await hover(live)
        const cover = live + ' [class*="media"]'
        expect(
          await evaluate(`getComputedStyle(document.querySelector('${cover}')).transitionDuration`)
        ).toBe('0s')
      } finally {
        await session.send('Emulation.setEmulatedMedia', { features: [] })
      }
    })

    describe('and the viewport is a 390px touch screen', () => {
      it('should use the existing live small card and accessible Jump In', async () => {
        await session.send('Emulation.setDeviceMetricsOverride', {
          width: 390,
          height: 900,
          deviceScaleFactor: 1,
          mobile: true
        })
        await session.send('Emulation.setTouchEmulationEnabled', { enabled: true })
        await session.navigate(server.resolvedUrls!.local[0]!)
        const state = await evaluate(`(async () => {
        for (let i = 0; i < 100 && !document.querySelector('${live}'); i++) await new Promise(resolve => setTimeout(resolve, 25))
        const card = document.querySelector('${live}')
        const image = card.querySelector('[class*="media"]').getBoundingClientRect()
        const launch = card.querySelector('a[href^="/play"]')
        return {
          small: card.className.includes('small'),
          hover: matchMedia('(hover: hover)').matches,
          flush: image.height === card.getBoundingClientRect().height,
          action: launch.getAttribute('href'),
          visible: launch.getBoundingClientRect().width > 0 && launch.getBoundingClientRect().height > 0
        }
      })()`)
        expect(state).toEqual({
          small: true,
          hover: false,
          flush: true,
          action: '/play?realm=gallery.dcl.eth',
          visible: true
        })
      })

      it('should put the phone day list and Upcoming covers first while the standalone card keeps its trailing cover', async () => {
        await session.send('Emulation.setDeviceMetricsOverride', {
          width: 390,
          height: 900,
          deviceScaleFactor: 1,
          mobile: true
        })
        await session.send('Emulation.setTouchEmulationEnabled', { enabled: true })
        await session.navigate(server.resolvedUrls!.local[0]!)
        await evaluate(
          `(async () => { for (let i = 0; i < 100 && !document.querySelector('[data-calendar] article'); i++) await new Promise(resolve => setTimeout(resolve, 25)) })()`
        )
        const cards = await evaluate<
          {
            standalone: boolean
            live: boolean
            coverFirst: boolean
            coverLast: boolean
            gap: number
            bar: string | null
          }[]
        >(`[...document.querySelectorAll('article[class*="small"]')].map((card) => {
          const box = card.getBoundingClientRect()
          const cover = card.querySelector('[class*="_media_"]').getBoundingClientRect()
          const text = card.querySelector('[class*="_body_"]').getBoundingClientRect()
          const live = card.className.includes('isLive')
          const bar = getComputedStyle(card, '::before')
          return {
            standalone: Boolean(card.closest('[data-live-small]')),
            live,
            coverFirst: cover.left === box.left && text.left >= cover.right,
            // The small card's leading inset mirrored: the design's 18px, closing to 12px in a card under 340px.
            gap: Math.round(card.querySelector('h3').getBoundingClientRect().left - cover.right),
            coverLast: cover.right === box.right && text.right <= cover.left,
            bar: live ? (parseFloat(bar.left) === 0 ? 'start' : parseFloat(bar.left) === box.width - 5 ? 'end' : bar.left) : null
          }
        })`)
        const phoneCards = cards.filter((card) => !card.standalone)
        const standalone = cards.filter((card) => card.standalone)
        expect(phoneCards.length).toBeGreaterThan(1)
        expect(standalone).toHaveLength(1)
        for (const card of phoneCards) {
          expect(card).toMatchObject({ coverFirst: true, coverLast: false })
          expect(card.gap).toBeGreaterThanOrEqual(12)
          expect(card.gap).toBeLessThanOrEqual(18)
          if (card.live) expect(card.bar).toBe('end')
        }
        expect(standalone[0]).toMatchObject({
          live: true,
          coverFirst: false,
          coverLast: true,
          bar: 'start'
        })
        expect(phoneCards.some((card) => card.live)).toBe(true)
      })

      // A small card's layout at a width: the cover's box, and the actions' rows.
      const smallLayout = (selector: string) =>
        evaluate<{
          cover: { width: number; height: number }
          card: number
          rows: number[]
          count: number
          inside: boolean
          clear: boolean
          truncated: boolean
        }>(`(() => {
          const card = document.querySelector(${JSON.stringify(selector)})
          const box = card.getBoundingClientRect()
          const cover = card.querySelector('[class*="_media_"]').getBoundingClientRect()
          const actions = [...card.querySelectorAll('[class*="showOnHover"] :is(a, button)')].map((el) => el.getBoundingClientRect())
          return {
            cover: { width: Math.round(cover.width * 10) / 10, height: Math.round(cover.height * 10) / 10 },
            card: Math.round(box.height),
            rows: [...new Set(actions.map((action) => Math.round(action.top)))],
            count: actions.length,
            truncated: (() => { const title = card.querySelector('h3'); return title.scrollWidth > title.clientWidth })(),
            inside: actions.every((action) => action.left >= box.left && action.right <= box.right + 0.5),
            // Every action on the text's side of the cover.
            clear: actions.every((action) => cover.left > box.left + 1 ? action.right <= cover.left + 0.5 : action.left >= cover.right - 0.5)
          }
        })()`)
      // A 390px touch screen, freshly loaded, so each case stands alone.
      const phone = async () => {
        await session.send('Emulation.setDeviceMetricsOverride', {
          width: 390,
          height: 900,
          deviceScaleFactor: 1,
          mobile: true
        })
        await session.send('Emulation.setTouchEmulationEnabled', { enabled: true })
        await session.navigate(server.resolvedUrls!.local[0]!)
        await evaluate(
          `(async () => { for (let i = 0; i < 100 && !document.querySelector('[data-live-small] article'); i++) await new Promise(resolve => setTimeout(resolve, 25)) })()`
        )
      }
      const expectFits = (layout: Awaited<ReturnType<typeof smallLayout>>, actions: number) => {
        expect(layout.cover.width).toBeGreaterThanOrEqual(layout.cover.height)
        // A square: wider than tall only by subpixel rounding.
        expect(layout.cover.width - layout.cover.height).toBeLessThanOrEqual(0.5)
        expect(layout.cover.height).toBeGreaterThanOrEqual(40)
        expect(layout.cover.width).toBeLessThanOrEqual(135)
        expect(layout.cover.height).toBeLessThanOrEqual(layout.card)
        expect(layout.count).toBe(actions)
        expect(layout.rows).toHaveLength(1)
        expect(layout.inside).toBe(true)
        expect(layout.clear).toBe(true)
      }
      const LONG =
        'A deliberately very long live event title that must end in an ellipsis beside the cover'

      it.each([288, 300, 320, 340])(
        'should keep a live card at %ipx with a square or wider cover and share beside JUMP IN',
        async (width) => {
          await phone()
          await evaluate(`(() => {
            const host = document.querySelector('[data-live-small]')
            host.style.width = '${width}px'
            host.querySelector('h3 a').textContent = ${JSON.stringify(LONG)}
          })()`)
          const layout = await smallLayout('[data-live-small] article')
          expectFits(layout, 2)
          expect(layout.truncated).toBe(true)
        }
      )

      it.each([288, 300, 320, 340])(
        'should keep an upcoming card at %ipx with a square or wider cover and its three actions on one row',
        async (width) => {
          await phone()
          await evaluate(`(() => {
            const host = document.querySelector('[data-live-small]')
            host.style.width = ''
            const card = document.querySelector('${UPCOMING}')
            card.parentElement.style.width = '${width}px'
            card.parentElement.style.flex = 'none'
            card.querySelector('h3 a').textContent = ${JSON.stringify(LONG)}
          })()`)
          const layout = await smallLayout(UPCOMING)
          expectFits(layout, 3)
          expect(layout.truncated).toBe(true)
        }
      )

      it('should keep every phone list card of a 320px phone square-covered with one row of actions', async () => {
        await session.send('Emulation.setDeviceMetricsOverride', {
          width: 390,
          height: 900,
          deviceScaleFactor: 1,
          mobile: true
        })
        await session.navigate(server.resolvedUrls!.local[0]!)
        await evaluate(
          `(async () => { for (let i = 0; i < 100 && !document.querySelector('[data-calendar] article'); i++) await new Promise(resolve => setTimeout(resolve, 25)) })()`
        )
        // The fixture pins the calendar at 360px. On a 320px phone it has the whole screen, and its list
        // cards are 288px wide; the fixture page's own 32px insets would leave less than any phone does.
        await evaluate(`document.querySelector('[data-calendar]').style.width = '320px'`)
        const cards = await evaluate<{ width: number; live: boolean }[]>(
          `[...document.querySelectorAll('[data-calendar] article')].map((card) => ({ width: card.getBoundingClientRect().width, live: card.className.includes('isLive') }))`
        )
        expect(cards.length).toBeGreaterThan(1)
        expect(cards.every((card) => card.width === 288)).toBe(true)
        for (const [index, card] of cards.entries()) {
          const layout = await smallLayout(`[data-calendar] li:nth-child(${index + 1}) article`)
          expectFits(layout, card.live ? 2 : 3)
        }
      })

      it('should keep a 300px live card square-covered with share beside JUMP IN on a desktop hover', async () => {
        await session.send('Emulation.setTouchEmulationEnabled', { enabled: false })
        await session.send('Emulation.setDeviceMetricsOverride', {
          width: 1280,
          height: 900,
          deviceScaleFactor: 1,
          mobile: false
        })
        await session.navigate(server.resolvedUrls!.local[0]!)
        await evaluate(
          `(async () => { for (let i = 0; i < 100 && !document.querySelector('[data-live-small] article'); i++) await new Promise(resolve => setTimeout(resolve, 25)) })()`
        )
        await evaluate(`(() => {
          const host = document.querySelector('[data-live-small]')
          host.style.width = '300px'
          host.querySelector('h3 a').textContent = ${JSON.stringify(LONG)}
        })()`)
        const rest = await smallLayout('[data-live-small] article')
        await hover('[data-live-small] article')
        const open = await smallLayout('[data-live-small] article')
        expectFits(open, 2)
        // Hover reveals the row without resizing the cover.
        expect(open.cover).toEqual(rest.cover)
      })
    })
  })

  it('should open the event detail from the cover of a small card under a desktop pointer', async () => {
    await hover(UPCOMING)
    const media = await rect(UPCOMING + ' [class*="_media_"]')
    expect(
      await evaluate(
        `document.elementFromPoint(${media.x + media.width / 2}, ${media.y + media.height / 2})?.closest('a')?.getAttribute('href')`
      )
    ).toBe('/events?id=event')
  })

  it('should open the event detail from the visible image of a large card', async () => {
    const card = '[data-live-day] article'
    await hover(card)
    const media = await rect(card + ' [class*="_media_"]')
    expect(
      await evaluate(
        `document.elementFromPoint(${media.x + media.width / 2}, ${media.y + 12})?.closest('a')?.getAttribute('href')`
      )
    ).toBe('/events?id=event')
  })

  it('should deliver pointer presses to the reminder and share controls on a large card', async () => {
    await hover('[data-day] article')
    await evaluate(`Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText: async () => {} }
    })`)
    for (const label of ['Remind me', 'Share']) {
      const selector = '[data-day] button[aria-label^="' + label + '"]'
      const box = await rect(selector)
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
      await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
      for (const type of ['mousePressed', 'mouseReleased']) {
        await session.send('Input.dispatchMouseEvent', {
          type,
          ...point,
          button: 'left',
          clickCount: 1
        })
      }
      if (label === 'Remind me') {
        expect(
          await evaluate(`document.querySelector('${selector}').getAttribute('aria-pressed')`)
        ).toBe('true')
      } else {
        await evaluate(
          `[...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent === 'Copy link').click()`
        )
        await expect
          .poll(() => evaluate(`document.querySelector('[data-day] [role="status"]').textContent`))
          .toBe('Copied')
      }
    }
  })

  describe.each([
    ['day', '[data-live-day] article'],
    ['small', UPCOMING]
  ])('and the %s card opens its Share menu', (_variant, selector) => {
    const share = `${selector} button[aria-haspopup="menu"]`
    const revealed = () =>
      evaluate<{ opacity: string; coverHeight: number }>(`(() => {
        const card = document.querySelector(${JSON.stringify(share)}).closest('article')
        return {
          opacity: getComputedStyle(card.querySelector('[class*="showOnHover"]')).opacity,
          coverHeight: card.querySelector('[class*="_cover_"]').getBoundingClientRect().height
        }
      })()`)

    it.each(['pointer', 'keyboard'])(
      'should keep the action row and cover in place with the %s outside the card',
      async (input) => {
        if (input === 'pointer') {
          await hover(selector)
        } else {
          await evaluate(`document.querySelector(${JSON.stringify(share)}).focus()`)
          await evaluate('new Promise(resolve => setTimeout(resolve, 350))')
        }
        const before = await revealed()
        expect(before.opacity).toBe('1')
        expect(before.coverHeight).toBeGreaterThan(0)

        if (input === 'pointer') {
          const button = await rect(share)
          for (const type of ['mousePressed', 'mouseReleased']) {
            await session.send('Input.dispatchMouseEvent', {
              type,
              x: button.x + button.width / 2,
              y: button.y + button.height / 2,
              button: 'left',
              clickCount: 1
            })
          }
        } else {
          await session.send('Input.dispatchKeyEvent', {
            type: 'keyDown',
            key: 'Enter',
            code: 'Enter',
            windowsVirtualKeyCode: 13,
            nativeVirtualKeyCode: 13,
            text: '\r'
          })
          await session.send('Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: 'Enter',
            code: 'Enter'
          })
        }

        const item = '[role="menu"] [role="menuitem"]'
        await expect.poll(() => evaluate(`Boolean(document.querySelector('${item}'))`)).toBe(true)
        if (input === 'pointer') {
          const menu = await rect(item)
          await session.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: menu.x + menu.width / 2,
            y: menu.y + menu.height / 2
          })
        }
        await evaluate('new Promise(resolve => setTimeout(resolve, 350))')

        expect(
          await evaluate(`(() => {
            const trigger = document.querySelector(${JSON.stringify(share)})
            const card = trigger.closest('article')
            return {
              expanded: trigger.getAttribute('aria-expanded'),
              hoveringCard: card.matches(':hover'),
              focusInMenu: !!document.activeElement.closest('[role="menu"]')
            }
          })()`)
        ).toEqual({ expanded: 'true', hoveringCard: false, focusInMenu: true })
        expect(await revealed()).toEqual(before)
      }
    )
  })

  describe('and the card link is copied', () => {
    it('should visibly announce success and let the user retry after a denial', async () => {
      await hover('[data-day] article')
      expect(
        await evaluate(`(async () => {
          const card = document.querySelector('[data-day] article')
          const copy = card.querySelector('button[aria-label^="Share"]')
          const notice = card.querySelector('[role="status"]')
          let url
          Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: async (text) => { url = text; throw new DOMException('Denied', 'NotAllowedError') } }
          })
          const feedback = async (expected) => {
            for (let i = 0; i < 40; i++) {
              const tip = document.getElementById(copy.getAttribute('aria-describedby'))
              if (tip?.textContent === expected && notice.textContent === expected &&
                  getComputedStyle(tip).visibility === 'visible') {
                const box = tip.getBoundingClientRect()
                const anchor = copy.getBoundingClientRect()
                return box.height > 1 && box.bottom <= anchor.top &&
                  Math.abs(box.left + box.width / 2 - anchor.left - anchor.width / 2) < 2
              }
              await new Promise(resolve => setTimeout(resolve, 25))
            }
            return false
          }
          const chooseCopy = async () => {
            copy.click()
            await new Promise(requestAnimationFrame)
            const item = [...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent === 'Copy link')
            item.click()
          }
          await chooseCopy()
          const failure = await feedback("Couldn't copy the link. Try again.")
          navigator.clipboard.writeText = async (text) => { url = text }
          await chooseCopy()
          const success = await feedback('Copied')
          return { failure, success, url: new URL(url).pathname + new URL(url).search }
        })()`)
      ).toEqual({ failure: true, success: true, url: '/events?id=event' })
    })
  })

  describe('and activating an event reminder', () => {
    it('should use the active day card surface for new and saved small reminders and restore it on removal', async () => {
      const saved = 'li:nth-child(2) ' + UPCOMING
      const large = '[data-day] article'
      const appearance = (selector: string) =>
        evaluate<{ surface: string; control: string; icon: string }>(`(() => {
          const card = document.querySelector(${JSON.stringify(selector)})
          const button = card.querySelector('button[aria-pressed]')
          return {
            surface: getComputedStyle(card).background,
            control: getComputedStyle(button).backgroundColor,
            icon: getComputedStyle(button.querySelector('svg')).color
          }
        })()`)
      const toggle = (selector: string) =>
        evaluate(
          `document.querySelector(${JSON.stringify(selector)}).querySelector('button[aria-pressed]').click()`
        )

      // `control` and `icon` read the same pressed or not; they check that both sizes match. `surface`
      // is the field that shows the change.
      const neutral = await appearance(UPCOMING)
      await toggle(large)
      const selected = await appearance(large)
      expect(selected.surface).not.toBe(neutral.surface)
      expect(await appearance(saved)).toEqual(selected)
      await toggle(UPCOMING)
      expect(await appearance(UPCOMING)).toEqual(selected)
      await toggle(UPCOMING)
      expect(await appearance(UPCOMING)).toEqual(neutral)
    })

    it.each([
      ['no-preference', true],
      ['reduce', false]
    ])('should respect prefers-reduced-motion: %s', async (value, animated) => {
      await session.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value }]
      })
      try {
        await hover('[data-day] article')
        expect(
          await evaluate(`(() => {
            const button = document.querySelector('[data-day] button[aria-pressed]')
            button.click()
            return new Promise(resolve => requestAnimationFrame(() => resolve({
              pressed: button.getAttribute('aria-pressed'),
              animated: button.querySelector('svg').getAnimations().length > 0
            })))
          })()`)
        ).toEqual({ pressed: 'true', animated })
      } finally {
        await session.send('Emulation.setEmulatedMedia', { features: [] })
      }
    })
  })

  it('should fold the host and open the small card controls under the time without resizing it', async () => {
    await evaluate(`document.activeElement?.blur()`)
    expect(await evaluate(`matchMedia('(hover: hover)').matches`)).toBe(true)
    const selector = UPCOMING
    const before = await rect(selector)
    await hover(selector)
    const after = await rect(selector)
    expect(after.width).toBeCloseTo(before.width, 1)
    expect(after.height).toBeCloseTo(before.height, 1)
    const state = await evaluate<{ actions: string; host: string; time: string; buttons: number }>(
      `(()=>{const card=document.querySelector(${JSON.stringify(selector)});return {actions:getComputedStyle(card.querySelector('[class*="showOnHover"]')).opacity,host:getComputedStyle(card.querySelector('[class*="hideOnHover"]')).opacity,time:getComputedStyle(card.querySelector('[class*="smallTime"]').closest('[class*="reveal"]')).opacity,buttons:card.querySelectorAll('button,a[aria-label*="calendar"]').length}})()`
    )
    expect(state).toEqual({ actions: '1', host: '0', time: '1', buttons: 3 })
    // The card stays where it is: no lift, no glow, and the design's 135px.
    expect(
      await evaluate(
        `(()=>{const style=getComputedStyle(document.querySelector(${JSON.stringify(selector)}));return [style.transform,style.boxShadow]})()`
      )
    ).toEqual(['none', 'none'])
    expect(after.height).toBe(135)
    // The host folds away under the pointer, so it holds no link a pointer could not reach.
    expect(
      await evaluate(
        `document.querySelector(${JSON.stringify(selector)}).querySelector('[class*="hideOnHover"] a')`
      )
    ).toBeNull()
    await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 })
    await evaluate(
      `document.querySelector(${JSON.stringify(selector)}).querySelector('h3 a').focus()`
    )
    expect(
      await evaluate(
        `(async()=>{const row=document.querySelector(${JSON.stringify(selector)}).querySelector('[class*="showOnHover"]');await Promise.all(row.getAnimations().map(a=>a.finished));return getComputedStyle(row).opacity})()`
      )
    ).toBe('1')
    expect((await rect(selector)).height).toBeCloseTo(before.height, 1)
  })
  it('should swap a live small card host and time for JUMP IN and share on hover', async () => {
    const selector = '[data-live-small] article'
    const before = await rect(selector)
    await hover(selector)
    const after = await rect(selector)
    expect(after.height).toBeCloseTo(before.height, 1)
    const state = await evaluate<{
      folded: string[]
      jump: boolean
      share: boolean
      inside: boolean
    }>(
      `(()=>{const card=document.querySelector(${JSON.stringify(selector)}),r=card.getBoundingClientRect(),jump=card.querySelector('a[aria-label^="Jump in"]'),b=jump.getBoundingClientRect();return {folded:[...card.querySelectorAll('[class*="hideOnHover"]')].map(el=>getComputedStyle(el).opacity),jump:getComputedStyle(jump.closest('[class*="showOnHover"]')).opacity==='1',share:Boolean(card.querySelector('button[aria-label^="Share"]')),inside:b.left>=r.left&&b.right<=r.right&&b.top>=r.top&&b.bottom<=r.bottom}})()`
    )
    expect(state).toEqual({ folded: ['0', '0'], jump: true, share: true, inside: true })
  })
  it.each([390, 768, 1024, 1440])(
    'should keep the title on one line ending in an ellipsis, with and without a creator, at %ipx',
    async (width) => {
      await session.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: width === 390
      })
      if (width === 390)
        await session.send('Emulation.setTouchEmulationEnabled', {
          enabled: true,
          maxTouchPoints: 1
        })
      const titles = await evaluate<
        {
          height: number
          lineHeight: number
          overflow: string
          cut: boolean
          clearOfCover: boolean
          footerInside: boolean
          card: number
        }[]
      >(
        `(()=>[...document.querySelectorAll(${JSON.stringify(UPCOMING)})].map(card=>{const title=card.querySelector('h3'),style=getComputedStyle(title),box=title.getBoundingClientRect(),cover=card.querySelector('[class*="media"]').getBoundingClientRect(),footer=card.querySelector('[class*="showOnHover"]');return {height:box.height,lineHeight:parseFloat(style.lineHeight),overflow:style.textOverflow,cut:title.scrollWidth>title.clientWidth,clearOfCover:innerWidth < 768 ? cover.right<=box.left : box.right<=cover.left,footerInside:footer.getBoundingClientRect().bottom<=card.getBoundingClientRect().bottom,card:card.getBoundingClientRect().height}}))()`
      )
      expect(titles).toHaveLength(2)
      for (const title of titles) {
        expect(title.height).toBeCloseTo(title.lineHeight, 0)
        expect(title.overflow).toBe('ellipsis')
        expect(title.cut).toBe(true)
        expect(title.clearOfCover).toBe(true)
        expect(title.footerInside).toBe(true)
        // On a device that hovers the card is the design's 135px whatever the title's length.
        if (width >= 768) expect(title.card).toBe(135)
      }
    }
  )
  it('should keep desktop controls discoverable before hover and reachable by reverse Tab', async () => {
    await session.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false
    })
    await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 })
    await evaluate(`document.activeElement?.blur()`)
    const tree = (await session.send('Accessibility.getFullAXTree')) as {
      nodes: { ignored: boolean; role?: { value: string }; name?: { value: string } }[]
    }
    expect(
      tree.nodes.some(
        (node) =>
          !node.ignored &&
          node.role?.value === 'button' &&
          node.name?.value.startsWith('Remind me:')
      )
    ).toBe(true)
    await evaluate(
      `document.querySelectorAll(${JSON.stringify(UPCOMING)})[1].querySelector('h3 a').focus()`
    )
    await session.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Tab',
      code: 'Tab',
      modifiers: 8
    })
    await session.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Tab',
      code: 'Tab',
      modifiers: 8
    })
    const focused = await evaluate<{ label: string; first: boolean; opacity: string }>(
      `(()=>{const card=document.querySelector(${JSON.stringify(UPCOMING)});return {label:document.activeElement.getAttribute('aria-label'),first:card.contains(document.activeElement),opacity:getComputedStyle(card.querySelector('[class*="showOnHover"]')).opacity}})()`
    )
    expect(focused.label).toContain('Share:')
    expect(focused.first).toBe(true)
    expect(
      await evaluate(
        `(async()=>{const row=document.querySelector(${JSON.stringify(UPCOMING)}).querySelector('[class*="showOnHover"]');await new Promise(r=>setTimeout(r,50));await Promise.all(row.getAnimations().map(a=>a.finished));return getComputedStyle(row).opacity})()`
      )
    ).toBe('1')
  })
  it('should let uncovered action row space open the card instead of intercepting the pointer', async () => {
    await hover(UPCOMING)
    const hit = await evaluate<boolean>(
      `(()=>{const card=document.querySelector(${JSON.stringify(UPCOMING)}),footer=card.querySelector('[class*="showOnHover"]').getBoundingClientRect(),target=document.elementFromPoint(footer.right-1,footer.top+footer.height/2);return target?.closest('a')===card.querySelector('h3 a')})()`
    )
    expect(hit).toBe(true)
  })
  it('should keep every small card action inside its card at tablet width', async () => {
    await session.send('Emulation.setDeviceMetricsOverride', {
      width: 1024,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false
    })
    await hover(UPCOMING)
    const contained = await evaluate<boolean>(
      `(()=>{const card=document.querySelector(${JSON.stringify(UPCOMING)}),r=card.getBoundingClientRect();return [...card.querySelectorAll('button,a[aria-label*="calendar"]')].every(el=>{const b=el.getBoundingClientRect();return b.left>=r.left&&b.right<=r.right&&b.top>=r.top&&b.bottom<=r.bottom})})()`
    )
    expect(contained).toBe(true)
  })
  it.each([320, 360, 390, 720])(
    'should fit the active contents and tap targets on a %ipx touch screen',
    async (width) => {
      await session.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 900,
        deviceScaleFactor: 1,
        mobile: true
      })
      await session.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
      const inspect = (selector: string) =>
        evaluate<{
          flush: boolean
          centered: boolean
          inside: boolean
          hiddenHost: boolean
          time: boolean
          targets: number[]
        }>(`(() => {
      const card = document.querySelector(${JSON.stringify(selector)}), r = card.getBoundingClientRect()
      const media = card.querySelector('[class*="_media_"]').getBoundingClientRect()
      const heading = card.querySelector('h3').getBoundingClientRect()
      const buttons = [...card.querySelectorAll('button, a[aria-label]')].map(el => el.getBoundingClientRect())
      const bottom = Math.max(...buttons.map(b => b.bottom))
      const selectorIsRail = ${JSON.stringify(selector === UPCOMING)}
      return {
        // At its edge and never narrower than tall: full height when the card has room, else a smaller square.
        flush: (selectorIsRail ? media.left === r.left : media.right === r.right) && media.width >= media.height - 0.5 && media.height <= r.height,
        centered: Math.abs((heading.top-r.top)-(r.bottom-bottom)) < 2 && heading.top-r.top >= 11,
        inside: buttons.every(b => (selectorIsRail ? b.left >= media.right-1 && b.right <= r.right : b.left >= r.left && b.right <= media.left+1) && b.bottom <= r.bottom),
        hiddenHost: !card.querySelector('[class*="smallBy"]').getBoundingClientRect().height,
        time: !!card.querySelector('time').getBoundingClientRect().height,
        targets: buttons.map(b=>Math.min(b.width,b.height))
      }
    })()`)
      for (const [selector, live] of [
        [UPCOMING, false],
        ['[data-live-small] article', true]
      ] as const) {
        const layout = await inspect(selector)
        expect(layout).toMatchObject({
          flush: true,
          centered: true,
          inside: true,
          hiddenHost: true,
          time: !live
        })
        expect(layout.targets).toHaveLength(live ? 2 : 3)
        expect(layout.targets.every((size) => size >= 44)).toBe(true)
      }
    }
  )

  it.each([
    [390, 1],
    [720, 2]
  ])('should size the Upcoming rail for %ipx', async (width, columns) => {
    await session.send('Emulation.setDeviceMetricsOverride', {
      width,
      height: 900,
      deviceScaleFactor: 1,
      mobile: true
    })
    const sizes = await evaluate<{ card: number; track: number; gap: number }>(`(() => {
      const section=[...document.querySelectorAll('section')].find(s=>s.querySelector('h2')?.textContent==='Upcoming')
      const track=section.querySelector('ul')
      document.querySelector('main').style.padding='0'
      return {card: track.firstElementChild.getBoundingClientRect().width,track:track.clientWidth,gap:parseFloat(getComputedStyle(track).columnGap)}
    })()`)
    expect(sizes.card * columns + sizes.gap * (columns - 1)).toBeCloseTo(sizes.track, 0)
  })

  it('should keep the moving strip below the image transparent throughout the day card reveal and reversal', async () => {
    for (const card of [
      '[data-calendar] li:nth-child(2) article',
      '[data-live-day] article',
      '[data-calendar] li:nth-child(3) article'
    ]) {
      await evaluate(
        `document.querySelector('${card}').scrollIntoView({block:'center'}); document.activeElement?.blur()`
      )
      const box = await rect(card)
      await session.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: box.x + 8,
        y: box.y + 8
      })
      const read = () =>
        evaluate<{ background: string; moving: boolean; duration: string }>(`(() => {
        const media=document.querySelector('${card} [class*="_media_"]'), style=getComputedStyle(media)
        const gap=-parseFloat(style.marginBottom)
        return {background:style.backgroundColor,moving:gap>0 && gap<64,duration:style.transitionDuration}
      })()`)
      await evaluate('new Promise(r=>setTimeout(r,100))')
      expect(await read()).toEqual({
        background: 'rgba(0, 0, 0, 0)',
        moving: true,
        duration: '0.25s'
      })
      await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 })
      await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))')
      expect(await read()).toMatchObject({ background: 'rgba(0, 0, 0, 0)' })
      await evaluate('new Promise(r=>setTimeout(r,280))')
      expect(await read()).toMatchObject({ moving: false })
    }
  })

  describe('and the viewport is a touch screen', () => {
    // Records the link each tap activates, without leaving the page.
    const tapTargets = async (card: string, points: ReadonlyArray<'cover' | 'title' | 'body'>) => {
      await evaluate(
        `(()=>{window.__taps=[];document.addEventListener('click',e=>{const a=e.target.closest('a');window.__taps.push(a?a.getAttribute('href'):null);e.preventDefault()},{capture:true})})()`
      )
      const hits: (string | null)[] = []
      for (const point of points) {
        const at = await evaluate<{ x: number; y: number }>(`(()=>{
          const card=document.querySelector(${JSON.stringify(card)});card.scrollIntoView({block:'center'})
          const part=${JSON.stringify(point)}==='cover'?card.querySelector('[class*="_media_"]'):${JSON.stringify(point)}==='title'?card.querySelector('h3 a, h2 a, p a'):card.querySelector('[class*="_body_"]')
          const box=part.getBoundingClientRect()
          const bounds=card.getBoundingClientRect(),left=Math.max(box.left,bounds.left),right=Math.min(box.right,bounds.right)
          return ${JSON.stringify(point)}==='body'?{x:right-4,y:box.top+4}:{x:(left+right)/2,y:box.y+box.height/2}
        })()`)
        const before = await evaluate<number>('window.__taps.length')
        await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] })
        await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
        await evaluate('new Promise(r=>setTimeout(r,500))')
        const taps = await evaluate<(string | null)[]>('window.__taps')
        hits.push(taps.length === before + 1 ? taps[before]! : `${taps.length - before} clicks`)
      }
      return hits
    }

    beforeEach(async () => {
      await session.send('Emulation.setDeviceMetricsOverride', {
        width: 390,
        height: 900,
        deviceScaleFactor: 1,
        mobile: true
      })
      await session.send('Emulation.setTouchEmulationEnabled', { enabled: true })
      await session.navigate(server.resolvedUrls!.local[0]!)
      await evaluate(
        `(async()=>{for(let n=0;n<100 && document.querySelectorAll('article').length!==16;n++)await new Promise(r=>setTimeout(r,100))})()`
      )
    })

    it('should open an Upcoming event with one tap on its cover, title or text', async () => {
      expect(await evaluate<boolean>("matchMedia('(hover: none)').matches")).toBe(true)
      const href = await evaluate<string>(
        `document.querySelector(${JSON.stringify(UPCOMING)}).querySelector('h3 a').getAttribute('href')`
      )
      expect(await tapTargets(UPCOMING, ['cover', 'title', 'body', 'cover'])).toEqual([
        href,
        href,
        href,
        href
      ])
    })

    it('should open a Live Now event with one tap on its cover or title', async () => {
      const href = await evaluate<string>(
        `document.querySelector(${JSON.stringify(LIVE_NOW_CARD)}).querySelector('a[href^="/events"]').getAttribute('href')`
      )
      expect(await tapTargets(LIVE_NOW_CARD, ['cover', 'title', 'cover'])).toEqual([
        href,
        href,
        href
      ])
    })
  })
})

describe('when the Events cards page opens on a touch screen', () => {
  afterEach(async () => {
    await session.send('Emulation.setTouchEmulationEnabled', { enabled: false })
    await session.send('Emulation.clearDeviceMetricsOverride')
  })

  const surfaces = ['panel', 'auto', 'plain', 'plain-pan'] as const
  type Surface = (typeof surfaces)[number]
  const setUpSurface = (surface: Surface) => `
        const surface = '${surface}'
        const calendar = document.querySelector('[data-calendar]')
        calendar.scrollIntoView({block: 'start'})
        const panel = calendar.querySelector('[data-swipe]')
        let link = calendar.querySelector('article a')
        let button = calendar.querySelector('nav button:last-child')
        if (surface === 'auto') panel.style.touchAction = 'auto'
        if (surface.startsWith('plain')) {
          // Match the hit boxes outside the React root.
          const copy = source => {
            const {left, top, width, height} = source.getBoundingClientRect()
            const node = document.createElement(source.localName)
            if (node.localName === 'a') node.href = '#plain'
            node.textContent = source.localName
            Object.assign(node.style, {
              position:'fixed', left:left+'px', top:top+'px', width:width+'px', height:height+'px', zIndex:9999
            })
            if (surface === 'plain-pan') node.style.touchAction = 'pan-y pinch-zoom'
            node.dataset.plain = node.localName
            document.body.append(node)
            return node
          }
          link = copy(link)
          button = copy(button)
        }
  `
  const sequences = ['Today', 'Tomorrow'].flatMap((day) =>
    surfaces.flatMap((surface) => ['click', 'swipe'].map((restore) => ({ day, surface, restore })))
  )
  it.each(sequences)(
    'honours native taps and swipes on $day at 390px ($surface, restore by $restore)',
    async ({ day, surface, restore }) => {
      const original = surface === 'panel' && restore === 'click'
      const plain = surface.startsWith('plain')
      const errors = session.runtimeErrors.length
      await session.send('Emulation.setDeviceMetricsOverride', {
        width: 390,
        height: 844,
        deviceScaleFactor: 1,
        mobile: true
      })
      await session.send('Emulation.setTouchEmulationEnabled', { enabled: true })
      await session.navigate(server.resolvedUrls!.local[0]!)
      await session.send('Page.bringToFront')
      const date = () =>
        evaluate<string>(`document.querySelector('[data-calendar] nav li span')?.textContent`)
      const settled = () =>
        expect
          .poll(() => evaluate(`document.querySelectorAll('[data-calendar] [inert]').length`), {
            timeout: 3000
          })
          .toBe(0)
      const arrow = (side: string) =>
        evaluate(`document.querySelector('[data-calendar] nav button:${side}-child').click()`)
      await expect.poll(date).toBe('Today')
      await evaluate('document.fonts.ready')
      if (day === 'Tomorrow') {
        await arrow('last')
        await expect.poll(date).toBe(day)
        await settled()
      }
      // Keep each pointer's trace until the end. A late native click belongs to the
      // original gesture even when the next one targets the same control.
      await evaluate(`(() => {
        ${setUpSurface(surface)}
        window.gestures = []
        window.unmatchedClicks = []
        for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'click']) {
          document.addEventListener(type, event => {
            if (!event.isTrusted) return
            if (type === 'pointerdown') {
              const active = gestures.at(-1)
              active.id = event.pointerId
              active.hit = Boolean(event.target.closest(active.selector))
            }
            const gesture = gestures.find(g => g.id === event.pointerId)
            if (!gesture) {
              if (type === 'click') unmatchedClicks.push([event.pointerId, performance.now(), event.target.tagName])
              return
            }
            const target = event.target.closest('button,a') || event.target
            const name = target.getAttribute('aria-label') || target.getAttribute('href') || target.tagName
            gesture.events.push([type, Math.round(performance.now()), name, event.clientX, event.clientY])
            if (type === 'click') gesture.sent++
          }, true)
        }
        const root = surface.startsWith('plain') ? document.body : calendar
        root.addEventListener('click', event => {
          if (!event.isTrusted) return
          if (event.target.closest('a')) event.preventDefault()
          const gesture = gestures.find(g => g.id === event.pointerId)
          if (gesture && event.target.closest(gesture.selector)) gesture.acted++
        })
      })()`)
      // Exercise the same day change without a scripted click or another native pointer.
      const pageBySwipe = (forward: boolean) =>
        evaluate(`(() => {
        const panel = document.querySelector('[data-calendar] [data-swipe]')
        for (const type of ['pointerdown','pointerup']) {
          panel.dispatchEvent(new PointerEvent(type, {bubbles:true, pointerType:'touch', isPrimary:true,
            pointerId:999, clientX:type==='pointerdown'?150:${forward ? 60 : 240}}))
        }
      })()`)
      const results = []
      const changes = []
      const next = day === 'Today' ? 'Tomorrow' : 'Friday'
      const reminder = 'article button[aria-label^="Remind me:"]'
      // The comparison stops after both Next taps. Keep the full original matrix on the panel.
      const targets = ['article a', 'nav button:last-child']
      if (original) targets.push(reminder)
      for (const target of targets) {
        const distances =
          target === reminder
            ? [50, 90]
            : !original && target.startsWith('nav')
              ? [6]
              : [6, 12, 30, 50, 90]
        for (const distance of distances) {
          for (const dx of [-distance, distance]) {
            const index: number = results.length
            const point = await evaluate<{ x: number; y: number }>(`(() => {
              const selector = '${plain ? (target.startsWith('nav') ? '[data-plain=button]' : '[data-plain=a]') : '[data-calendar] ' + target}'
              const rect = document.querySelector(selector).getBoundingClientRect()
              gestures.push({ selector, events: [], sent: 0, acted: 0 })
              return {
                x: rect.x + rect.width / 2 - visualViewport.offsetLeft,
                y: rect.y + rect.height / 2 - visualViewport.offsetTop
              }
            })()`)
            await session.send('Input.dispatchTouchEvent', {
              type: 'touchStart',
              touchPoints: [point]
            })
            await session.send('Input.dispatchTouchEvent', {
              type: 'touchMove',
              touchPoints: [{ ...point, x: point.x + dx }]
            })
            await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
            // Wait for the actual click on taps. Leave a quiet interval for a drag.
            const sent = await evaluate<number>(`(async () => {
              const deadline = performance.now() + ${distance === 6 ? 1500 : 500}
              const gesture = gestures[${index}]
              while (performance.now() < deadline && !gesture.sent)
                await new Promise(resolve => setTimeout(resolve, 20))
              return gesture.sent
            })()`)
            await settled()
            const current = await date()
            results.push({ target, dx, sent, current })
            const destination = dx < 0 ? next : 'Today'
            // Native controls cannot page the calendar. With touch-action:auto the
            // browser can also cancel a drag. Replay that page change behind them.
            const simulate =
              surface !== 'panel' &&
              target === 'article a' &&
              distance >= 50 &&
              current === day &&
              day !== destination
            if (simulate) {
              await pageBySwipe(dx < 0)
              await expect.poll(date).toBe(destination)
              await settled()
            }
            if (simulate || current !== day) {
              const from = simulate ? destination : current
              changes.push({ dx, from, simulate })
              if (restore === 'click') await arrow(from === next ? 'first' : 'last')
              else await pageBySwipe(from !== next)
              await expect.poll(date).toBe(day)
              await settled()
            }
          }
        }
      }
      const traces =
        await evaluate<
          { id: number; hit: boolean; sent: number; acted: number; events: unknown[] }[]
        >('gestures')
      const unmatchedClicks = await evaluate('unmatchedClicks')
      const firstArrow = results.findIndex((result) => result.target.startsWith('nav'))
      console.log(
        'Card to Next',
        JSON.stringify({
          day,
          surface,
          restore,
          changes,
          sequence: traces.slice(firstArrow - 2, firstArrow + 2),
          unmatchedClicks
        })
      )
      expect(unmatchedClicks).toEqual([])
      expect(traces).toHaveLength(results.length)
      for (const [i, result] of results.entries()) {
        const { target, dx, sent, current } = result
        const trace = traces[i]!
        const opposite = i % 2 === 0 ? i + 1 : i - 1
        const label = `${day} ${target} ${dx} sent by deadline: ${sent}, trace: ${JSON.stringify(trace)}, opposite: ${JSON.stringify(traces[opposite])}`
        expect(trace.hit, label).toBe(true)
        expect(trace.sent, label).toBe(sent)
        expect(trace.acted, label).toBe(sent)
        expect(sent, label).toBe(results[opposite]!.sent)
        if (Math.abs(dx) >= 50) {
          expect(sent, label).toBe(0)
          const expected = dx < 0 ? next : 'Today'
          if (surface === 'auto') expect([day, expected], label).toContain(current)
          else expect(current, label).toBe(plain ? day : expected)
        } else {
          expect([0, 1], label).toContain(sent)
          if (Math.abs(dx) === 6) expect(sent, label).toBe(1)
          expect(current, label).toBe(!plain && target.startsWith('nav') && sent === 1 ? next : day)
        }
      }
      expect(session.runtimeErrors.slice(errors)).toEqual([])
    },
    60000
  )

  // Compare the first tap after a drag on the CI browser. Reload between cases
  // so that any momentum from one sequence cannot consume another's tap.
  it.each(surfaces)(
    'traces the first tap after a drag on %s',
    async (surface) => {
      const errors = session.runtimeErrors.length
      await session.send('Emulation.setDeviceMetricsOverride', {
        width: 390,
        height: 844,
        deviceScaleFactor: 1,
        mobile: true
      })
      await session.send('Emulation.setTouchEmulationEnabled', { enabled: true })
      const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
      type Point = { x: number; y: number }
      const touch = async (point: Point, dx: number, steps = 1) => {
        await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
        for (let i = 1; i <= steps; i++) {
          if (steps > 1) await pause(24)
          await session.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ ...point, x: point.x + (dx * i) / steps }]
          })
        }
        if (steps > 1) await pause(160)
        await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      }
      const cases = [
        { dx: 0, steps: 0, gap: 0 },
        { dx: 30, steps: 1, gap: 500 },
        ...[1, 6].flatMap((steps) => [0, 100, 500, 1000].map((gap) => ({ dx: 90, steps, gap })))
      ]
      const failures = []
      // The centred 90px drag can end beyond the right edge of the fixture.
      for (const { dx, steps, gap, inset } of [
        ...cases.map((test) => ({ ...test, inset: 0 })),
        { dx: 90, steps: 1, gap: 500, inset: 24 }
      ]) {
        await session.navigate(server.resolvedUrls!.local[0]!)
        await session.send('Page.bringToFront')
        await expect
          .poll(
            () => evaluate(`!!document.querySelector('[data-calendar] [data-swipe] article a')`),
            { timeout: 5000 }
          )
          .toBe(true)
        await evaluate('document.fonts.ready')
        const { from, to } = await evaluate<{ from: Point; to: Point }>(`(() => {
        ${setUpSurface(surface)}
        const centre = node => {
          const r = node.getBoundingClientRect()
          return {x:r.left+r.width/2-visualViewport.offsetLeft, y:r.top+r.height/2-visualViewport.offsetTop}
        }
        const start = performance.now()
        window.probe = {hit:[], action:getComputedStyle(link.closest('[data-swipe]') || link).touchAction,
          events:[], clicks:0, dragClicks:0}
        for (const type of ['pointerdown','pointermove','pointerup','pointercancel','mousedown','mouseup','click','contextmenu','scroll']) {
          document.addEventListener(type, e => {
            if (!e.isTrusted) return
            const target = button.contains(e.target) ? 'button' : link.contains(e.target) ? 'link' : e.target.nodeName
            if (type === 'pointerdown') {
              probe.hit.push(target)
              if (target === 'button') probe.buttonId = e.pointerId
              if (target === 'link') probe.linkId = e.pointerId
            }
            probe.events.push([type, Math.round(performance.now()-start), target, e.pointerId, e.clientX])
            if (type === 'click' && e.pointerId !== (target === 'button' ? probe.buttonId : probe.linkId))
              probe.stray = true
            if (type === 'click' && target === 'link') {
              probe.dragClicks++
              e.preventDefault()
            }
          }, true)
        }
        button.addEventListener('click', e => { if (e.isTrusted && e.pointerId === probe.buttonId) probe.clicks++ })
        return {from:centre(link), to:centre(button)}
      })()`)
        if (dx) await touch({ ...from, x: from.x - inset }, dx, steps)
        if (gap) await pause(gap)
        await touch(to, -6)
        const trace = await evaluate<{
          buttonId?: number
          stray?: boolean
          hit: string[]
          action: string
          clicks: number
          dragClicks: number
          day: string
        }>(`(async () => {
        const day = () => document.querySelector('[data-calendar] nav li span').textContent
        const deadline = performance.now() + 1500
        while (performance.now() < deadline && (!probe.clicks || (!'${surface}'.startsWith('plain') && day() === 'Today')))
          await new Promise(resolve => setTimeout(resolve, 20))
        return {...probe, day:day()}
      })()`)
        const result = { surface, dx, steps, gap, inset, ...trace }
        console.log('Drag then tap', JSON.stringify(result))
        if (
          trace.buttonId === undefined ||
          trace.stray ||
          trace.hit.join(',') !== (dx ? 'link,button' : 'button') ||
          trace.action !==
            (surface === 'panel' || surface === 'plain-pan' ? 'pan-y pinch-zoom' : 'auto') ||
          trace.clicks !== 1 ||
          trace.dragClicks !== 0 ||
          trace.day !== (surface.startsWith('plain') ? 'Today' : 'Tomorrow')
        )
          failures.push(result)
      }
      expect(failures).toEqual([])
      expect(session.runtimeErrors.slice(errors)).toEqual([])
    },
    60000
  )

  it('tracks touch, settles and scrolls between days on a 390px phone', async () => {
    const errors = session.runtimeErrors.length
    await session.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true
    })
    await session.send('Emulation.setTouchEmulationEnabled', { enabled: true })
    await session.navigate(server.resolvedUrls!.local[0]!)
    await session.send('Page.bringToFront')
    const date = () =>
      evaluate(`document.querySelector('[data-calendar] nav li span')?.textContent`)
    await expect.poll(date).toBe('Today')
    await evaluate(`document.fonts.ready`)
    const list = '[data-calendar] ul[aria-label="Events for Today"]'
    await evaluate(`document.querySelector('${list}').scrollIntoView({block:'start'})`)
    // Keep the first and last card's keyboard outline outside the vertical bounds.
    expect(
      await evaluate(
        `getComputedStyle(document.querySelector('${list}').parentElement.parentElement.parentElement).overflow`
      )
    ).toBe('clip visible')
    const position = async () => (await rect(list)).x
    const origin = await position()
    const drag = async (dx: number, dy = 0) => {
      for (let i = 0; i <= 6; i++) {
        await session.send('Input.dispatchTouchEvent', {
          type: i ? 'touchMove' : 'touchStart',
          touchPoints: [{ x: 200 + (dx * i) / 6, y: 250 + (dy * i) / 6 }]
        })
      }
    }
    const release = () =>
      session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    const action = () =>
      evaluate(
        `getComputedStyle(document.querySelector('[data-calendar] nav').parentElement).touchAction`
      )
    expect(await action()).toBe('pan-y pinch-zoom')
    await drag(-130, 10)
    await expect.poll(position).toBeCloseTo(origin - 130, 0)
    const next = '[data-calendar] ul[aria-label="Events for Tomorrow"]'
    expect((await rect(next)).x).toBeCloseTo(origin - 130 + 360, 0)
    await release()
    await expect.poll(date).toBe('Tomorrow')
    const middle = await evaluate<number>(`(() => {
      const incoming = document.querySelector('${next}')
      const animation = incoming.closest('[data-swipe]').getAnimations({subtree:true}).find(a => a.effect.getTiming().duration === 400)
      animation.pause()
      animation.currentTime = 200
      const x = incoming.getBoundingClientRect().x
      animation.play()
      return x
    })()`)
    // CSS ease is 80.24% through the remaining travel at half time.
    expect(middle).toBeCloseTo(origin + (360 - 130) * (1 - 0.8024), 0)
    const settled = () => evaluate(`document.querySelectorAll('[data-calendar] [inert]').length`)
    await expect.poll(settled).toBe(0)
    expect((await rect(next)).x).toBeCloseTo(origin, 0)
    // A second gesture interrupts the first slide. Friday has no cards.
    await drag(130)
    await release()
    await expect.poll(date).toBe('Today')
    await drag(-120)
    await release()
    await expect.poll(date).toBe('Tomorrow')
    await drag(-120)
    await release()
    await expect.poll(date).toBe('Friday')
    await expect.poll(settled).toBe(0)
    expect(await evaluate(`document.querySelector('[data-calendar] p').textContent`)).toBe(
      'No events this day.'
    )
    const previous = () => evaluate(`document.querySelector('[data-calendar] nav button').click()`)
    await previous()
    await expect.poll(date).toBe('Tomorrow')
    expect(await settled()).toBe(1)
    await expect.poll(settled).toBe(0)
    await previous()
    await expect.poll(date).toBe('Today')
    await expect.poll(settled).toBe(0)
    await evaluate(`document.querySelector('${list}').scrollIntoView({block:'start'})`)
    await session.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1.8 })
    try {
      await expect.poll(action).toBe('auto')
      await drag(-120)
      await release()
      await expect.poll(() => evaluate('visualViewport.offsetLeft')).toBeGreaterThan(0)
      expect(await date()).toBe('Today')
    } finally {
      await session.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 })
    }
    await expect.poll(action).toBe('pan-y pinch-zoom')
    const start = await evaluate<number>('scrollY')
    await drag(15, -140)
    await release()
    await expect.poll(() => evaluate('scrollY')).toBeGreaterThan(start + 30)
    expect(await date()).toBe('Today')
    expect(session.runtimeErrors.slice(errors)).toEqual([])
  })

  it.each([360, 390, 1024])(
    'keeps the decorative icon out of the visible live actions at %ipx',
    async (width) => {
      const errorStart = session.runtimeErrors.length
      await session.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 900,
        deviceScaleFactor: 1,
        mobile: true
      })
      await session.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
      await session.navigate(server.resolvedUrls!.local[0]!)
      await session.send('Page.bringToFront')
      await expect
        .poll(() => evaluate(`document.querySelectorAll('[data-live-fallback] article').length`))
        .toBe(1)
      for (const selector of [LIVE_NOW_CARD, '[data-live-fallback] article']) {
        const card = await evaluate<{ hidden: string; painted: boolean; share: number }>(`(() => {
          const root = document.querySelector(${JSON.stringify(selector)})
          const decor = root.querySelector('[class*="decor"]')
          return {
            hidden: decor.getAttribute('aria-hidden'),
            painted: decor.checkVisibility({ opacityProperty: true }),
            share: root.querySelector('button[aria-label*="Share"]').getBoundingClientRect().width
          }
        })()`)
        expect(card.share).toBeGreaterThan(0)
        expect(card.hidden).toBe('true')
        expect(card.painted).toBe(false)
      }
      expect(session.runtimeErrors.slice(errorStart)).toEqual([])
    }
  )

  it.each([360, 390])(
    'should open both compact covers by touch and keep card actions separate at %ipx',
    async (width) => {
      const errorStart = session.runtimeErrors.length
      await session.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 900,
        deviceScaleFactor: 1,
        mobile: true
      })
      await session.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
      await session.navigate(server.resolvedUrls!.local[0]!)
      await session.send('Page.bringToFront')
      await expect
        .poll(() =>
          evaluate(`document.querySelectorAll('[data-calendar] article[class*="small"]').length`)
        )
        .toBeGreaterThan(0)
      await evaluate('document.fonts.ready')
      // Record actual activations before navigation would unload the fixture.
      await evaluate(`document.addEventListener('click', event => {
      const control = event.target.closest('a, button')
      if (control?.matches('a')) event.preventDefault()
      document.body.dataset.activations = JSON.stringify([
        ...JSON.parse(document.body.dataset.activations || '[]'),
        control?.getAttribute('aria-label') || control?.getAttribute('href') || null
      ])
    }, true)`)
      const tap = async (selector: string) => {
        const point = await evaluate<{ x: number; y: number }>(`(async () => {
        const control = document.querySelector(${JSON.stringify(selector)})
        control.scrollIntoView({block: 'center', inline: 'nearest', behavior: 'instant'})
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        const box = control.getBoundingClientRect()
        // CDP dispatches in the visual viewport, which can pan inside the fixture's layout viewport.
        return {x: box.left + box.width / 2 - visualViewport.offsetLeft, y: box.top + box.height / 2 - visualViewport.offsetTop}
      })()`)
        await evaluate(`document.body.dataset.activations = '[]'`)
        await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
        await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
        return evaluate<string[]>(`JSON.parse(document.body.dataset.activations)`)
      }
      for (const [card, actions] of [
        [UPCOMING, ['Remind me', 'Share']],
        ['[data-calendar] article', ['Jump in', 'Share']]
      ] as const) {
        const link = await evaluate<string>(
          `document.querySelector('${card} h3 a').getAttribute('href')`
        )
        expect(await tap(card + ' h3')).toEqual([link])
        expect(await tap(card + ' [class*="_media_"]')).toEqual([link])
        for (const action of actions) {
          const selector = card + ' :is(a,button)[aria-label^="' + action + ':"]'
          const label = await evaluate<string>(
            `document.querySelector('${selector}').getAttribute('aria-label')`
          )
          expect(await tap(selector)).toEqual([label])
          if (action === 'Share') {
            await expect
              .poll(() => evaluate("Boolean(document.querySelector('[role=menuitem]'))"))
              .toBe(true)
            await session.send('Input.dispatchKeyEvent', {
              type: 'keyDown',
              key: 'Escape',
              code: 'Escape',
              windowsVirtualKeyCode: 27
            })
            await session.send('Input.dispatchKeyEvent', {
              type: 'keyUp',
              key: 'Escape',
              code: 'Escape',
              windowsVirtualKeyCode: 27
            })
            await expect
              .poll(() => evaluate("Boolean(document.querySelector('[role=menuitem]'))"))
              .toBe(false)
          }
        }
      }
      expect(session.runtimeErrors.slice(errorStart)).toEqual([])
    },
    HARNESS_START_TIMEOUT
  )
})

describe('when the Events cards page is served', () => {
  // A failed dependency scan or a re-optimization reloads the page under the tests above, which then fail with
  // "Inspected target navigated or closed".
  it('should load it without a dependency scan error or a dependency reload', () => {
    expect(disruptions).toEqual([])
  })
})
