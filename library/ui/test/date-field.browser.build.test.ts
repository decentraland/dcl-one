// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest'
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
