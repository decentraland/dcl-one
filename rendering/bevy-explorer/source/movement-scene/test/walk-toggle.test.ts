import assert from 'node:assert/strict'
import { test } from 'node:test'
import { engine, InputAction, inputSystem, PointerEventType, Transform } from '@dcl/sdk/ecs'
import type { Gait } from '../src/animation-parameters'
import { GaitKey } from '../src/parameters'
import { gait, gaitStep, readInput } from '../src/horizontal'
import { initWalkSystem } from '../src/walk'

type Tick = { walkPress?: boolean; sprint?: boolean }

// 10 s of ticks at 60 ticks/s.
const TEN_SECONDS = 600

// Runs the gait keys tick by tick through the step readInput() takes each tick: a walk key press on a tick, sprint held
// or not. Returns each tick's gait key.
function gaits(ticks: Tick[]): GaitKey[] {
  let walkOn = false
  return ticks.map(({ walkPress = false, sprint = false }) => {
    const next = gaitStep(walkOn, walkPress, sprint)
    walkOn = next.walkOn
    return next.key
  })
}

test('a press of the walk key turns walking on, and the next press turns it off', () => {
  assert.deepEqual(
    gaits([{}, { walkPress: true }, {}, {}, { walkPress: true }, {}]),
    ['none', 'walk', 'walk', 'walk', 'none', 'none']
  )
})

test('walking stays on with no key held, through a stop, until the next press', () => {
  const ticks: Tick[] = [{ walkPress: true }, ...Array.from({ length: TEN_SECONDS }, () => ({}))]
  assert.ok(gaits(ticks).every((key) => key === 'walk'))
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

// The keys of a tick of the engine's input: those held, and those that went down on the tick.
type Keys = { held: InputAction[]; down?: InputAction[] }

test('readInput toggles walking when the walk key goes down, not while it is held, and runs while sprint is held', async (t) => {
  let keys: Keys = { held: [] }
  // the forward key is held throughout, so each tick's gait is the gait key's
  t.mock.method(inputSystem, 'isPressed', (action: InputAction) =>
    action === InputAction.IA_FORWARD || keys.held.includes(action))
  t.mock.method(inputSystem, 'isTriggered', (action: InputAction, type: PointerEventType) =>
    type === PointerEventType.PET_DOWN && (keys.down ?? []).includes(action))
  // the scene's setup that readInput() reads: the walk system's ground cast, registered on the next engine tick, and the
  // camera
  initWalkSystem()
  await engine.update(1 / 60)
  Transform.createOrReplace(engine.CameraEntity, {})
  const WALK = InputAction.IA_WALK
  const SPRINT = InputAction.IA_MODIFIER
  const ticks: Keys[] = [
    { held: [] },
    { held: [WALK], down: [WALK] },
    ...Array.from({ length: TEN_SECONDS }, () => ({ held: [WALK] })),
    { held: [] },
    { held: [SPRINT] },
    { held: [SPRINT] },
    { held: [] },
    { held: [WALK], down: [WALK] },
    { held: [WALK] },
    { held: [] },
  ]
  const tickGaits = ticks.map((tick): Gait => {
    keys = tick
    readInput()
    return gait
  })
  assert.deepEqual(tickGaits, [
    'jog',
    'walk', ...Array.from({ length: TEN_SECONDS }, (): Gait => 'walk'), 'walk',
    'run', 'run', 'walk',
    'jog', 'jog', 'jog',
  ])
})
