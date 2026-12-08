import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { engine, InputAction, inputSystem, PointerEventType, Transform } from '@dcl/sdk/ecs'
import type { Gait } from '../src/animation-parameters'
import type { GaitKey } from '../src/parameters'
import { gait, gaitStep, readInput, setWalkPlatform } from '../src/horizontal'
import { initWalkSystem } from '../src/walk'

type Tick = { walkPress?: boolean; sprint?: boolean }

// 10 s of ticks at 60 ticks/s.
const TEN_SECONDS = 600

// Runs the gait keys tick by tick through the step readInput() takes each tick on the web: a walk key press on a tick,
// sprint held or not. Returns each tick's gait key.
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

const WALK = InputAction.IA_WALK
const SPRINT = InputAction.IA_MODIFIER

// The scene's setup that readInput() reads, done once: the auto-walk drop cast, registered on the next engine tick, and
// the camera.
let sceneSetUp = false
async function setUpScene() {
  if (sceneSetUp) return
  sceneSetUp = true
  initWalkSystem()
  await engine.update(1 / 60)
  Transform.createOrReplace(engine.CameraEntity, {})
}

// Runs readInput() on each tick's keys through mocks of the engine's input, with the forward key held throughout so each
// tick's gait is the gait key's. Returns each tick's gait.
async function readGaits(t: TestContext, ticks: Keys[]): Promise<Gait[]> {
  let keys: Keys = { held: [] }
  t.mock.method(inputSystem, 'isPressed', (action: InputAction) =>
    action === InputAction.IA_FORWARD || keys.held.includes(action))
  t.mock.method(inputSystem, 'isTriggered', (action: InputAction, type: PointerEventType) =>
    type === PointerEventType.PET_DOWN && (keys.down ?? []).includes(action))
  await setUpScene()
  return ticks.map((tick) => {
    keys = tick
    readInput()
    return gait
  })
}

// Off the web: the walk key held for 10 s, then pressed on a single tick, then sprint over the held walk key.
const HOLD_TICKS: Keys[] = [
  { held: [] },
  { held: [WALK], down: [WALK] },
  ...Array.from({ length: TEN_SECONDS }, () => ({ held: [WALK] })),
  { held: [] },
  { held: [WALK], down: [WALK] },
  { held: [] },
  { held: [] },
  { held: [WALK, SPRINT] },
  { held: [WALK] },
]
const HOLD_GAITS: Gait[] = [
  'jog',
  'walk', ...Array.from({ length: TEN_SECONDS }, (): Gait => 'walk'),
  'jog',
  'walk',
  'jog', 'jog',
  'run', 'walk',
]

// The first test of readInput, so no test has named the platform before it.
test('until the runtime names the platform, readInput walks while the walk key is held, and a press does not latch', async (t) => {
  assert.deepEqual(await readGaits(t, HOLD_TICKS), HOLD_GAITS)
})

for (const platform of ['desktop', 'mobile']) {
  test(`on ${platform}, readInput walks while the walk key is held, and a press does not latch`, async (t) => {
    setWalkPlatform(platform)
    assert.deepEqual(await readGaits(t, HOLD_TICKS), HOLD_GAITS)
  })
}

test('on the web, readInput toggles walking when the walk key goes down, not while it is held, and runs while sprint is held', async (t) => {
  setWalkPlatform('web')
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
  assert.deepEqual(await readGaits(t, ticks), [
    'jog',
    'walk', ...Array.from({ length: TEN_SECONDS }, (): Gait => 'walk'), 'walk',
    'run', 'run', 'walk',
    'jog', 'jog', 'jog',
  ])
})
