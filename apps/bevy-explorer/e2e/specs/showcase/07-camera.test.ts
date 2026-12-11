// Synthetic input showcase, S7 camera look (`MCP_SHOWCASE.md`: S7, steps 1 to 7). Four markers
// around the stand mark log when the camera's forward enters their aim cone (18 degrees to enter,
// 30 to leave); a camera mode area forces first person; a virtual camera takes the view and hands
// it back with a blend.
//
// The script's `look_at` and `camera_look` map to `/move_player_to <stand> --camera-target
// <point>`, which turns the camera along the line from the player's feet to the point. There is no
// turn by a delta, and no reply carries the camera's rotation or an aim error, so those parts are
// `todo`. The marker counters on the readout are read as deltas, as the script asks.
//
// | Scenario                                                        | Script step | Console lines                                   |
// | the stand mark aimed at MARKER-L enters its aim                 | 1           | `/camera_mode`, `/move_player_to --camera-target` |
// | a second aim at MARKER-L does not enter it again                | 2           | `/move_player_to --camera-target`               |
// | a relative pan turns the yaw on the board                       | 3, pan      | todo: no turn by a delta                        |
// | MARKER-R taken with its own aim enters once and does not flap   | 3           | `/move_player_to --camera-target`               |
// | MARKER-U out of third-person reach reports the shortfall        | 4, part     | todo: no aim error in a reply                   |
// | MARKER-U is reached in first person                             | 4           | `/camera_mode first_person`, `/move_player_to`  |
// | the camera pitches down to MARKER-D                             | 5, pitch    | todo: the camera is aimed from the feet         |
// | an aim at MARKER-D enters its aim                               | 5           | `/move_player_to --camera-target`               |
// | a camera mode area refuses a mode change and names its scene    | 6           | `/camera_mode` refused, `/camera_state`         |
// | a screenshot after a virtual camera hands back waits the blend  | 7           | `/click_entity`, `/camera_state`, `/screenshot` |
import assert from 'node:assert/strict'
import { ConsoleError, spec, until } from '../../driver/index.ts'
import type { Explorer } from '../../driver/explorer.ts'
import { approach, assertHit, board, entityId, mark, resetStations, SceneLog, SHOWCASE_SESSION, STATION_TIMEOUT_MS, world, type Vec3 } from './showcase.ts'

const scenario = spec(import.meta.url)
const options = { session: SHOWCASE_SESSION, timeoutMs: STATION_TIMEOUT_MS }

/** How long a marker's aim is watched for a flap after it entered. */
const FLAP_WATCH_MS = 3000
/** The virtual camera turns itself off this long after a click (`S7_VCAM_AUTO_OFF_SEC`). */
const VCAM_AUTO_OFF_MS = 8000

type MarkerKey = 'L' | 'R' | 'U' | 'D'

