import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Motion, Transition } from '../src/animator'
import { CHARACTER_ANIMATOR as C } from '../src/character-animator'

const positive = (x: number | undefined) => x === undefined || (Number.isFinite(x) && x > 0)

// The clips a state may play, with the time scale of each: its clip, its tree's children, its variants.
function clipsOf(motion: Motion, variants: Record<string, string> = {}): [string, number][] {
  if (motion === 'previous') return []
  const tree = 'clip' in motion ? undefined : 'scene' in motion ? motion.tree : motion
  const own: [string, number][] = 'clip' in motion ? [[motion.clip, 1]]
    : tree ? tree.children.map((c): [string, number] => [c.clip, c.timeScale ?? 1]) : []
  return [...own, ...own.filter(([clip]) => clip in variants).map(([clip, ts]): [string, number] => [variants[clip], ts])]
}

test('every clip a state of the table may play has a length, and every state a speed', () => {
  for (const [name, st] of Object.entries(C.states)) {
    assert.ok(positive(st.speed), `${name}: speed ${st.speed}`)
    for (const [clip, timeScale] of clipsOf(st.motion, st.variant?.clips)) {
      assert.ok(clip in C.clips, `${name}: ${clip} is not in the table's clips`)
      assert.ok(positive(C.clips[clip].length), `${name}: ${clip} is ${C.clips[clip].length} s long`)
      assert.ok(positive(timeScale), `${name}: ${clip} at a time scale of ${timeScale}`)
    }
  }
})

test('every state of the table can be left, and its timed transitions have a length to time them by', () => {
  const check = (from: string, t: Transition) => {
    assert.ok(t.to in C.states, `${from} -> ${t.to}: no such state`)
    assert.ok(Number.isFinite(t.duration) && t.duration >= 0, `${from} -> ${t.to}: duration ${t.duration}`)
  }
  for (const t of C.any) check('Any State', t)
  for (const [name, st] of Object.entries(C.states)) {
    assert.ok(st.transitions.length > 0, `${name} has no transition out`)
    for (const t of st.transitions) check(name, t)
    // a motion the scene picks without a tree has no length: only fixed durations without an exit time may leave it
    if (typeof st.motion === 'object' && 'scene' in st.motion && !st.motion.tree) {
      for (const t of st.transitions) {
        assert.ok(t.fixed && t.exitTime === undefined, `${name} -> ${t.to} needs a length ${name} does not have`)
      }
    }
  }
})
