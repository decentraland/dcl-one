// Synthetic input showcase, S10 paint surface (`MCP_SHOWCASE.md`: S10, steps 1 to 6). A press on
// the STAMP canvas paints one dot at the hit its event carries. While a press on the STROKE canvas
// is held, the scene casts along `PrimaryPointerInfo.worldRayDirection` every 60 ms and paints a dot
// wherever that ray lands on the canvas, so only a camera that turns during the hold paints a
// stroke; a sample on the DECOY strip below paints nothing.
//
// `/click_entity` aims at an entity's anchor, never at a world point, so every stamp lands on one
// spot. The scene's ray is not the command's aim: it goes through the cursor, or the screen centre
// while the camera holds the cursor. A held `/click_entity --event down` followed by
// `/move_player_to --camera-target` steps turns the camera during the hold, which sweeps that ray
// when it goes through the screen centre; with a free cursor no console line places the cursor
// without pressing, and those scenarios report themselves `todo`.
//
// | Scenario                                                        | Script step  | Console lines                                       |
// | the stand mark has both canvases in view                        | 1            | `/move_player_to --camera-target`, `/entity_screen_position` |
// | five clicks on the stamp canvas paint five dots on its face     | 2            | `/click_entity`, `/inspect_component TextShape`     |
// | the five stamps step along a diagonal                           | 2, diagonal  | todo: no aim at a world point                       |
// | a press on the stroke canvas without a turn paints no stroke    | 3, negative  | `/click_entity`, `--event down`, `--event up`       |
// | turning the camera while the press is held paints a stroke      | 3            | `--event down`, `/move_player_to` steps, `--event up` |
// | a stroke turned down onto the decoy paints nothing there        | 4            | `--event down`, `/move_player_to` steps, `--event up` |
// | painting past 40 dots recycles the oldest                       | 5            | `/click_entity` on the stamp canvas                 |
// | the clear button wipes the dots and keeps the counters          | 6            | `/click_entity`                                     |
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { spec, until } from '../../driver/index.ts'
import type { Explorer } from '../../driver/explorer.ts'
import {
  approach,
  assertHit,
  board,
  entityId,
  mark,
  pointerTarget,
  resetStations,
  SceneLog,
  SHOWCASE_SESSION,
  STATION_TIMEOUT_MS,
  world,
  type Vec3
} from './showcase.ts'

const scenario = spec(import.meta.url)
const options = { session: SHOWCASE_SESSION, timeoutMs: STATION_TIMEOUT_MS }

/** The dot pool's size (`S10_DOT_POOL_MAX`). */
const POOL_MAX = 40
/** How long the no-turn hold keeps the press down: several ray samples, well under the scene's 6 s watchdog. */
const STILL_HOLD_MS = 1000
/** The STAMP canvas's extent, world coordinates (`S10_STAMP_CANVAS`, `S10_STAMP_CANVAS_SCALE`). */
const STAMP_X = [2392.2, 2395.8] as const
const STAMP_Y = [0.8, 3.4] as const
const STAMP_Z = 2393
/** Half the canvas's thickness, with a margin: a hit is on its face. */
const FACE_TOLERANCE = 0.15

/** The S10 readout's counters (`refresh` in `s10_paint.ts`). */
interface S10Board {
  stamps: number
  strokeDots: number
  strokes: number
  offCanvas: number
  live: number
  recycles: number
  clears: number
}

const S10_BOARD =
  /STAMP dots \(one per click\): (\d+)\nSTROKE dots: (\d+) {2}strokes: (\d+) {2}longest: \d+ dots\noff-canvas samples \(decoy \/ miss\): (\d+) {2}no-ray samples: \d+\nlive dots: (\d+)\/40 {2}recycles: (\d+) {2}clears: (\d+)/