const MARKERS: Record<MarkerKey, string> = {
  L: 'MARKER-L (left)',
  R: 'MARKER-R (right)',
  U: 'MARKER-U (up)',
  D: 'MARKER-D (down)'
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function entered(key: MarkerKey): RegExp {
  return new RegExp(`^\\[S7-CAMERA\\] ${escape(MARKERS[key])} entered aim \\(angle [\\d.]+ deg\\)$`)
}

function left(key: MarkerKey): RegExp {
  return new RegExp(`^\\[S7-CAMERA\\] ${escape(MARKERS[key])} left aim \\(angle [\\d.]+ deg\\)$`)
}

/** The S7 readout: the camera's yaw as the scene reads it, and each marker's count. */
interface S7Board {
  yaw: number
  counts: Record<MarkerKey, number>
}

const S7_BOARD = /yaw: (-?[\d.]+) {2}pitch: -?[\d.]+\nL:(\d+) R:(\d+) U:(\d+) D:(\d+)/

async function s7Board(explorer: Explorer): Promise<S7Board> {
  const text = await board(explorer, await entityId(explorer, 'S7 readout'))
  const found = S7_BOARD.exec(text)
  assert.ok(found, `the S7 readout should show the yaw, pitch and marker counts: ${JSON.stringify(text)}`)
  return {
    yaw: Number(found[1]),
    counts: { L: Number(found[2]), R: Number(found[3]), U: Number(found[4]), D: Number(found[5]) }
  }
}

/** Waits for the readout (it redraws every six frames) to show `key` at `count`. */
function boardCount(explorer: Explorer, key: MarkerKey, count: number): Promise<S7Board> {
  return until(() => s7Board(explorer), (read) => read.counts[key] === count, {
    timeoutMs: 5000,
    intervalMs: 250,
    what: `the S7 readout to count ${MARKERS[key]} at ${count}`
  })
}

async function markerPoint(explorer: Explorer, key: MarkerKey): Promise<Vec3> {
  return mark(explorer, `S7 ${MARKERS[key]} aim point`)
}

/** Aims at MARKER-L from the stand mark: the start of every marker step, so each step sees L entered
 *  and the other markers out of their cones. */
async function aimAtLeft(explorer: Explorer): Promise<Vec3> {
  const stand = await mark(explorer, 'S7 stand mark')
  await approach(explorer, stand, await markerPoint(explorer, 'L'))
  return stand
}

/** A console refusal (`{"refused", "cause"}`), read from the failed command's output. */
interface Refusal {
  refused: string
  cause?: { holder?: string; scene?: string | null; sceneHash?: string | null; mode?: string }
}

async function refusalOf(work: Promise<unknown>, what: string): Promise<Refusal> {
  try {
    await work
  } catch (error) {
    if (!(error instanceof ConsoleError)) throw error
    const start = error.output.indexOf('{')
    const end = error.output.lastIndexOf('}')
    assert.ok(start >= 0 && end > start, `${what}: the refusal should be JSON: ${error.output}`)
    return JSON.parse(error.output.slice(start, end + 1)) as Refusal
  }
  assert.fail(`${what} should be refused`)
}

/** What `/camera_state` reports (`crates/user_input/src/debug_panel.rs`). */
interface CameraState {
  level: string
  levelInEffect: string | null
  blending: boolean
  override: boolean
}

async function cameraState(explorer: Explorer): Promise<CameraState> {
  return JSON.parse(await explorer.run('/camera_state')) as CameraState
}

function waitCamera(explorer: Explorer, done: (state: CameraState) => boolean, what: string, timeoutMs = 5000): Promise<CameraState> {
  return until(() => cameraState(explorer), done, { timeoutMs, intervalMs: 200, what })
}

scenario('S7 the stand mark aimed at MARKER-L enters its aim', async ({ explorer }) => {
  await resetStations(explorer)
  await explorer.setCameraMode('third_person')
  const before = await s7Board(explorer)
  const log = new SceneLog(explorer)
  await log.mark()
  // the move lands like a look_at: the camera takes the direction to the marker on arrival
  await aimAtLeft(explorer)
  await log.waitFor(entered('L'))
  await boardCount(explorer, 'L', before.counts.L + 1)
}, options)

scenario('S7 a second aim at MARKER-L does not enter it again', async ({ explorer }) => {
  await explorer.setCameraMode('third_person')
  await aimAtLeft(explorer)
  const before = await s7Board(explorer)
  const log = new SceneLog(explorer)
  await log.mark()
  // L is entered and its 30 degree release cone keeps it so: a re-aim at it is no new entry
  await aimAtLeft(explorer)
  await log.none(entered('L'), FLAP_WATCH_MS)
  assert.equal((await s7Board(explorer)).counts.L, before.counts.L, 'the readout should keep the L count the first aim left')
}, options)

scenario('S7 a relative pan turns the yaw on the board', async () => {}, {
  ...options,
  todo: 'no console line turns the camera by a delta (camera_look); /move_player_to --camera-target aims at a point, which the next scenario uses to take MARKER-R'
})

scenario('S7 MARKER-R taken with its own aim enters once and does not flap', async ({ explorer }) => {
  await explorer.setCameraMode('third_person')
  const stand = await aimAtLeft(explorer)
  const before = await s7Board(explorer)
  const log = new SceneLog(explorer)
  await log.mark()
  await approach(explorer, stand, await markerPoint(explorer, 'R'))
  await log.waitFor(entered('R'))
  // the boom keeps easing after the aim lands: the cone's hysteresis must hold R entered
  await new Promise((resolve) => setTimeout(resolve, FLAP_WATCH_MS))
  assert.equal((await log.matching(entered('R'))).length, 1, 'MARKER-R should enter exactly once')
  assert.deepEqual((await log.matching(left('R'))).map((line) => line.text), [], 'MARKER-R should not leave its aim')
  await log.waitFor(left('L'))
  const after = await boardCount(explorer, 'R', before.counts.R + 1)
  const turned = Math.abs(after.yaw - before.yaw) % 360
  assert.ok(Math.min(turned, 360 - turned) > 90, `the readout's yaw should turn from L to R (${before.yaw} to ${after.yaw})`)
}, options)

scenario('S7 MARKER-U out of third-person reach reports the shortfall', async () => {}, {
  ...options,
  todo: 'the script asserts a look_at reply with aimErrorDegrees and a rig-limit warning; /move_player_to --camera-target replies with the player position only, and no reply gives the aim error'
})

scenario('S7 MARKER-U is reached in first person', async ({ explorer, restore }) => {
  restore(async () => {
    await explorer.setCameraMode('third_person')
  })
  await explorer.setCameraMode('third_person')
  const stand = await aimAtLeft(explorer)
  await explorer.setCameraMode('first_person')
  const before = await s7Board(explorer)
  const log = new SceneLog(explorer)
  await log.mark()
  // straight up from the feet: first person's pitch limit (89 degrees) leaves U inside its cone
  await approach(explorer, stand, await markerPoint(explorer, 'U'))
  await log.waitFor(entered('U'))
  await boardCount(explorer, 'U', before.counts.U + 1)
  await explorer.setCameraMode('third_person')
}, options)

scenario('S7 the camera pitches down to MARKER-D', async () => {}, {
  ...options,
  todo: '/move_player_to --camera-target aims the camera along the line from the player\'s feet, which rises slightly to MARKER-D (y 0.3), so the camera does not pitch down as the script\'s look_at from the eyes does'
})

scenario('S7 an aim at MARKER-D enters its aim', async ({ explorer }) => {
  await explorer.setCameraMode('third_person')
  const stand = await aimAtLeft(explorer)
  const before = await s7Board(explorer)
  const log = new SceneLog(explorer)
  await log.mark()
  await approach(explorer, stand, await markerPoint(explorer, 'D'))
  await log.waitFor(entered('D'))
  await boardCount(explorer, 'D', before.counts.D + 1)
}, options)

scenario('S7 a camera mode area refuses a mode change and names its scene', async ({ explorer, restore }) => {
  const outside = await mark(explorer, 'S7 camera-mode area outside mark')
  const north: Vec3 = [outside[0], 1, outside[2] + 8]
  restore(async () => {
    // never leave the player inside the area, where every later mode change is refused
    await approach(explorer, outside, north)
  })
  const log = new SceneLog(explorer)
  await approach(explorer, outside, north)
  await waitCamera(explorer, (state) => !state.override, 'the camera to be free outside the area')
  const outsideMode = await explorer.setCameraMode('third_person')
  assert.equal(outsideMode.after, 'third_person', 'outside the area the mode change should go through')

  // the script walks west into the area at walking pace, or moves there; the move is the same entry
  const centre = await mark(explorer, 'S7 camera-mode area centre')
  await log.mark()
  await approach(explorer, [centre[0], 0, centre[2]], [centre[0], 1, centre[2] + 8])
  await log.waitFor(/^\[S7-CAMERA\] player entered the camera-mode area \(#\d+\) -- first person forced$/)
  await waitCamera(explorer, (state) => state.override && state.levelInEffect === 'first_person', 'the area to force first person')

  const refusal = await refusalOf(explorer.setCameraMode('third_person'), '/camera_mode third_person inside the area')
  assert.equal(refusal.cause?.holder, 'scene', `the refusal should name a scene as the holder: ${JSON.stringify(refusal)}`)
  assert.equal(refusal.cause?.mode, 'first_person', 'the refusal should name the mode the area forces')
  const { sceneHash } = await explorer.sceneState()
  assert.equal(refusal.cause?.sceneHash, sceneHash, 'the refusal should name the scene the player stands in')
  assert.equal(typeof refusal.cause?.scene, 'string', 'the refusal should name the scene by its title')

  await log.mark()
  await approach(explorer, outside, north)
  await log.waitFor(/^\[S7-CAMERA\] player left the camera-mode area -- camera mode free again$/)
  await waitCamera(explorer, (state) => !state.override, 'the area to free the camera')
  const freed = await explorer.setCameraMode('third_person')
  assert.equal(freed.after, 'third_person', 'out of the area the same mode change should go through')
}, options)

scenario('S7 a screenshot after a virtual camera hands back waits the blend', async ({ explorer, restore }) => {
  restore(async () => {
    // the scene turns its virtual camera off by itself after 8 s
    await waitCamera(explorer, (state) => !state.override, 'the virtual camera to hand back', VCAM_AUTO_OFF_MS + 4000)
    await explorer.setCameraMode('third_person')
    if ((await explorer.photoMode()).active) await explorer.photoMode('off')
  })
  const toggle = await entityId(explorer, 'S7 virtual-camera toggle button')
  const stand = await mark(explorer, 'S7 virtual-camera stand mark')
  const log = new SceneLog(explorer)
  // first person: the toggle is 2.5 m off, close enough for the avatar to be in a third-person aim
  await explorer.setCameraMode('first_person')
  await approach(explorer, stand, world(22, 1, 13))

  await log.mark()
  assertHit(await explorer.clickEntity(toggle), toggle, 'the virtual-camera toggle')
  await log.waitFor(/^\[S7-CAMERA\] vcam on \(#\d+, click; auto-off in 8 s\)$/)
  const onAt = Date.now()
  await waitCamera(explorer, (state) => state.override, 'the virtual camera to hold the view')
  const overhead = await explorer.screenshot({ maxWidth: 640, jpg: true })
  assert.ok(overhead.image.length > 0, 'the overhead view should capture')

  // the toggle is still in line from the virtual camera; the click aims at it by id
  await log.mark()
  assertHit(await explorer.clickEntity(toggle), toggle, 'the virtual-camera toggle, from the virtual camera')
  assert.ok(Date.now() - onAt < VCAM_AUTO_OFF_MS, 'the second click should land before the auto-off')
  await log.waitFor(/^\[S7-CAMERA\] vcam off \(click\) -- the client blends back to the player camera$/)
  const back = await explorer.screenshot({ maxWidth: 640, jpg: true })
  assert.doesNotMatch(back.caption, /camera still blending/, `the capture should wait the blend out: ${back.caption}`)
  if (back.blendWaitMs > 0) {
    assert.match(back.caption, new RegExp(`, waited ${back.blendWaitMs} ms for the camera blend$`), 'a capture that waited should say so')
  }
  const state = await waitCamera(explorer, (read) => !read.override, 'the player camera to be back')
  assert.notEqual(state.levelInEffect, null, 'the player camera should be at a player level again')
  await explorer.setCameraMode('third_person')
}, options)
