// Synthetic input showcase, setup and pre-flight (`MCP_SHOWCASE.md`: Setup, Pre-flight checks 1 to
// 6). The pre-flight settles that a coordinate a command hands back can be fed to another, that the
// log keeps the client's lines apart, that captures and reloads answer as they say. Every later
// station shares this client and scene (`showcase.ts`).
//
// | Scenario                                                        | Script step   | Console lines                                   |
// | the client is a scene preview standing in the showcase          | Setup 1, 2    | `/help`, `/scene_loading_state`, `/scene_logs`  |
// | the S8 toggle is reached from its approach mark                 | Pre-flight    | `/move_player_to --camera-target`, `/click_entity` |
// | a scene UI element's centre fed back to a click names it        | check 1       | todo: no console line reads scene UI positions  |
// | a screenshot states the screen it scaled from                   | check 2       | `/screenshot --max-width`                       |
// | a screen position is the frustum's, not what is visible         | check 3       | `/entity_screen_position`                       |
// | the scene's log keeps the client's lines out unless asked       | check 4       | `/scene_logs`, `/scene_logs --client`           |
// | a capture sequence returns frames, not images                   | check 5       | `/screenshot --count`                           |
// | a reload answers once the new scene runs                        | check 6       | `/reload --current --wait`                      |
import assert from 'node:assert/strict'
import { spec } from '../../driver/index.ts'
import { approach, assertHit, entityId, initMap, SceneLog, sceneLines, SHOWCASE_SESSION, SHOWCASE_SOURCE, STATION_TIMEOUT_MS, world } from './showcase.ts'

const scenario = spec(import.meta.url)
const options = { session: SHOWCASE_SESSION, timeoutMs: STATION_TIMEOUT_MS }

/** The commands every station needs; the last two exist only in a scene preview. */
const REQUIRED_COMMANDS = [
  '/click_entity',
  '/hover_entity',
  '/scene_logs',
  '/camera_mode',
  '/photo_mode',
  '/teleport',
  '/screenshot',
  '/scene_entities',
  '/entity_screen_position',
  '/inspect_component',
  '/press_key',
  '/click_at',
  '/move_player_to',
  '/debug_pointer'
]

scenario('Pre-flight the client is a scene preview standing in the showcase', async ({ explorer, t }) => {
  t.diagnostic(`running ${SHOWCASE_SOURCE}`)
  const help = await explorer.run('/help')
  const missing = REQUIRED_COMMANDS.filter((command) => !new RegExp(`(^|\\s)${command}(\\s|$)`, 'm').test(help))
  assert.deepEqual(missing, [], 'the client should list every command the stations use (the last two only in a scene preview)')
  const state = await explorer.sceneState()
  assert.equal(state.isReady, true, `the scene under the player should be running (state ${state.state})`)
  const { ids, marks } = await initMap(explorer)
  t.diagnostic(`[INIT] named ${ids.size} entities and ${marks.size} marks`)
  const logs = sceneLines(await explorer.sceneLogRead({ since: 0 }))
  assert.ok(logs.some((line) => line.text === '[INIT] synthetic-input-showcase starting'), 'the showcase should have logged its start')
  assert.ok(logs.some((line) => /^\[INIT\] base parcel 149,149 -- world offset \(2384, 0, 2384\)/.test(line.text)), 'the scene should name its base parcel and offset')
}, options)

scenario('Pre-flight the S8 toggle is reached from its approach mark', async ({ explorer }) => {
  // the script's sweet spot: north of both S10 canvases and south of the toggle, so nothing else is
  // in the line; from the east the ray reaches RESET ALL, from the south the S10 stroke canvas
  const toggle = await entityId(explorer, 'S8 world toggle button')
  const log = new SceneLog(explorer)
  await explorer.setCameraMode('first_person')
  await approach(explorer, world(13, 0, 12), world(13, 1, 16))
  await log.mark()
  assertHit(await explorer.clickEntity(toggle), toggle, 'the S8 toggle')
  await log.waitFor(/^\[S8-UI\] panel opened$/)
  assert.ok((await explorer.uiTexts()).some((text) => text.includes('S8 -- SCENE UI PANEL')), 'the S8 panel should show')
  await log.mark()
  assertHit(await explorer.clickEntity(toggle), toggle, 'the S8 toggle')
  await log.waitFor(/^\[S8-UI\] panel closed$/)
}, options)