async function s10Board(explorer: Explorer): Promise<S10Board> {
  const text = await board(explorer, await entityId(explorer, 'S10 readout'))
  const found = S10_BOARD.exec(text)
  assert.ok(found, `the S10 readout should show its counters: ${JSON.stringify(text)}`)
  const [stamps, strokeDots, strokes, offCanvas, live, recycles, clears] = found.slice(1).map(Number) as [number, number, number, number, number, number, number]
  return { stamps, strokeDots, strokes, offCanvas, live, recycles, clears }
}

/** Waits for the readout to match: it is rewritten with each change, and drawn a tick later. */
function boardWhen(explorer: Explorer, done: (read: S10Board) => boolean, what: string): Promise<S10Board> {
  return until(() => s10Board(explorer), done, { timeoutMs: 5000, intervalMs: 250, what: `the S10 readout to show ${what}` })
}

const HELD = /^\[S10-PAINT\] IA_POINTER held \(pointer-down on the stroke canvas\) -- /
const STARTED = /^\[S10-PAINT\] STROKE #\d+ started at local \(/
const ENDED = /^\[S10-PAINT\] STROKE #\d+ ended -- (\d+) dots over ([\d.]+)m of surface \((\d+) samples landed off the canvas/
/** How a hold ends: with no stroke, or with a stroke's end line. */
const HOLD_END = /^\[S10-PAINT\] (hold ended without painting -- |STROKE #\d+ ended -- )/
const STAMP_LINE = /^\[S10-PAINT\] STAMP #(\d+) at local \([^)]*\) world \(([-\d.]+), ([-\d.]+), ([-\d.]+)\)$/

/** The stand mark, first person: both canvases 4 to 5 m ahead, and no avatar in a near aim. */
async function standAt(explorer: Explorer, lookAt: Vec3): Promise<Vec3> {
  const stand = await mark(explorer, 'S10 stand')
  await explorer.setCameraMode('first_person')
  await approach(explorer, stand, lookAt)
  return stand
}

/** The camera target from the feet whose direction, taken from the eye, crosses `point`:
 *  `/move_player_to --camera-target` aims along the line from the feet. */
function aimThrough(feet: Vec3, eye: Vec3, point: Vec3): Vec3 {
  return [feet[0] + point[0] - eye[0], feet[1] + point[1] - eye[1], feet[2] + point[2] - eye[2]]
}

/** The camera's position when the scene's pointer ray goes through the screen centre; otherwise
 *  marks the scenario `todo` and answers null. */
async function centreRayEye(explorer: Explorer, t: TestContext): Promise<Vec3 | null> {
  const pointer = await pointerTarget(explorer)
  if (!pointer.rayFromScreenCenter || !pointer.ray) {
    t.todo(
      'the pointer ray follows the free cursor (rayFromScreenCenter false), and no console line places the cursor without pressing, so no turn can be known to sweep it across the canvas'
    )
    return null
  }
  const { x, y, z } = pointer.ray.origin
  return [x, y, z]
}

/** Holds a press on the stroke canvas while the camera steps through `aims` from `feet`. */
async function heldSweep(explorer: Explorer, stroke: number, feet: Vec3, aims: Vec3[]): Promise<void> {
  assertHit(await explorer.clickEntity(stroke, { event: 'down' }), stroke, 'the stroke canvas')
  try {
    for (const aim of aims) await approach(explorer, feet, aim)
  } finally {
    await explorer.clickEntity(stroke, { event: 'up' })
  }
}

scenario('S10 the stand mark has both canvases in view', async ({ explorer }) => {
  await resetStations(explorer)
  await standAt(explorer, world(12, 2.1, 9))
  for (const purpose of ['S10 STAMP canvas', 'S10 STROKE canvas', 'S10 DECOY strip']) {
    const seen = await explorer.entityScreenPosition(await entityId(explorer, purpose), { bounds: true })
    assert.equal(seen.inFront && seen.onScreen, true, `${purpose} should be in view from the stand mark`)
  }
  const read = await s10Board(explorer)
  assert.equal(read.live, 0, 'the reset should leave no dot')
}, options)

scenario('S10 five clicks on the stamp canvas paint five dots on its face', async ({ explorer }) => {
  const stamp = await entityId(explorer, 'S10 STAMP canvas')
  await standAt(explorer, world(12, 2.1, 9))
  const before = await s10Board(explorer)
  const log = new SceneLog(explorer)
  await log.mark()
  for (let click = 0; click < 5; click++) assertHit(await explorer.clickEntity(stamp), stamp, 'the stamp canvas')
  const lines = await log.waitForCount(STAMP_LINE, 5)
  assert.equal(lines.length, 5, `exactly five stamps should log: ${lines.map((line) => line.text).join(' | ')}`)
  lines.forEach((line, index) => {
    const [, n, x, y, z] = STAMP_LINE.exec(line.text)!.map(Number) as [number, number, number, number, number]
    assert.equal(n, before.stamps + index + 1, 'the stamps should count up one per click')
    assert.ok(x >= STAMP_X[0] && x <= STAMP_X[1] && y >= STAMP_Y[0] && y <= STAMP_Y[1], `stamp #${n} should be on the canvas: ${line.text}`)
    assert.ok(Math.abs(z - STAMP_Z) <= FACE_TOLERANCE, `stamp #${n} should be on the canvas's face: ${line.text}`)
  })
  await boardWhen(explorer, (read) => read.stamps === before.stamps + 5 && read.live === before.live + 5, 'five more stamps and live dots')
}, options)

scenario('S10 the five stamps step along a diagonal', async () => {}, {
  ...options,
  todo: '/click_entity aims at the entity\'s anchor, never at a world point, so the five stamps land on one spot; the diagonal\'s five points have no console aim'
})

scenario('S10 a press on the stroke canvas without a turn paints no stroke', async ({ explorer }) => {
  // the script's negative rows: a press and release within a tick, and a hold with a still camera,
  // paint one dot or none, never a stroke
  const stroke = await entityId(explorer, 'S10 STROKE canvas')
  await standAt(explorer, world(14, 2.2, 9))
  const log = new SceneLog(explorer)
  const noStroke = async (what: string): Promise<void> => {
    await log.waitFor(HELD)
    const end = await log.waitFor(HOLD_END)
    const dots = ENDED.exec(end.text)
    assert.ok(!dots || Number(dots[1]) <= 1, `${what} should paint one dot or none: ${end.text}`)
  }

  await log.mark()
  assertHit(await explorer.clickEntity(stroke), stroke, 'the stroke canvas')
  await noStroke('a click')

  await log.mark()
  assertHit(await explorer.clickEntity(stroke, { event: 'down' }), stroke, 'the stroke canvas')
  try {
    await new Promise((resolve) => setTimeout(resolve, STILL_HOLD_MS))
  } finally {
    await explorer.clickEntity(stroke, { event: 'up' })
  }
  await noStroke('a hold with a still camera')
}, options)

scenario('S10 turning the camera while the press is held paints a stroke', async ({ explorer, t }) => {
  const stroke = await entityId(explorer, 'S10 STROKE canvas')
  const feet = await standAt(explorer, world(14, 2.2, 9))
  const eye = await centreRayEye(explorer, t)
  if (!eye) return
  // left to right across the canvas (x 2396.2 to 2399.8), on its middle row
  const aims = [12.8, 13.4, 14, 14.6, 15.2].map((x) => aimThrough(feet, eye, world(x, 2.2, 9)))
  await approach(explorer, feet, aims[0]!)
  assert.equal((await pointerTarget(explorer)).container, stroke, 'the screen centre should rest on the stroke canvas before the press')
  const before = await s10Board(explorer)
  const log = new SceneLog(explorer)
  await log.mark()
  await heldSweep(explorer, stroke, feet, aims.slice(1))
  await log.waitFor(HELD)
  await log.waitFor(STARTED)
  const end = await log.waitFor(ENDED)
  const dots = Number(ENDED.exec(end.text)![1])
  assert.ok(dots > 1, `a turn during the hold should paint more than one dot: ${end.text}`)
  await boardWhen(explorer, (read) => read.strokes === before.strokes + 1 && read.strokeDots === before.strokeDots + dots, 'the stroke and its dots')
}, options)

scenario('S10 a stroke turned down onto the decoy paints nothing there', async ({ explorer, t }) => {
  const stroke = await entityId(explorer, 'S10 STROKE canvas')
  const decoy = await entityId(explorer, 'S10 DECOY strip')
  const feet = await standAt(explorer, world(14, 2.2, 9))
  const eye = await centreRayEye(explorer, t)
  if (!eye) return
  // down the canvas's middle (bottom edge y 1.0) onto the strip below it (y 0.2 to 1.0)
  const aims = [2.2, 1.7, 1.25, 0.75, 0.45].map((y) => aimThrough(feet, eye, world(14, y, 9)))
  await approach(explorer, feet, aims[0]!)
  const log = new SceneLog(explorer)
  await log.mark()
  await heldSweep(explorer, stroke, feet, aims.slice(1))
  await log.waitFor(STARTED)
  const leftCanvas = await log.waitFor(/^\[S10-PAINT\] stroke sample left the canvas \(hit entityId (\S+)\) -- no dot painted/)
  assert.equal(/hit entityId (\S+)\)/.exec(leftCanvas.text)![1], String(decoy), `the sample off the canvas should land on the decoy strip: ${leftCanvas.text}`)
  const end = await log.waitFor(ENDED)
  assert.ok(Number(ENDED.exec(end.text)![3]) > 0, `the stroke's end should count the samples off the canvas: ${end.text}`)
}, options)

