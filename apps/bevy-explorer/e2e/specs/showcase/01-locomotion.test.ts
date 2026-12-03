// Synthetic input showcase, S1: the locomotion lane (`MCP_SHOWCASE.md`: S1 steps 1 to 6, and the
// `IA_FORWARD` row of the negative-case summary). A lane north from the 0m marker to an end wall;
// the scene measures each burst of movement (`[S1-LOCOMOTION] burst finished: ...`) and its readout
// board prints the scene-root `IA_FORWARD` count.
//
// The script's `walk` has no console line. A timed burst here holds the movement keys: `KeyW`
// forward, with `ShiftLeft` (the run modifier) or `ControlLeft` (walk) held first, and nothing for
// the default jog. Holding `KeyW` is a forward press, so these bursts count on `IA_FORWARD`, which
// the script's `walk` never does. Step 5 therefore resets and walks with `/walk_player_to`, the
// movement controller's own walk, which presses no key.
//
// | Scenario                                                        | Script step   | Console lines                                   |
// | the S1 readout faces the lane from its far end                  | 1             | `/move_player_to`, `/entity_screen_position`, `/inspect_component` |
// | walk, jog and run bursts order by speed and distance            | 2, 3          | `/press_key --state down\|up`, `/scene_logs`    |
// | a run into the end wall stops against it                        | 4             | `/press_key --state down\|up`, `/player_position` |
// | a walk through the movement controller leaves IA_FORWARD at 0   | 5, negative   | `/walk_player_to`, `/inspect_component`         |
// | a forward press counts one IA_FORWARD                           | 6             | `/press_key KeyW`, `/scene_logs`, `/inspect_component` |
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { spec } from '../../driver/index.ts'
import type { Explorer } from '../../driver/explorer.ts'
import { sleep, until } from '../../driver/wait.ts'
import { approach, boardShows, entityId, hold, mark, resetStations, SceneLog, SHOWCASE_SESSION, STATION_TIMEOUT_MS, type SceneLine, type Vec3, world } from './showcase.ts'

const scenario = spec(import.meta.url)
const options = { session: SHOWCASE_SESSION, timeoutMs: STATION_TIMEOUT_MS }

/** North down the lane, from the 0m marker. */
const LANE_AIM = world(4, 1, 16)
/** The end wall's south face: the wall is centred on local z 18.5 and 0.4 m deep. */
const WALL_FACE_Z = world(4, 0, 18.3)[2]
/** The script's burst: 1.2 s from the 0m marker, the same for every gait so they compare. */
const BURST_MS = 1200
/** Long enough at run speed to reach the wall from the 0m marker with time to spare. */
const WALL_RUN_MS = 3000
/** After a move: the scene logs the move as a teleport and a micro-burst once the player has been
 *  still for its grace (0.35 s); a burst read starts after both. */
const SETTLE_MS = 1000
/** A burst line under this distance is the micro-burst a move leaves, not the burst asked for. */
const MICRO_BURST_M = 0.3

type Gait = 'walk' | 'jog' | 'run'
/** The key held before `KeyW` to set the gait: jog is the default. */
const GAIT_KEYS: Record<Gait, string[]> = { walk: ['ControlLeft', 'KeyW'], jog: ['KeyW'], run: ['ShiftLeft', 'KeyW'] }

const BURST = /^\[S1-LOCOMOTION\] burst finished: distance=([\d.]+)m over ([\d.]+)s avgSpeed=([\d.]+)m\/s sustainedSpeed=([\d.]+)m\/s bucket=(\w+)$/
const TELEPORT = /^\[S1-LOCOMOTION\] teleport detected/

/** One `burst finished` line, read. `dropped` counts the `teleport detected` lines the scene logged
 *  during the burst: ticks its filter dropped, which make the burst under-read. */
interface Burst {
  text: string
  distance: number
  sustained: number
  dropped: number
  endZ: number
}

/** The first burst line since the cursor that is not a move's micro-burst. */
async function nextBurst(log: SceneLog, timeoutMs = 10_000): Promise<SceneLine> {
  const real = (line: SceneLine): boolean => Number(BURST.exec(line.text)?.[1] ?? 0) >= MICRO_BURST_M
  const lines = await until(() => log.matching(BURST), (found) => found.some(real), {
    timeoutMs,
    intervalMs: 250,
    what: 'a [S1-LOCOMOTION] burst finished line'
  })
  return lines.find(real)!
}

/** A timed burst at `gait` from `stand`, facing `lookAt`, read from the scene's log. */
async function burst(explorer: Explorer, stand: Vec3, lookAt: Vec3, gait: Gait, ms: number): Promise<Burst> {
  const log = new SceneLog(explorer)
  await approach(explorer, stand, lookAt)
  await sleep(SETTLE_MS)
  await log.mark()
  await hold(explorer, GAIT_KEYS[gait], ms)
  const line = await nextBurst(log)
  const match = BURST.exec(line.text)!
  const dropped = (await log.matching(TELEPORT)).filter((other) => other.seq < line.seq).length
  const end = await explorer.position()
  return { text: line.text, distance: Number(match[1]), sustained: Number(match[4]), dropped, endZ: end.z }
}

function report(t: TestContext, gait: string, reading: Burst): void {
  t.diagnostic(`${gait}: ${reading.text}${reading.dropped ? ` (${reading.dropped} ticks dropped mid-burst)` : ''}`)
}

