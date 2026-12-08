// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { waitForFixture } from './fixture-state.helpers'
import { productionBrowser } from './production-browser.helpers'

const b = productionBrowser('test/consumer/button-download.tsx')

type Measured = { name: string; mark: [number, number]; face: number; frame: number }

// Figma button-download, default state: the mark's box per variant and size, the same on mobile.
const MARK: Record<string, number> = { xl: 32, lg: 20, md: 20, sm: 16 }
const EPIC_MARK: Record<string, number> = { xl: 24, lg: 20, md: 20, sm: 16 }
const FACE: Record<number, Record<string, number> | undefined> = {
  1440: { xl: 56, lg: 48, md: 40, sm: 32 },
  390: { xl: 56, lg: 52, md: 48, sm: 44 }
}

async function ready() {
  const errorStart = b.session.runtimeErrors.length
  await b.session.navigate(b.origin)
  await waitForFixture(
    'ButtonDownload fixture',
    () =>
      b.evaluate<boolean>(
        `Boolean(document.querySelector('[data-case] svg')?.getBoundingClientRect().width)`
      ),
    Boolean,
    () => b.evaluate('new Promise(resolve=>requestAnimationFrame(()=>resolve(null)))'),
    () => b.session.runtimeErrors.slice(errorStart)
  )
}

const measure = () =>
  b.evaluate<Measured[]>(
    `Array.from(document.querySelectorAll('[data-case]'), c => {
      const control = c.firstElementChild, face = control.firstElementChild, mark = control.querySelector('svg').getBoundingClientRect()
      return { name: c.dataset.case, mark: [mark.width, mark.height], face: face.getBoundingClientRect().height, frame: control.getBoundingClientRect().height }
    })`
  )

describe('when ButtonDownload renders each variant and size', () => {
  let caseErrorStart = 0
  beforeEach(() => {
    caseErrorStart = b.session.runtimeErrors.length
  })
  afterEach(async () => {
    expect(b.session.runtimeErrors.slice(caseErrorStart)).toEqual([])
    await b.session.send('Emulation.clearDeviceMetricsOverride')
  })

  it.each([
    [1440, 900],
    [390, 844]
  ])('should draw the Figma mark size and face height at %ipx', async (width, height) => {
    await b.session.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false
    })
    await ready()
    const measured = await measure()
    expect(measured).toHaveLength(16)
    for (const m of measured) {
      const size = m.name.split('-').at(-1)!
      const mark = (m.name.startsWith('secondary') ? EPIC_MARK : MARK)[size]
      expect(m.mark, m.name).toEqual([mark, mark])
      const face = FACE[width]?.[size]
      expect(m.face, m.name).toBe(face)
      expect(m.frame, m.name).toBe((face ?? Number.NaN) + 8)
    }
  })

  it('should keep a full-width xl label inside a 240px column on a phone', async () => {
    await b.session.send('Emulation.setDeviceMetricsOverride', {
      width: 320,
      height: 640,
      deviceScaleFactor: 1,
      mobile: true
    })
    await ready()
    const fit = await b.evaluate<{ frame: number; content: number }>(
      `(() => { const a = document.querySelector('[data-narrow] a, [data-narrow] button'), face = a.firstElementChild
        return { frame: a.getBoundingClientRect().width, content: face.scrollWidth } })()`
    )
    expect(fit.frame).toBe(240)
    expect(fit.content).toBeLessThanOrEqual(232)
  })
})
