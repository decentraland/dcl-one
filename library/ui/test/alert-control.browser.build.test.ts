// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { waitForFixture } from './fixture-state.helpers'
import { productionBrowser } from './production-browser.helpers'

const b = productionBrowser('test/consumer/alert-control-browser.tsx')

type Box = { left: number; right: number; top: number; bottom: number }
type Case = { root: Box; icon: Box; text: Box; button: Box; paddingRight: number }

async function at(width: number) {
  const errorStart = b.session.runtimeErrors.length
  await b.session.send('Emulation.setDeviceMetricsOverride', {
    width,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false
  })
  await b.session.navigate(b.origin)
  await waitForFixture(
    'Alert control fixture',
    () =>
      b.evaluate<boolean>(
        `Boolean(document.querySelector('[data-case="wrapped"] button') && document.fonts.status === 'loaded')`
      ),
    Boolean,
    () => b.evaluate('new Promise(resolve=>requestAnimationFrame(()=>resolve(null)))'),
    () => b.session.runtimeErrors.slice(errorStart)
  )
}

function measure(name: string) {
  return b.evaluate<Case>(`(() => {
    const box = (e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom } }
    const root = document.querySelector('[data-case="${name}"] [data-tone]')
    const text = root.querySelector('p:last-of-type')
    return {
      root: box(root),
      icon: box(root.firstElementChild),
      text: box(text),
      button: box(root.querySelector('button')),
      paddingRight: parseFloat(getComputedStyle(root).paddingRight)
    }
  })()`)
}

type Buttons = { root: Box; icon: Box; text: Box; buttons: Box[]; padding: number }

function measureActions(name: string) {
  return b.evaluate<Buttons>(`(() => {
    const box = (e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom } }
    const root = document.querySelector('[data-case="${name}"] [data-tone]')
    return {
      root: box(root),
      icon: box(root.querySelector('[aria-hidden="true"]')),
      text: box(root.querySelector('p:last-of-type')),
      buttons: [...root.querySelectorAll('button')].map(box),
      padding: parseFloat(getComputedStyle(root).paddingRight) + parseFloat(getComputedStyle(root).borderRightWidth)
    }
  })()`)
}

const middle = (box: Box) => (box.top + box.bottom) / 2
const width = (box: Box) => box.right - box.left

let caseErrorStart = 0
beforeEach(() => {
  caseErrorStart = b.session.runtimeErrors.length
})
afterEach(async () => {
  expect(b.session.runtimeErrors.slice(caseErrorStart)).toEqual([])
  await b.session.send('Emulation.clearDeviceMetricsOverride')
})

describe('when colours are forced', () => {
  it("should draw every tone's icon in the system's text colour", async () => {
    await at(1440)
    await b.session.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'forced-colors', value: 'active' }]
    })
    try {
      const { system, icons } = await b.evaluate<{ system: string; icons: string[] }>(`(()=>{
        const probe = document.createElement('span')
        probe.style.forcedColorAdjust = 'none'
        probe.style.color = 'CanvasText'
        document.body.append(probe)
        const system = getComputedStyle(probe).color
        probe.remove()
        // A drawn icon takes its text colour; the warning's is a mask over its background.
        const icons = ['warning', 'error', 'info', 'success'].map((tone) => {
          const icon = document.querySelector('[data-case="' + tone + '"] [data-tone]').firstElementChild
          const style = getComputedStyle(icon)
          return tone + ' ' + (icon.tagName === 'svg' ? style.color : style.backgroundColor)
        })
        return { system, icons }
      })()`)
      expect(icons).toEqual(
        ['warning', 'error', 'info', 'success'].map((tone) => `${tone} ${system}`)
      )
    } finally {
      await b.session.send('Emulation.setEmulatedMedia', { features: [] })
    }
  })
})

describe('when an Alert has a button at its end', () => {
  it.each([1440, 390])(
    'should keep the button at its end and centre the icon and the message against it at %ipx',
    async (width) => {
      await at(width)
      for (const name of ['one-line', 'wrapped']) {
        const { root, icon, text, button, paddingRight } = await measure(name)
        // At the end: the alert's padding is all that follows the button, and the message stops before it.
        expect(root.right - button.right, name).toBeCloseTo(paddingRight, 0)
        expect(text.right, name).toBeLessThanOrEqual(button.left)
        // Centred: the icon, the message and the button share one middle line.
        expect(Math.abs(middle(icon) - middle(button)), name).toBeLessThanOrEqual(1)
        expect(Math.abs(middle(text) - middle(button)), name).toBeLessThanOrEqual(1)
      }
    }
  )
})