scenario('S1 the S1 readout faces the lane from its far end', async ({ explorer }) => {
  await resetStations(explorer)
  const readout = await entityId(explorer, 'S1 readout')
  await approach(explorer, await mark(explorer, 'S1 0m marker'), LANE_AIM)
  // the board sits by the end wall, in frame for the whole walk north (not above the spawn point)
  const seen = await explorer.entityScreenPosition(readout)
  assert.equal(seen.inFront, true, 'the S1 readout should be ahead of the camera facing north')
  assert.equal(seen.onScreen, true, 'the S1 readout should be in frame from the 0m marker facing north')
  await boardShows(
    explorer,
    readout,
    /^player: \(.+\)\nlast burst: .+\nglobal IA_FORWARD count: \d+ \(see S6\)\n\(walk does NOT increment IA_FORWARD\)$/,
    'the S1 readout to show the player, the last burst and the IA_FORWARD count'
  )
}, options)

scenario('S1 walk, jog and run bursts order by speed and distance', async ({ explorer, t }) => {
  const start = await mark(explorer, 'S1 0m marker')
  const take = async (): Promise<Record<Gait, Burst>> => ({
    walk: await burst(explorer, start, LANE_AIM, 'walk', BURST_MS),
    jog: await burst(explorer, start, LANE_AIM, 'jog', BURST_MS),
    run: await burst(explorer, start, LANE_AIM, 'run', BURST_MS)
  })
  // a burst with ticks dropped mid-burst under-reads: the script retakes all three and judges the repeat
  let set = await take()
  for (const [gait, reading] of Object.entries(set)) report(t, gait, reading)
  if (Object.values(set).some((reading) => reading.dropped > 0)) {
    t.diagnostic('a burst dropped ticks mid-burst: retaking all three')
    set = await take()
    for (const [gait, reading] of Object.entries(set)) report(t, gait, reading)
  }
  const { walk, jog, run } = set
  assert.ok(walk.sustained < jog.sustained && jog.sustained < run.sustained,
    `sustainedSpeed should rise walk < jog < run: ${walk.sustained}, ${jog.sustained}, ${run.sustained}`)
  assert.ok(walk.distance < jog.distance && jog.distance < run.distance,
    `distance should rise walk < jog < run: ${walk.distance}, ${jog.distance}, ${run.distance}`)
  // a burst that reached the wall was clipped, and the comparison is void
  for (const [gait, reading] of Object.entries(set)) {
    assert.ok(reading.endZ < WALL_FACE_Z - 0.5, `the ${gait} burst should end short of the end wall (z ${reading.endZ}); shorten all three equally if not`)
  }
}, options)

scenario('S1 a run into the end wall stops against it', async ({ explorer, t }) => {
  const sixteen = await mark(explorer, 'S1 16m marker')
  const reading = await burst(explorer, await mark(explorer, 'S1 0m marker'), LANE_AIM, 'run', WALL_RUN_MS)
  report(t, 'run into the wall', reading)
  // the wall's collider holds the player a capsule radius short of its south face, past the 16m marker
  assert.ok(reading.endZ < WALL_FACE_Z, `the player should stop short of the wall's face at z ${WALL_FACE_Z}, not at z ${reading.endZ}`)
  assert.ok(reading.endZ > sixteen[2], `the player should reach the wall, past the 16m marker at z ${sixteen[2]}, not stop at z ${reading.endZ}`)
}, options)

scenario('S1 a walk through the movement controller leaves IA_FORWARD at 0', async ({ explorer }) => {
  // the bursts above pressed KeyW, which counts on IA_FORWARD here: start from zero again
  await resetStations(explorer)
  const readout = await entityId(explorer, 'S1 readout')
  const start = await mark(explorer, 'S1 0m marker')
  const eight = await mark(explorer, 'S1 8m marker')
  await approach(explorer, start, LANE_AIM)
  await boardShows(explorer, readout, /global IA_FORWARD count: 0 \(see S6\)/, 'the S1 readout to read IA_FORWARD 0 after the reset')
  const log = new SceneLog(explorer)
  await log.mark()
  await explorer.walkTo(eight[0], 0, eight[2])
  const end = await explorer.position()
  assert.ok(end.z - start[2] > 4, `the walk should have moved the player up the lane (from z ${start[2]} to z ${end.z})`)
  await log.none(/^\[S6-GLOBAL\] IA_FORWARD /)
  await boardShows(explorer, readout, /global IA_FORWARD count: 0 \(see S6\)/, 'the S1 readout to still read IA_FORWARD 0 after the walk')
}, options)

scenario('S1 a forward press counts one IA_FORWARD', async ({ explorer }) => {
  const readout = await entityId(explorer, 'S1 readout')
  const log = new SceneLog(explorer)
  await log.mark()
  // the script's unaimed `press_input action: forward`: a tap of the key bound to it
  await explorer.clearPointer()
  await explorer.key('KeyW')
  await log.waitFor(/^\[S6-GLOBAL\] IA_FORWARD scene-root broadcast -- count now 1$/)
  await boardShows(explorer, readout, /global IA_FORWARD count: 1 \(see S6\)/, 'the S1 readout to read IA_FORWARD 1 after the press')
}, options)
