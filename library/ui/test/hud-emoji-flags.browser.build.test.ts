// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { productionBrowser } from './production-browser.helpers'

const browser = productionBrowser('apps/hud/test/browser/hud-menus.tsx')
const TIMEOUT = 60_000

const ARGENTINA = '🇦🇷'
const ENGLAND = '🏴󠁧󠁢󠁥󠁮󠁧󠁿'
/** Starts with the black flag, which the bundled font has, but is not a flag the font draws. */
const PIRATE = '🏴‍☠️'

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

/** Opens the chat on one message, with the flag font as Windows gets it. */
async function chat(message: string) {
  const { session, origin, evaluate } = browser
  await session.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await session.navigate(`${origin}?view=chat&message=${encodeURIComponent(message)}`)
  await session.send('DOM.enable')
  await session.send('CSS.enable')
  expect(await evaluate(WITHOUT_LOCAL_FLAGS)).toBe(true)
}

/** Waits for the one element inside `scope` whose whole text is `text`, and for the fonts it asks for. */
const mark = (scope: string, text: string) =>
  browser.evaluate<boolean>(`(async()=>{
    for (let n = 0; n < 200; n++) {
      const el = [...document.querySelectorAll(${JSON.stringify(`${scope} *`)})]
        .find((e) => e.childElementCount === 0 && e.textContent.trim() === ${JSON.stringify(text)})
      if (el) {
        document.querySelector('[data-measured]')?.removeAttribute('data-measured')
        el.setAttribute('data-measured', '')
        el.scrollIntoView({ block: 'center' })
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
        await document.fonts.ready
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
        return true
      }
      await new Promise((r) => setTimeout(r, 20))
    }
    return false
  })()`)

/** For each face Chrome drew `text` with, whether the page downloaded it. */
async function downloaded(scope: string, text: string) {
  expect(await mark(scope, text), `${text} in ${scope}`).toBe(true)
  const { send } = browser.session
  const { root } = (await send('DOM.getDocument')) as { root: { nodeId: number } }
  const { nodeId } = (await send('DOM.querySelector', {
    nodeId: root.nodeId,
    selector: '[data-measured]'
  })) as { nodeId: number }
  const { fonts } = (await send('CSS.getPlatformFontsForNode', { nodeId })) as {
    fonts: { isCustomFont: boolean }[]
  }
  return fonts.map((font) => font.isCustomFont)
}

describe('flags in the chat where the system has none', () => {
  it(
    'draws a message’s country and subdivision flags from the bundled font, and no other flag',
    async () => {
      for (const [flag, bundled] of [
        [ARGENTINA, true],
        [ENGLAND, true],
        [PIRATE, false]
      ] as const) {
        await chat(flag)
        const faces = await downloaded('#root', flag)
        expect(faces.length, flag).toBeGreaterThan(0)
        expect(new Set(faces), flag).toEqual(new Set([bundled]))
      }
    },
    TIMEOUT
  )

  it(
    'draws the emoji picker’s the same way',
    async () => {
      await chat('gm')
      await browser.evaluate(`(async()=>{
        const settle = () => new Promise((r) => setTimeout(r, 100))
        for (let n = 0; n < 50 && !document.querySelector('[aria-label="Emoji picker"]'); n++) {
          document.querySelector('[placeholder="Press Enter to chat"]')?.focus()
          await settle()
          document.querySelector('[aria-label="Emoji"][aria-pressed="false"]')?.click()
          await settle()
        }
        document.querySelector('[aria-label="Emoji picker"] [aria-label="Flags"]').click()
        await settle()
      })()`)
      for (const [flag, bundled] of [
        [ARGENTINA, true],
        [PIRATE, false],
        [ENGLAND, true]
      ] as const) {
        // The picker renders the rows in view; England's is among the last.
        if (flag === ENGLAND)
          await browser.evaluate(`(()=>{
            for (const e of document.querySelectorAll('[aria-label="Emoji picker"] *'))
              if (getComputedStyle(e).overflowY === 'auto') e.scrollTop = e.scrollHeight
          })()`)
        const faces = await downloaded('[aria-label="Emoji picker"]', flag)
        expect(faces.length, flag).toBeGreaterThan(0)
        expect(new Set(faces), flag).toEqual(new Set([bundled]))
      }
    },
    TIMEOUT
  )
})
