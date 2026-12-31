// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { productionBrowser } from './production-browser.helpers'

const browser = productionBrowser('apps/hud/test/browser/hud-menus.tsx')
const { evaluate } = browser
const TIMEOUT = 60_000

const ROW = '[aria-label="View Lulu"]'
const DOTS = '[aria-label="Options for Lulu"]'

const move = (x: number, y: number) =>
  browser.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })

const center = (selector: string) =>
  evaluate<{ x: number; y: number }>(
    `(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`
  )

const press = async ({ x, y }: { x: number; y: number }) => {
  for (const type of ['mousePressed', 'mouseReleased'])
    await browser.session.send('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      button: 'left',
      clickCount: 1
    })
}

const opacity = (selector: string) =>
  evaluate<string>(`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).opacity`)

/** Opens the chat's members list, the pointer over its title. */
async function openMembers() {
  await browser.session.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await browser.session.navigate(`${browser.origin}?view=chat&members=Lulu,Enzo%236522`)
  await expect
    .poll(() => evaluate<boolean>(`document.querySelector('[aria-label="2 nearby"]')!=null`))
    .toBe(true)
  const button = await center('[aria-label="2 nearby"]')
  await move(button.x, button.y)
  // an idle chat's title bar takes no press until the pointer's hover has rendered
  await expect
    .poll(() =>
      evaluate<boolean>(
        `document.elementFromPoint(${button.x},${button.y})?.closest('[aria-label="2 nearby"]')!=null`
      )
    )
    .toBe(true)
  await press(button)
  await expect.poll(() => evaluate<boolean>(`document.querySelector('${ROW}')!=null`)).toBe(true)
}

describe('a member row in the chat', { timeout: TIMEOUT }, () => {
  it('should show its dots while hovered, and keep them while the card they open is up', async () => {
    await openMembers()
    expect(await opacity(DOTS)).toBe('0')

    const row = await center(ROW)
    await move(row.x, row.y)
    await expect.poll(() => opacity(DOTS)).toBe('1')
    expect(await opacity('[aria-label="Options for Enzo"]')).toBe('0')

    const dots = await center(DOTS)
    await move(dots.x, dots.y)
    await press(dots)
    await expect
      .poll(() => evaluate(`document.querySelector('${DOTS}').getAttribute('aria-expanded')`))
      .toBe('true')
    await move(1400, 10)
    await expect.poll(() => opacity('[aria-label="Options for Enzo"]')).toBe('0')
    expect(await opacity(DOTS)).toBe('1')
  })
})
