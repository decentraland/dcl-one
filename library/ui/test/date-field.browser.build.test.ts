// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { productionBrowser } from './production-browser.helpers'
const browser = productionBrowser('test/consumer/date-field-browser.tsx')
const evaluate = browser.evaluate
type Field = {
  icons: number
  shown: boolean
  iconEnd: number
  inputEnd: number
  fieldEnd: number
  press: string
}
/** The field's calendar and what a press at its centre reaches. */
const field = (scope: string) =>
  evaluate<Field>(`(()=>{
    const root=document.querySelector(${JSON.stringify(scope)})
    const input=root.querySelector('input')
    const icons=root.querySelectorAll('svg')
    const icon=icons[0]?.getBoundingClientRect()
    const end=(el)=>el.getBoundingClientRect().right
    return{
      icons:icons.length,
      shown:!!icon&&icon.width>0,
      iconEnd:icon?icon.right:0,
      inputEnd:end(input),
      fieldEnd:end(input.parentElement),
      press:icon&&icon.width>0?document.elementFromPoint(icon.x+icon.width/2,icon.y+icon.height/2).tagName:''
    }
  })()`)
/**
 * Applies the sheet's Firefox rules where they stand, so this browser resolves the cascade Firefox does. Returns how many
 * blocks it applied.
 */
const asFirefox = () =>
  evaluate<number>(`(()=>{
    let applied=0
    const walk=(parent)=>{
      for(let i=0;i<parent.cssRules.length;i++){
        const rule=parent.cssRules[i]
        if(rule instanceof CSSSupportsRule&&rule.conditionText.includes('-moz-appearance')){
          const inner=[...rule.cssRules].map((r)=>r.cssText).join('')
          parent.deleteRule(i)
          parent.insertRule('@supports (display: block) {'+inner+'}',i)
          applied++
        }else if(rule.cssRules)walk(rule)
      }
    }
    for(const sheet of document.styleSheets)walk(sheet)
    return applied
  })()`)
beforeEach(async () => {
  await browser.session.navigate(browser.origin)
  await evaluate(
    '(async()=>{for(let n=0;n<100&&!document.querySelector("input");n++)await new Promise(r=>setTimeout(r,20))})()'
  )
})
describe('when a web field asks for a date', () => {
  it("should draw the design's calendar over the browser's button, which takes the press", async () => {
    const { icons, shown, iconEnd, inputEnd, press } = await field('#date')
    expect([icons, shown, press]).toEqual([1, true, 'INPUT'])
    expect(Math.abs(inputEnd - iconEnd)).toBeLessThanOrEqual(8)
    expect(browser.session.runtimeErrors).toHaveLength(0)
  })
  it("should open the browser's picker from the calendar, whose own drawing isn't there", async () => {
    const at = await evaluate<{ x: number; y: number }>(`(()=>{
      const icon=document.querySelector('#date svg')
      icon.style.visibility='hidden'
      const r=icon.getBoundingClientRect()
      return{x:r.x+r.width/2,y:r.y+r.height/2}
    })()`)
    const { data } = (await browser.session.send('Page.captureScreenshot', {
      clip: { x: at.x - 10, y: at.y - 10, width: 20, height: 20, scale: 1 }
    })) as { data: string }
    const colours = await evaluate<string[]>(`(async()=>{
      const image=new Image();image.src='data:image/png;base64,${data}';await image.decode()
      const canvas=document.createElement('canvas');canvas.width=image.width;canvas.height=image.height
      const context=canvas.getContext('2d');context.drawImage(image,0,0)
      const pixels=context.getImageData(0,0,image.width,image.height).data
      const seen=new Set()
      for(let k=0;k<pixels.length;k+=4)seen.add(pixels.slice(k,k+3).join(' '))
      return [...seen]
    })()`)
    expect(colours).toHaveLength(1)
    const press = async (x: number) => {
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'])
        await browser.session.send('Input.dispatchMouseEvent', {
          type,
          x,
          y: at.y,
          ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 })
        })
    }
    const open = () => evaluate<boolean>(`document.querySelector('#date input').matches(':open')`)
    // Beside it, the press goes to the date.
    await press(at.x - 40)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(await open()).toBe(false)
    await press(at.x)
    await vi.waitFor(async () => expect(await open()).toBe(true), { timeout: 3000 })
  })
  it("should leave Firefox its own button alone, which can't be hidden", async () => {
    expect(await asFirefox()).toBeGreaterThan(0)
    const { shown, inputEnd, fieldEnd } = await field('#date')
    expect(shown).toBe(false)
    expect(inputEnd).toBeLessThan(fieldEnd)
  })
})
describe('when a date field has a suffix', () => {
  it("should keep the browser's button alone", async () => {
    expect((await field('#suffixed')).icons).toBe(0)
  })
})
