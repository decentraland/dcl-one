// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { productionBrowser } from './production-browser.helpers'

const browser = productionBrowser('apps/hud/test/browser/hud-menus.tsx')
const TIMEOUT = 60_000

/** Drops the installed faces from the flag font, as on Windows, where neither is installed. */
const WITHOUT_LOCAL_FLAGS = `(()=>{
  for (const sheet of document.styleSheets)
    for (const [i, rule] of [...sheet.cssRules].entries()) {
      if (!(rule instanceof CSSFontFaceRule) || !rule.cssText.includes('HUD Country Flags')) continue
      const text = rule.cssText.replace(/local\\([^)]*\\),\\s*/g, '')
      sheet.deleteRule(i)
      sheet.insertRule(text, i)
      return !text.includes('local(')
    }
  return false
})()`

/** The faces Chrome drew the element's text with; `true` marks one downloaded by the page. */
async function faces(selector: string) {
  const { send } = browser.session
  const { root } = (await send('DOM.getDocument')) as { root: { nodeId: number } }
  const { nodeId } = (await send('DOM.querySelector', { nodeId: root.nodeId, selector })) as {
    nodeId: number
  }
  const { fonts } = (await send('CSS.getPlatformFontsForNode', { nodeId })) as {
    fonts: { isCustomFont: boolean }[]
  }
  return fonts.map((font) => font.isCustomFont)
}

describe('country flags in the HUD', () => {
  it(
    'draws them from the bundled font where the system has none, and nothing else from it',
    async () => {
      await browser.session.navigate(`${browser.origin}?view=chat`)
      expect(await browser.evaluate(WITHOUT_LOCAL_FLAGS)).toBe(true)
      await browser.evaluate(`(async()=>{
        const add = (id, font, text) => {
          const el = document.body.appendChild(document.createElement('p'))
          el.id = id
          el.style.fontFamily = font
          el.textContent = text
        }
        for (const [name, font] of [['picker', 'var(--font-emoji)'], ['message', 'var(--font-family)']]) {
          add(name + '-country', font, '🇦🇷')
          add(name + '-england', font, '🏴󠁧󠁢󠁥󠁮󠁧󠁿')
          add(name + '-face', font, '😀')
          add(name + '-rainbow', font, '🏳️‍🌈')
          add(name + '-pirate', font, '🏴‍☠️')
        }
        document.body.offsetHeight
        await document.fonts.ready
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      })()`)
      await browser.session.send('DOM.enable')
      await browser.session.send('CSS.enable')
      for (const place of ['picker', 'message']) {
        expect(await faces(`#${place}-country`), `${place} country`).toEqual([true])
        expect(await faces(`#${place}-england`), `${place} England`).toEqual([true])
        for (const other of ['face', 'rainbow', 'pirate'])
          expect(await faces(`#${place}-${other}`), `${place} ${other}`).not.toContain(true)
      }
    },
    TIMEOUT
  )
})
