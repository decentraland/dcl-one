// Synthetic input showcase, S2: jump and the vertical (`MCP_SHOWCASE.md`: S2 steps 1 to 3). A 1.2 m
// platform north of the S1 wall, too tall to step onto, with a pressure plate on top whose trigger
// counts an arrival once the player has stayed on it for 0.4 s; a ground mark beyond it for a jump
// press that moves no one onto anything. The S2 board prints the arrivals and the scene-root
// `IA_JUMP` count.
//
// The script's `walk ... jump: true` has no console line. Here it is the keys a player presses:
// `ShiftLeft` and `KeyW` held, then `Space` held with them. The jump's height grows while `Space`
// is held (to about half a second), and a run jump is the higher one, which clears the 1.2 m
// platform. The press is short so the arc lands on the platform rather than past it.
//
// | Scenario                                                        | Script step   | Console lines                                   |
// | a running jump lands on the platform and counts an arrival     | 1             | `/press_key --state down\|up`, `/scene_logs`, `/inspect_component` |
// | the same approach without a jump stays on the ground            | 2, negative   | `/press_key --state down\|up`, `/player_position` |
// | a jump press on the ground counts IA_JUMP and climbs nothing    | 3             | `/press_key Space`, `/scene_logs`, `/inspect_component` |
import assert from 'node:assert/strict'
import { spec } from '../../driver/index.ts'
import { approach, boardShows, entityId, hold, mark, resetStations, SceneLog, SHOWCASE_SESSION, STATION_TIMEOUT_MS, world } from './showcase.ts'

const scenario = spec(import.meta.url)
const options = { session: SHOWCASE_SESSION, timeoutMs: STATION_TIMEOUT_MS }

/** The script's mark, 2.5 m south of the platform's centre: the capsule is flush with its face. */
const PLATFORM_STAND = world(4, 0, 22.5)
const PLATFORM_AIM = world(4, 1, 31)
/** The platform's top, and its south face (centred on local z 25, 4 m deep). */
const PLATFORM_TOP_Y = 1.2
const PLATFORM_FACE_Z = world(4, 0, 23)[2]
/** How long the running jump holds its keys: `Space` held for the jump's full height. */
const JUMP_HOLD_MS = 550
/** The script's longer push without a jump. */
const PUSH_MS = 1500
/** North of the ground jump mark: open floor, nothing that takes `IA_JUMP`. */
const GROUND_AIM = world(4, 1, 31)

const ARRIVAL = /^\[S2-JUMP\] platform arrival #\d+ -- reached via walk\(\.\.\., jump:true\)$/

scenario('S2 a running jump lands on the platform and counts an arrival', async ({ explorer, t }) => {
  await resetStations(explorer)
  const readout = await entityId(explorer, 'S2 readout')
  const plate = await entityId(explorer, 'S2 pressure plate (visual)')
  await approach(explorer, PLATFORM_STAND, PLATFORM_AIM)
  const idle = await explorer.inspect(plate, 'Material')
  const log = new SceneLog(explorer)
  await log.mark()
  await hold(explorer, ['ShiftLeft', 'KeyW', 'Space'], JUMP_HOLD_MS)
  // an arc that overshoots crosses the trigger and logs a fly-through instead
  const outcome = await log.waitFor(/^\[S2-JUMP\] platform (arrival|fly-through)/, 8000).catch(() => null)
  const at = await explorer.position()
  t.diagnostic(`after the jump: (${at.x}, ${at.y}, ${at.z}); ${outcome?.text ?? 'no S2 line'}`)
  assert.ok(outcome, `the jump should reach the plate's trigger; the player is at (${at.x}, ${at.y}, ${at.z})`)
  assert.match(outcome.text, ARRIVAL, 'the jump should land and stay on the platform, not fly over it')
  assert.ok(at.y > PLATFORM_TOP_Y - 0.1, `the player should stand on the platform's top (y ${PLATFORM_TOP_Y}), not at y ${at.y}`)
  // the plate turns from grey to green while the player stands on it
  assert.notDeepEqual(await explorer.inspect(plate, 'Material'), idle, 'the pressure plate should change colour')
  await boardShows(explorer, readout, /^platform arrivals: 1\n/, 'the S2 readout to count one arrival')
}, options)

scenario('S2 the same approach without a jump stays on the ground', async ({ explorer }) => {
  await approach(explorer, PLATFORM_STAND, PLATFORM_AIM)
  const log = new SceneLog(explorer)
  await log.mark()
  await hold(explorer, ['KeyW'], PUSH_MS)
  await log.none(/^\[S2-JUMP\] platform arrival/)
  const at = await explorer.position()
  // 1.2 m is above the step the avatar walks up: the face holds it
  assert.ok(at.y < 0.5, `the player should still be on the ground, not at y ${at.y}`)
  assert.ok(at.z < PLATFORM_FACE_Z, `the player should still be south of the platform's face at z ${PLATFORM_FACE_Z}, not at z ${at.z}`)
}, options)

scenario('S2 a jump press on the ground counts IA_JUMP and climbs nothing', async ({ explorer }) => {
  const readout = await entityId(explorer, 'S2 readout')
  await approach(explorer, await mark(explorer, 'S2 ground jump mark'), GROUND_AIM)
  const log = new SceneLog(explorer)
  await log.mark()
  // an unaimed press: no command aim may bind it to an entity
  await explorer.clearPointer()
  await explorer.key('Space')
  const line = await log.waitFor(/^\[S6-GLOBAL\] IA_JUMP scene-root broadcast -- count now (\d+)$/)
  const count = /count now (\d+)$/.exec(line.text)![1]!
  await boardShows(explorer, readout, new RegExp(`\\nglobal IA_JUMP presses: ${count} \\(see S6\\)$`), `the S2 readout to show IA_JUMP ${count}`)
  // the jump action moves no one onto the platform: only the run and jump together do
  await log.none(/^\[S2-JUMP\] platform arrival/)
}, options)