scenario('S10 painting past 40 dots recycles the oldest', async ({ explorer }) => {
  // stamps fill the same pool as strokes, one dot a click
  const stamp = await entityId(explorer, 'S10 STAMP canvas')
  await standAt(explorer, world(10, 2.1, 9))
  const before = await s10Board(explorer)
  const log = new SceneLog(explorer)
  await log.mark()
  const clicks = POOL_MAX - before.live + 1
  for (let click = 0; click < clicks; click++) assertHit(await explorer.clickEntity(stamp), stamp, 'the stamp canvas')
  // the scene logs the pool's first recycle only
  if (before.recycles === 0) await log.waitFor(/^\[S10-PAINT\] dot pool full at 40 -- painting now recycles the oldest dot$/)
  await boardWhen(explorer, (read) => read.live === POOL_MAX && read.recycles === before.recycles + 1, 'a full pool that recycled one dot')
}, options)

scenario('S10 the clear button wipes the dots and keeps the counters', async ({ explorer, restore }) => {
  restore(async () => {
    await explorer.setCameraMode('third_person')
    if ((await explorer.photoMode()).active) await explorer.photoMode('off')
  })
  const clear = await entityId(explorer, 'S10 CLEAR CANVAS button')
  // a 4 m shot west, clear of both canvases
  await standAt(explorer, world(8, 1, 6))
  const before = await s10Board(explorer)
  const log = new SceneLog(explorer)
  await log.mark()
  assertHit(await explorer.clickEntity(clear), clear, 'the clear button')
  await log.waitFor(/^\[S10-PAINT\] canvas cleared \(world button\) -- clear #\d+$/)
  const after = await boardWhen(explorer, (read) => read.live === 0 && read.clears === before.clears + 1, 'no live dot and one more clear')
  assert.deepEqual(
    { stamps: after.stamps, strokeDots: after.strokeDots, strokes: after.strokes, offCanvas: after.offCanvas, recycles: after.recycles },
    { stamps: before.stamps, strokeDots: before.strokeDots, strokes: before.strokes, offCanvas: before.offCanvas, recycles: before.recycles },
    'a clear should leave every other counter as it was'
  )
  await explorer.setCameraMode('third_person')
}, options)
