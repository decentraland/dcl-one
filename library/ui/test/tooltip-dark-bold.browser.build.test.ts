// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest'
import { productionBrowser } from './production-browser.helpers'

const browser = productionBrowser('test/consumer/tooltip-dark-bold-browser.tsx')

type Tip = {
  left: number
  right: number
  width: number
  background: string
  radius: string
  padding: string
  arrowWidth: number
  arrowRadius: string
  arrowCenter: number
  anchorCenter: number
} | null

const tip = () =>
  browser.evaluate<Tip>(`(async()=>{
    await new Promise((r)=>requestAnimationFrame(()=>requestAnimationFrame(r)))
    const t=document.querySelector('[role="tooltip"]')
    if(!t) return null
    const anchor=document.querySelector('[aria-describedby~="'+t.id+'"] button')
    const r=t.getBoundingClientRect(), a=anchor.getBoundingClientRect(), s=getComputedStyle(t), b=getComputedStyle(t,'::before')
    const arrowLeft=parseFloat(b.left), arrowWidth=parseFloat(b.width)
    return {left:r.left,right:r.right,width:r.width,background:s.backgroundColor,radius:s.borderRadius,padding:s.padding,
      arrowWidth,arrowRadius:b.borderRadius,arrowCenter:r.left+arrowLeft+arrowWidth/2,anchorCenter:a.left+a.width/2}
  })()`)

const pointer = async (id: string) => {
  const point = await browser.evaluate<{ x: number; y: number }>(
    `(()=>{const r=document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`
  )
  await browser.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
}

const away = () =>
  browser.session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 200, y: 390 })

beforeEach(async () => {
  await browser.session.send('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 400,
    deviceScaleFactor: 1,
    mobile: true
  })
  await browser.session.navigate(browser.origin)
  await browser.evaluate(
    `(async()=>{for(let n=0;n<100&&!document.getElementById('start');n++) await new Promise((r)=>setTimeout(r,20))})()`
  )
  await away()
})

describe('when the pointer rests on an anchor at the left edge of a 390px viewport', () => {
  it('should draw the dark-bold surface inside the viewport with its rounded pointer on the anchor', async () => {
    await pointer('start')
    const t = await tip()
    expect(t).not.toBeNull()
    expect(t!.left).toBeGreaterThanOrEqual(8)
    expect(t!.width).toBeLessThanOrEqual(240)
    expect(t!.background).toBe('rgb(22, 21, 24)')
    expect(t!.radius).toBe('12px')
    expect(t!.padding).toBe('16px 20px')
    expect(t!.arrowWidth).toBe(16)
    expect(t!.arrowRadius).toBe('4px')
    expect(Math.abs(t!.arrowCenter - t!.anchorCenter)).toBeLessThanOrEqual(1)
  })
})

describe('when the anchor is at the right edge and the tip opens below it', () => {
  it('should stay 8px inside the viewport and keep its pointer on the anchor', async () => {
    await pointer('end')
    const t = await tip()
    expect(t!.right).toBeLessThanOrEqual(382)
    expect(Math.abs(t!.arrowCenter - t!.anchorCenter)).toBeLessThanOrEqual(1)
  })
})

describe('when the tip has room on both sides', () => {
  it('should centre the tip and its pointer on the anchor', async () => {
    await pointer('center')
    const t = await tip()
    expect(Math.abs(t!.left + t!.width / 2 - t!.anchorCenter)).toBeLessThanOrEqual(1)
    expect(Math.abs(t!.arrowCenter - t!.anchorCenter)).toBeLessThanOrEqual(1)
  })
})

describe('when the pointer leaves the anchor', () => {
  it('should close the tip', async () => {
    await pointer('center')
    expect(await tip()).not.toBeNull()
    await away()
    expect(await tip()).toBeNull()
  })
})

describe('when the anchor takes keyboard focus', () => {
  it('should open the tip and close it on Escape', async () => {
    await browser.evaluate(`document.getElementById('center').focus()`)
    expect(await tip()).not.toBeNull()
    for (const type of ['keyDown', 'keyUp'] as const)
      await browser.session.send('Input.dispatchKeyEvent', {
        type,
        key: 'Escape',
        code: 'Escape',
        windowsVirtualKeyCode: 27
      })
    expect(await tip()).toBeNull()
  })
})

describe('when the label is empty', () => {
  it('should open no tip on hover or focus', async () => {
    await pointer('empty')
    await browser.evaluate(`document.getElementById('empty').focus()`)
    expect(await tip()).toBeNull()
  })
})
