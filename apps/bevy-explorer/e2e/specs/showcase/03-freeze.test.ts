// Synthetic input showcase, S3: the freeze zones (`MCP_SHOWCASE.md`: S3 steps 1 to 7, and the S3
// rows of the negative-case summary). Zone A sets an `InputModifier` that disables every gait and
// the jump; zone B, a 9 m corridor north of it, disables only the run, which falls back to jog. The
// scene recomputes the modifier from which zones the player is in, and S1's burst lines measure
// each run.
//
// The script's `walk` has no console line. A timed burst here holds the movement keys: `KeyW`
// forward, with `ShiftLeft` (the run modifier) or `ControlLeft` (walk) held first, and nothing for
// the default jog. The modifier holds these keys as it holds a person's. Nothing on this client
// walks past it (the script's `ignoreInputModifiers`), so the player leaves zone A by
// `/move_player_to`, a move the scene sees as a teleport.
//
// | Scenario                                                        | Script step   | Console lines                                   |
// | a run into zone A stops inside it and freezes the player        | 1             | `/press_key --state down\|up`, `/scene_logs`, `/inspect_component` |
// | a further run inside zone A goes nowhere                        | 2, negative   | `/press_key --state down\|up`, `/player_position` |
// | a run that ignores the modifier leaves zone A                   | 3, negative   | todo: no walk past an InputModifier             |
// | a move from zone A into zone B swaps the freeze for disableRun  | 4             | `/move_player_to`, `/scene_logs`, `/inspect_component` |
// | zone A is left and zone B entered on foot                       | 3, 4          | todo: no walk past an InputModifier             |
// | a run in zone B lands on the jog tier                           | 5, 6, negative | `/press_key --state down\|up`, `/scene_logs`   |
// | a walk in zone B keeps the walk tier                            | 7             | `/press_key --state down\|up`, `/scene_logs`    |
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { spec } from '../../driver/index.ts'
import type { Explorer } from '../../driver/explorer.ts'
import { sleep, until } from '../../driver/wait.ts'
import { approach, boardShows, entityId, hold, mark, resetStations, SceneLog, SHOWCASE_SESSION, STATION_TIMEOUT_MS, type SceneLine, type Vec3, world } from './showcase.ts'

const scenario = spec(import.meta.url)
const options = { session: SHOWCASE_SESSION, timeoutMs: STATION_TIMEOUT_MS }

const NO_ESCAPE = 'no console line walks the player past a scene\'s InputModifier (the script\'s `walk ignoreInputModifiers: true`): `/walk_player_to` and the movement keys both obey it, and `/move_player_to` is a teleport'

/** 4 m of clear run-up south of zone A, facing north. */
const ZONE_A_RUN_UP = world(11, 0, 14)
const NORTH_AIM_A = world(11, 1, 26)
/** Zone A's floor: x 9..13, z 18..22 local. */
const ZONE_A = { minX: world(9, 0, 0)[0], maxX: world(13, 0, 0)[0], minZ: world(0, 0, 18)[2], maxZ: world(0, 0, 22)[2] }
/** North from the zone B entry mark, up the corridor. */
const NORTH_AIM_B = world(11, 1, 36)
/** The script's free controls: clear ground outside both zones, run south so the burst stays in
 *  the scene (north from here would leave it). */