scenario('Pre-flight a scene UI element\'s centre fed back to a click names it', async () => {}, {
  ...options,
  todo: 'no console line lists scene UI elements with their screen rectangles, so there is no centre to feed back to /click_at'
})

scenario('Pre-flight a screenshot states the screen it scaled from', async ({ explorer }) => {
  const wide = await explorer.screenshot({ maxWidth: 640, jpg: true })
  // a separate call: two captures at once collide on the capture gate
  const narrow = await explorer.screenshot({ maxWidth: 320, jpg: true })
  assert.ok(wide.screen && narrow.screen, 'both replies should name the screen')
  assert.deepEqual(narrow.screen, wide.screen, 'only the capture size should move between the two')
  assert.equal(wide.width, Math.min(640, wide.frame.width))
  assert.equal(narrow.width, Math.min(320, narrow.frame.width))
  assert.match(wide.caption, new RegExp(`\\(screen ${wide.screen.width}x${wide.screen.height}`), 'the caption should state the screen')
}, options)

scenario('Pre-flight a screen position is the frustum\'s, not what is visible', async ({ explorer }) => {
  const sign = await entityId(explorer, 'S1 sign')
  const wall = await entityId(explorer, 'S1 end wall')
  // the spawn view, north down the S1 lane: the wall at its end is in frame
  await approach(explorer, world(4, 0, 1.5), world(4, 1, 10))
  const facing = await explorer.entityScreenPosition(wall)
  assert.equal(facing.onScreen, true, 'the S1 end wall should be on screen from the spawn view')
  // behind the wall, facing south at it: the sign beyond is hidden by the wall, and still reported
  await approach(explorer, world(4, 0, 20), world(4, 1, 15))
  const hidden = await explorer.entityScreenPosition(sign)
  assert.equal(hidden.inFront, true, 'the S1 sign should be in front of the camera')
  assert.equal(hidden.onScreen, true, 'the S1 sign should be reported on screen although the wall hides it: occlusion is not evaluated')
}, options)

scenario('Pre-flight the scene\'s log keeps the client\'s lines out unless asked', async ({ explorer }) => {
  const plain = await explorer.sceneLogRead({ count: 50 })
  assert.equal(plain.source, 'scene')
  const strays = plain.lines.filter((line) => /^\d+ \[[^\]]*\] \[client:/.test(line))
  assert.deepEqual(strays, [], 'a plain read should hold no client line')
  const withClient = await explorer.sceneLogRead({ count: 50, client: true })
  assert.equal(withClient.source, 'scene+client')
}, options)

scenario('Pre-flight a capture sequence returns frames, not images', async ({ explorer }) => {
  const sequence = await explorer.captureSequence({ count: 5, intervalSeconds: 0.1, maxWidth: 320 })
  assert.equal(sequence.count, 5)
  assert.equal(sequence.frames.length, 5)
  for (const frame of sequence.frames) assert.ok(frame.path.length > 0, `frame ${frame.index} should name where it is kept`)
  assert.ok(sequence.late >= 0 && sequence.late <= 5)
  assert.equal(typeof sequence.meanIntervalSeconds, 'number')
}, options)

scenario('Pre-flight a reload answers once the new scene runs', async ({ explorer }) => {
  // last: it puts every counter back to zero, as the stations expect
  const log = new SceneLog(explorer)
  await log.mark()
  const reload = await explorer.reload()
  assert.equal(reload.reloaded, true)
  assert.equal(reload.settled, true, `the reload should settle: ${reload.warning ?? ''}`)
  assert.equal(reload.sceneState, 'running')
  assert.ok((reload.ticksWaited ?? 0) >= 2, `the new scene should have ticked (ticksWaited ${reload.ticksWaited})`)
  await log.waitFor(/^\[INIT\] synthetic-input-showcase starting$/)
}, options)