describe('when an Alert has buttons', () => {
  it('should keep them at its end, in one row with the message, while the message has room', async () => {
    await at(1440)
    for (const name of ['actions', 'actions-one-line', 'actions-lg']) {
      const { root, icon, text, buttons, padding } = await measureActions(name)
      const last = buttons[buttons.length - 1]!
      expect(Math.abs(root.right - last.right - padding), name).toBeLessThanOrEqual(1)
      for (const button of buttons) {
        expect(button.left, name).toBeGreaterThanOrEqual(text.right)
        expect(Math.abs(middle(button) - middle(text)), name).toBeLessThanOrEqual(1)
      }
      expect(width(text), name).toBeGreaterThanOrEqual(240)
      expect(icon.right, name).toBeLessThan(text.left)
    }
    const { icon, text } = await measureActions('actions-one-line')
    expect(Math.abs(middle(icon) - middle(text))).toBeLessThanOrEqual(1)
  })

  it('should keep the message on one line where the alert is as wide as what it holds', async () => {
    await at(1440)
    const { root, text, buttons } = await measureActions('actions-fit')
    const lineHeight = await b.evaluate<number>(
      `parseFloat(getComputedStyle(document.querySelector('[data-case="actions-fit"] p')).lineHeight)`
    )
    expect(width(root)).toBeLessThan(1000)
    expect(text.bottom - text.top).toBeLessThan(lineHeight * 1.5)
    expect(buttons[0]!.left).toBeGreaterThanOrEqual(text.right)
  })

  it.each([1440, 390])(
    'should drop them under the message, sharing its width, in a narrow dialog at %ipx',
    async (viewport) => {
      await at(viewport)
      const { root, icon, text, buttons, padding } = await measureActions('actions-narrow')
      const [first, second] = buttons as [Box, Box]
      expect(first.top).toBeGreaterThan(text.bottom)
      expect(second.top).toBeCloseTo(first.top, 0)
      // Edge to edge, inside the alert's padding.
      expect(first.left).toBeCloseTo(root.left + padding, 0)
      expect(second.right).toBeCloseTo(root.right - padding, 0)
      expect(icon.top).toBeLessThanOrEqual(text.top + 1)
      // Two halves, whatever each one says.
      expect(Math.abs(width(first) - width(second))).toBeLessThanOrEqual(1)
    }
  )

  it('should give each its own full row where they do not fit side by side', async () => {
    await at(1440)
    const { root, buttons, padding } = await measureActions('actions-wrap')
    const [first, second] = buttons as [Box, Box]
    expect(second.top).toBeGreaterThanOrEqual(first.bottom)
    for (const button of [first, second]) {
      expect(button.left).toBeCloseTo(root.left + padding, 0)
      expect(button.right).toBeCloseTo(root.right - padding, 0)
    }
  })

  it.each([767, 390, 320])(
    'should hold them under the large notice, no taller than what it holds, at %ipx',
    async (viewport) => {
      await at(viewport)
      const { root, icon, text, buttons, padding } = await measureActions('actions-lg')
      const [first] = buttons as [Box]
      expect(first.top).toBeGreaterThan(text.bottom)
      // A gap apart: nothing stretches the message.
      expect(first.top - text.bottom).toBeLessThanOrEqual(24)
      const last = Math.max(...buttons.map((button) => button.bottom))
      expect(last).toBeLessThanOrEqual(root.bottom - padding + 0.5)
      expect(root.bottom - last).toBeLessThanOrEqual(26)
      // The icon is centred over the message.
      expect(text.top).toBeGreaterThan(icon.bottom)
      expect(
        Math.abs((icon.left + icon.right) / 2 - (root.left + root.right) / 2)
      ).toBeLessThanOrEqual(1)
    }
  )

  it('should never let them past its edges on the narrowest phone', async () => {
    await at(320)
    for (const name of [
      'actions',
      'actions-one-line',
      'actions-narrow',
      'actions-wrap',
      'actions-long',
      'actions-lg'
    ]) {
      const { root, text, buttons, padding } = await measureActions(name)
      for (const box of [text, ...buttons]) {
        expect(box.left, name).toBeGreaterThanOrEqual(root.left + padding - 0.5)
        expect(box.right, name).toBeLessThanOrEqual(root.right - padding + 0.5)
      }
    }
  })
})
