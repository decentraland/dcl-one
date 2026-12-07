import assert from 'node:assert/strict'
import { test } from 'node:test'
import { gaitKey, toggleWalk } from '../src/horizontal'

type Tick = { walkPress?: boolean; sprint?: boolean }

// Runs the gait key tick by tick as readInput() does: a walk key press on a tick, sprint held or not. Returns each
// tick's gait key.
function gaits(ticks: Tick[]): string[] {
  let walkOn = false
  return ticks.map(({ walkPress = false, sprint = false }) => {
    walkOn = toggleWalk(walkOn, walkPress)
    return gaitKey(walkOn, sprint)
  })
}

test('a press of the walk key turns walking on, and the next press turns it off', () => {
  assert.deepEqual(
    gaits([{}, { walkPress: true }, {}, {}, { walkPress: true }, {}]),
    ['none', 'walk', 'walk', 'walk', 'none', 'none']
  )
})

test('walking stays on with no key held, through a stop, until the next press', () => {
  const ticks: Tick[] = [{ walkPress: true }, ...Array.from({ length: 600 }, () => ({}))]
  assert.ok(gaits(ticks).every((gait) => gait === 'walk'))
})

test('with walking off the gait key is none, and sprint runs', () => {
  assert.deepEqual(gaits([{}, { sprint: true }, {}]), ['none', 'run', 'none'])
})

test('sprint outranks walking while held, and walking comes back on its release', () => {
  assert.deepEqual(
    gaits([{ walkPress: true }, { sprint: true }, { sprint: true }, {}]),
    ['walk', 'run', 'run', 'walk']
  )
})

test('a walk key press during sprint still toggles walking for after it', () => {
  assert.deepEqual(
    gaits([{ sprint: true }, { sprint: true, walkPress: true }, {}, { sprint: true, walkPress: true }, {}]),
    ['run', 'run', 'walk', 'run', 'none']
  )
})
