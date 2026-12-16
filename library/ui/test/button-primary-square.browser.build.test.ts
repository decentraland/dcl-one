// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { waitForFixture } from './fixture-state.helpers'
import { productionBrowser } from './production-browser.helpers'

const b = productionBrowser('test/consumer/button-primary-square.tsx')

type Drawn = {
  width: number
  height: number
  radius: string
  background: string
  opacity: string
  outline: string
  iconWidth: number
  iconHeight: number
  dx: number
  dy: number
}

async function ready() {
  const errorStart = b.session.runtimeErrors.length
  await b.session.navigate(b.origin)
  await waitForFixture(
    'Primary square Button fixture',
    () =>
      b.evaluate<boolean>(
        `Boolean(document.querySelector('[data-case="rest"]')?.getBoundingClientRect().width)`
      ),
    Boolean,
    () => b.evaluate('new Promise(resolve=>requestAnimationFrame(()=>resolve(null)))'),
    () => b.session.runtimeErrors.slice(errorStart)
  )
}

const drawn = (name: string) =>
  b.evaluate<Drawn>(
    `(() => {
      const button = document.querySelector('[data-case="${name}"]'), r = button.getBoundingClientRect()
      const s = getComputedStyle(button), i = button.querySelector('[data-glyph]')?.getBoundingClientRect()
      return {
        width: r.width,
        height: r.height,
        radius: s.borderRadius,
        background: s.backgroundColor,
        opacity: s.opacity,
        outline: s.outlineStyle + ' ' + s.outlineWidth + ' ' + s.outlineColor,
        iconWidth: i ? i.width : 0,
        iconHeight: i ? i.height : 0,
        dx: i ? i.left + i.width / 2 - (r.left + r.width / 2) : 0,
        dy: i ? i.top + i.height / 2 - (r.top + r.height / 2) : 0
      }
    })()`
  )

const token = (name: string) =>
  b.evaluate<string>(
    `getComputedStyle(document.querySelector('[data-token="${name}"]')).backgroundColor`
  )

describe('when a primary icon-only Button is the md square', () => {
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
  ])(
    'should draw a 40px square in the primary fill with a centred 20px glyph, its corners the md Button’s, at %ipx',
    async (width, height) => {
      await b.session.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false
      })
      await ready()
      const rest = await drawn('rest')
      const labelled = await drawn('labelled')
      expect([rest.width, rest.height, rest.iconWidth, rest.iconHeight]).toEqual([40, 40, 20, 20])
      expect(Math.abs(rest.dx)).toBeLessThanOrEqual(0.5)
      expect(Math.abs(rest.dy)).toBeLessThanOrEqual(0.5)
      expect(rest.radius).toBe(labelled.radius)
      expect(rest.background).toBe(await token('--dcl-primary-primary'))
      expect(rest.background).toBe(labelled.background)
    }
  )

  it('should lighten on hover, darken when pressed, ring its focus and dim when disabled', async () => {
    await ready()
    expect((await drawn('hover')).background).toBe(await token('--dcl-primary-primary-light-1'))
    expect((await drawn('pressed')).background).toBe(await token('--dcl-primary-primary-dark-2'))
    expect((await drawn('focus')).outline).toBe(`solid 2px ${await token('--dcl-neutrals-white')}`)
    const disabled = await drawn('disabled')
    expect([disabled.opacity, disabled.background]).toEqual([
      '0.4',
      await token('--dcl-primary-primary')
    ])
  })

  it('should take the hover fill under a real pointer', async () => {
    await ready()
    const point = await b.evaluate<{ x: number; y: number }>(
      `(()=>{const r=document.querySelector('[data-case="pointer"]').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`
    )
    await b.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
    expect((await drawn('pointer')).background).toBe(await token('--dcl-primary-primary-light-1'))
    await b.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 })
  })

  it('should keep its square beside an action that takes the rest of a card’s actions row', async () => {
    await ready()
    const row = await b.evaluate<number[]>(
      `(()=>{const r=document.querySelector('[data-row]'),[a,s]=Array.from(r.children,c=>c.getBoundingClientRect());return[a.width,a.height,s.width,s.height,s.left-a.right]})()`
    )
    expect(row).toEqual([188, 40, 40, 40, 8])
  })
})
