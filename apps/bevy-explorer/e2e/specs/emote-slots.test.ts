// The QA Automation Suite's EMOTES cases beyond explorer-automation's EmoteWheelTests and
// BackpackEmotesTests (emote-wheel.test.ts, backpack-emotes.test.ts): the wheel showing what the
// Backpack assigned, and an emote played from B and a digit. The Backpack lists its slots as
// `<slot> <emote or None>` (backpack.ts emoteSlots); the wheel names them `Emote slot <n>` with
// `: <emote>` when one is set (emote-wheel.test.ts), and its hint reads "Hold [b+num] to run an
// emote while the wheel is closed".
//
// | Suite case   | Here                                                                                | Class   |
// | Wheel        | B opens the wheel; each of its ten slots names the emote the Backpack's slot holds   | Port    |
// | Play         | B, then a slot's digit, plays that slot's emote and closes the wheel                 | Port    |
//
// Play: either digit key of the slot, each its own scenario. The top-row digit is the open wheel's
// own key (EmotesWheel.tsx reads Digit0 to Digit9 while it shows). The numpad's is the engine's
// quick emote (`QuickEmote0` to `QuickEmote9`, inputs.rs, bound to Numpad0 to Numpad9 only: the
// top-row digits 1 to 4 are scene actions), which the HUD plays only while the wheel is open
// (useEngineSession.ts). The emote closes the wheel: B, then `/press_key Digit<n>` or
// `/press_key Numpad<n>` with the wheel still open.
//
// Animations (a slot's emote playing on the Backpack's preview avatar) are backpack-emotes.test.ts's;
// the wheel's own click is emote-wheel.test.ts.
import assert from 'node:assert/strict'
import { spec, until } from '../driver/index.ts'
import { emoteSlots, openBackpack } from './backpack.ts'
import { closePage } from './pages.ts'

const scenario = spec(import.meta.url)

const WHEEL = { name: 'Close emotes', role: 'button' } as const
const WHEEL_SLOT = /^Emote slot (\d)(?:: (.+))?$/
const CONTROL_TIMEOUT_MS = 20_000

const normalized = (name: string | undefined): string => (name ?? '').replace(/\s+/g, ' ').trim().toLowerCase()

/** Two urns name the same emote: the same text, or a base emote's name against its full urn. */
function sameEmote(a: string, b: string): boolean {
  const first = a.toLowerCase()
  const second = b.toLowerCase()
  if (first === second) return true
  const [name, urn] = first.includes(':') ? [second, first] : [first, second]
  return !name.includes(':') && urn.endsWith(`:${name}`)
}

scenario(
  "the emote wheel's slots name the emotes the Backpack assigned to them",
  async ({ explorer }) => {
    await openBackpack(explorer, 'emotes')
    const assigned = new Map((await emoteSlots(explorer)).map((slot) => [slot.slot, slot.emote === 'None' ? '' : normalized(slot.emote)]))
    assert.equal(assigned.size, 10, 'the Backpack should list ten emote slots')
    await closePage(explorer, 'backpack')

    await explorer.key('KeyB')
    await explorer.hud.wait(WHEEL, { timeoutMs: CONTROL_TIMEOUT_MS })
    const wheel = new Map<number, string>()
    for (const { name } of await explorer.hud.list('button')) {
      const match = WHEEL_SLOT.exec(name)
      if (match) wheel.set(Number(match[1]), normalized(match[2]))
    }
    const differing = [...assigned].filter(([slot, emote]) => wheel.get(slot) !== emote).map(([slot, emote]) => `${slot}: Backpack "${emote}", wheel "${wheel.get(slot) ?? 'missing'}"`)
    assert.deepEqual(differing, [], `every wheel slot should name the Backpack's emote: ${differing.join('; ')}`)
    await explorer.key('KeyB')
    await explorer.hud.waitHidden(WHEEL, CONTROL_TIMEOUT_MS)
  },
  { timeoutMs: 180_000 }
)

// The slot's two digit keys: the wheel's own top-row key, and the engine's quick emote on the numpad.
for (const { keys, code } of [
  { keys: 'top-row digit', code: 'Digit' },
  { keys: 'numpad key', code: 'Numpad' }
] as const) {
  scenario(
    `B, then a slot's ${keys}, plays that slot's emote and closes the wheel`,
    async ({ explorer, restore, t }) => {
      restore(async () => {
        if (await explorer.hud.isVisible(WHEEL)) {
          await explorer.key('KeyB')
          await explorer.hud.waitHidden(WHEEL, CONTROL_TIMEOUT_MS)
        }
      })
      await explorer.key('KeyB')
      await explorer.hud.wait(WHEEL, { timeoutMs: CONTROL_TIMEOUT_MS })
      const occupied: number[] = []
      for (const { name } of await explorer.hud.list('button')) {
        const match = WHEEL_SLOT.exec(name)
        if (match?.[2]) occupied.push(Number(match[1]))
      }
      const slot = occupied[0]
      assert.ok(slot !== undefined, 'no emote wheel slot has an emote: nothing to play')
      const expected = (await explorer.myAvatar()).selected.emotes[slot]
      assert.ok(expected, `the player's emote ${slot} should name the emote the wheel shows`)
      t.diagnostic(`slot ${slot}: ${expected}`)

      // the wheel stays open: a digit plays an emote only while it is
      await explorer.key(`${code}${slot}`)
      await until(
        async () => (await explorer.myAvatar()).emote,
        (emote) => emote !== null && emote.source === 'triggeredEmote' && !emote.finished && sameEmote(emote.urn, expected),
        { timeoutMs: CONTROL_TIMEOUT_MS, intervalMs: 100, what: `the avatar to play ${expected} after B and ${code}${slot}` }
      )
      await explorer.hud.waitHidden(WHEEL, CONTROL_TIMEOUT_MS)
    },
    { timeoutMs: 120_000 }
  )
}