const CONTROL_STAND = world(18, 0, 28)
const CONTROL_AIM = world(18, 1, 16)
/** The script's run into zone A, and its run inside zone A. */
const FREEZE_RUN_MS = 2000
/** The script's burst in zone B: short enough to stay in the 9 m corridor. */
const BURST_MS = 800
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
const ZONE_A_ENTERED = /^\[S3-FREEZE\] zone A entered \(#1\) -- InputModifier disableAll\+disableJump applied$/
const ZONE_A_EXITED = /^\[S3-FREEZE\] zone A exited$/
const ZONE_B_ENTERED = /^\[S3-FREEZE\] zone B entered \(#1\) -- InputModifier disableRun applied \(walk\/jog still work\)$/

/** One `burst finished` line, read. `dropped` counts the `teleport detected` lines the scene logged
 *  during the burst: ticks its filter dropped, which make the burst under-read. */
interface Burst {
  text: string
  distance: number
  sustained: number
  dropped: number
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
  return { text: line.text, distance: Number(match[1]), sustained: Number(match[4]), dropped }
}

function report(t: TestContext, what: string, reading: Burst): void {
  t.diagnostic(`${what}: ${reading.text}${reading.dropped ? ` (${reading.dropped} ticks dropped mid-burst)` : ''}`)
}

function inZoneA(x: number, z: number): boolean {
  return x >= ZONE_A.minX && x <= ZONE_A.maxX && z >= ZONE_A.minZ && z <= ZONE_A.maxZ
}

scenario('S3 a run into zone A stops inside it and freezes the player', async ({ explorer }) => {
  await resetStations(explorer)
  const readout = await entityId(explorer, 'S3 readout')
  await approach(explorer, ZONE_A_RUN_UP, NORTH_AIM_A)
  await sleep(SETTLE_MS)
  const log = new SceneLog(explorer)
  await log.mark()
  await hold(explorer, GAIT_KEYS.run, FREEZE_RUN_MS)
  await log.waitFor(ZONE_A_ENTERED)
  // the burst ends where the freeze bit, a metre or two in, not the ~20 m a free run covers
  await nextBurst(log)
  const at = await explorer.position()
  assert.ok(inZoneA(at.x, at.z), `the run should stop inside zone A (x ${ZONE_A.minX}..${ZONE_A.maxX}, z ${ZONE_A.minZ}..${ZONE_A.maxZ}), not at (${at.x}, ${at.z})`)
  await boardShows(explorer, readout, /^modifier: zone A: disableAll \+ disableJump$/m, 'the S3 readout to name zone A\'s modifier')
}, options)

scenario('S3 a further run inside zone A goes nowhere', async ({ explorer }) => {
  const before = await explorer.position()
  const log = new SceneLog(explorer)
  await log.mark()
  await hold(explorer, GAIT_KEYS.run, FREEZE_RUN_MS)
  await log.none(BURST, 1000)
  const after = await explorer.position()
  const moved = Math.hypot(after.x - before.x, after.z - before.z)
  assert.ok(moved < 0.3, `the freeze should hold the run as it holds a person's keys: moved ${moved.toFixed(2)} m`)
}, options)

scenario('S3 a run that ignores the modifier leaves zone A', async () => {}, { ...options, todo: NO_ESCAPE })

scenario('S3 a move from zone A into zone B swaps the freeze for disableRun', async ({ explorer }) => {
  const readout = await entityId(explorer, 'S3 readout')
  const log = new SceneLog(explorer)
  await log.mark()
  // a move that crosses both volumes can deliver zone B's enter before zone A's exit: assert neither order
  await approach(explorer, await mark(explorer, 'S3 zone B entry mark'), NORTH_AIM_B)
  await log.waitFor(ZONE_A_EXITED)
  await log.waitFor(ZONE_B_ENTERED)
  // the modifier follows occupancy, whichever order the events came in
  await boardShows(explorer, readout, /^modifier: zone B: disableRun only$/m, 'the S3 readout to name zone B\'s modifier')
}, options)

scenario('S3 zone A is left and zone B entered on foot', async () => {}, {
  ...options,
  todo: `the script walks out of zone A with its escape run, so the exit and the enter come in walking order; ${NO_ESCAPE}`
})

scenario('S3 a run in zone B lands on the jog tier', async ({ explorer, t }) => {
  const entry = await mark(explorer, 'S3 zone B entry mark')
  const take = async (): Promise<{ inZone: Burst; freeRun: Burst; freeJog: Burst }> => ({
    inZone: await burst(explorer, entry, NORTH_AIM_B, 'run', BURST_MS),
    freeRun: await burst(explorer, CONTROL_STAND, CONTROL_AIM, 'run', BURST_MS),
    freeJog: await burst(explorer, CONTROL_STAND, CONTROL_AIM, 'jog', BURST_MS)
  })
  // a burst with ticks dropped mid-burst under-reads: the script retakes all three and judges the repeat
  let set = await take()
  for (const [what, reading] of Object.entries(set)) report(t, what, reading)
  if (Object.values(set).some((reading) => reading.dropped > 0)) {
    t.diagnostic('a burst dropped ticks mid-burst: retaking all three')
    set = await take()
    for (const [what, reading] of Object.entries(set)) report(t, what, reading)
  }
  // a shape, not numbers: disableRun degrades the run request to the jog tier. Distances and the
  // bucket= label read alike for all three and prove nothing.
  const { inZone, freeRun, freeJog } = set
  assert.ok(inZone.sustained < freeRun.sustained,
    `the run in zone B should be slower than a free run: sustainedSpeed ${inZone.sustained} vs ${freeRun.sustained}`)
  assert.ok(Math.abs(inZone.sustained - freeJog.sustained) < Math.abs(inZone.sustained - freeRun.sustained),
    `the run in zone B should sit on the free jog, not the free run: sustainedSpeed ${inZone.sustained} vs jog ${freeJog.sustained} and run ${freeRun.sustained}`)
}, options)

scenario('S3 a walk in zone B keeps the walk tier', async ({ explorer, t }) => {
  const entry = await mark(explorer, 'S3 zone B entry mark')
  // the lock degrades the run tier only: a walk still moves, and at the walk tier, below the degraded run
  const walk = await burst(explorer, entry, NORTH_AIM_B, 'walk', BURST_MS)
  report(t, 'walk in zone B', walk)
  const run = await burst(explorer, entry, NORTH_AIM_B, 'run', BURST_MS)
  report(t, 'run in zone B', run)
  assert.ok(walk.sustained < run.sustained,
    `a walk in zone B should stay below the degraded run: sustainedSpeed ${walk.sustained} vs ${run.sustained}`)
}, options)
