// Synthetic input showcase, S5 hover (`MCP_SHOWCASE.md`: S5, steps 1 to 8). A hover writes an
// enter and, once it ends, a leave, and reports the target's hover text whole; a target past its
// reach is hit by the ray but hovers nothing; `/debug_pointer` reads the real reticle without
// pressing, and with the cursor locked it reads what the camera aims at.
//
// The hover cone is generous, so moving between stations fires real enters and leaves on these
// targets: counts are read as deltas or balances, never as the script's `(#1)`.
//
// | Scenario                                                     | Script step | Console lines                                          |
// | a hover enters and leaves A with its hover text              | 1           | `/hover_entity --frames`                               |
// | B's long hover text comes back whole                         | 2           | `/hover_entity --frames`                               |
// | C hovers from its near mark                                  | 3           | `/move_player_to --camera-target`, `/hover_entity`     |
// | C is hit but out of reach from its far mark                  | 4           | `/hover_entity`: entries `tooFar`                      |
// | C's enters and leaves balance on the readout                 | 5           | `/inspect_component <readout> TextShape`               |
// | the free reticle is read without a hover or a press          | 6           | `/debug_pointer`                                       |
// | a click at A's pixel parks the free reticle on A              | 6           | `/entity_screen_position`, `/click_at`, `/debug_pointer` |
// | a locked reticle reads what the camera aims at               | 7           | the toggle by `/click_entity`, then `/debug_pointer`   |
// | the toggle releases the cursor lock                          | 8           | `/click_entity` on the toggle                          |
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Explorer, PointerReport } from '../../driver/explorer.ts'
import { spec } from '../../driver/index.ts'
import { approach, assertHit, board, counter, entityId, mark, pointerTarget, resetStations, SceneLog, SHOWCASE_SESSION, STATION_TIMEOUT_MS, type PointerTarget, type Vec3, world } from './showcase.ts'

const scenario = spec(import.meta.url)
const options = { session: SHOWCASE_SESSION, timeoutMs: STATION_TIMEOUT_MS }

/** The script's two-second hover, in frames at 60 fps. */
const HOVER_FRAMES = 120
const LONG_TEXT =
  'Hover B -- this is a deliberately long hover tooltip string to verify hoverText renders and reports fully via hover_entity, even past what a short label would show'

/** The cursor lock the toggle asked for, and whether the client took it (step 7 for step 8). */
let lockRequested = false
let lockTaken = false

/** The enters and leaves a readout line shows as `<label>: <enters>/<leaves>`. */
function balance(text: string, label: string): [number, number] {
  const found = new RegExp(`${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: (\\d+)/(\\d+)`).exec(text)
  assert.ok(found, `the readout should show "${label}": ${text}`)
  return [Number(found[1]), Number(found[2])]
}

function hoverEnters(reply: PointerReport): number {
  return reply.events.filter((e) => e.event === 'PetHoverEnter').length
}

/** Stands on `stand` with the screen centre on `target` from the eyes: the camera takes its
 *  direction from the feet, so the aim point is lowered by the eye height the ray's origin shows.
 *  Needs a ray, which a locked cursor gives. */
async function centreOn(explorer: Explorer, stand: Vec3, target: Vec3): Promise<void> {
  await approach(explorer, stand, target)
  const ray = (await pointerTarget(explorer)).ray
  assert.ok(ray, 'the pointer should cast a ray from the screen centre')
  const eye = ray.origin.y - stand[1]
  await approach(explorer, stand, [target[0], target[1] - eye, target[2]])
}

/** Reads the pointer target until the ray goes through the screen centre or not, as asked. */
async function waitCentred(explorer: Explorer, centred: boolean, timeoutMs = 5000): Promise<PointerTarget> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const read = await pointerTarget(explorer)
    if (read.rayFromScreenCenter === centred || Date.now() > deadline) return read
    await sleep(250)
  }
}

scenario('S5 a hover enters and leaves A with its hover text', async ({ explorer }) => {
  await resetStations(explorer)
  const a = await entityId(explorer, 'S5 hover target A')
  const log = new SceneLog(explorer)
  await explorer.setCameraMode('first_person')
  // the three targets on z 2403 hide each other, and RESET is on the line to A from the middle:
  // A and B are aimed from the north. The mark goes first, since the move can sweep the reticle
  // across A and enter it before the hover does.
  await log.mark()
  await approach(explorer, world(20, 0, 23), world(20, 1, 19))
  const reply = await explorer.hoverEntity(a, { frames: HOVER_FRAMES })
  assertHit(reply, a, 'hover target A')
  assert.ok(reply.entries.some((e) => e.hoverText === 'Hover A' && e.enabled), `A should report its hover text in reach: ${JSON.stringify(reply.entries)}`)
  const enter = await log.waitFor(/^\[S5-HOVER\] A: PET_HOVER_ENTER \(#\d+\) hoverText="Hover A"$/)
  const leave = await log.waitFor(/^\[S5-HOVER\] A: PET_HOVER_LEAVE \(#\d+\)$/)
  assert.ok(leave.seq > enter.seq, 'the leave should follow the enter')
}, options)

scenario('S5 B\'s long hover text comes back whole', async ({ explorer }) => {
  const b = await entityId(explorer, 'S5 hover target B')
  const log = new SceneLog(explorer)
  await explorer.setCameraMode('first_person')
  await log.mark()
  await approach(explorer, world(24, 0, 23), world(24, 1, 19))
  const reply = await explorer.hoverEntity(b, { frames: HOVER_FRAMES })
  assertHit(reply, b, 'hover target B')
  assert.ok(reply.entries.some((e) => e.hoverText === LONG_TEXT), `B should report its long hover text whole: ${JSON.stringify(reply.entries.map((e) => e.hoverText))}`)
  const enter = await log.waitFor(/^\[S5-HOVER\] B: PET_HOVER_ENTER \(#\d+\) hoverText\(long\)$/)
  const leave = await log.waitFor(/^\[S5-HOVER\] B: PET_HOVER_LEAVE \(#\d+\)$/)
  assert.ok(leave.seq > enter.seq, 'the leave should follow the enter')
}, options)

scenario('S5 C hovers from its near mark', async ({ explorer }) => {
  const c = await entityId(explorer, 'S5 hover target C')
  const log = new SceneLog(explorer)
  await explorer.setCameraMode('first_person')
  await log.mark()
  await approach(explorer, await mark(explorer, 'S5 hover-C near mark'), world(28, 1, 19))
  const reply = await explorer.hoverEntity(c, { frames: HOVER_FRAMES })
  assertHit(reply, c, 'hover target C')
  assert.ok(reply.entries.some((e) => e.enabled && !e.tooFar), `C should be in reach from its near mark: ${JSON.stringify(reply.entries)}`)
  const enter = await log.waitFor(/^\[S5-HOVER\] C: PET_HOVER_ENTER \(#\d+\) -- only reachable within 2m$/)
  const leave = await log.waitFor(/^\[S5-HOVER\] C: PET_HOVER_LEAVE \(#\d+\)$/)
  assert.ok(leave.seq > enter.seq, 'the leave should follow the enter')
}, options)

scenario('S5 C is hit but out of reach from its far mark', async ({ explorer, t }) => {
  const c = await entityId(explorer, 'S5 hover target C')
  const s6Board = await entityId(explorer, 'S6 board')
  const log = new SceneLog(explorer)
  await explorer.setCameraMode('first_person')
  await approach(explorer, await mark(explorer, 'S5 hover-C far mark'), world(28, 1, 19))
  const before = await board(explorer, s6Board)
  await log.mark()
  const reply = await explorer.hoverEntity(c, { frames: HOVER_FRAMES })
  t.diagnostic(`far hover: ${JSON.stringify(reply)}`)
  // the distance is context, not the gate's verdict: the entries' reach is
  assert.equal(reply.hit?.container, c, `the ray should reach C (hit ${JSON.stringify(reply.hit)})`)
  assert.ok(reply.entries.length > 0 && reply.entries.every((e) => e.tooFar && !e.enabled), `C should be out of reach: ${JSON.stringify(reply.entries)}`)
  assert.equal(hoverEnters(reply), 0, 'C should get no hover enter')
  await log.none(/^\[S5-HOVER\] C: PET_HOVER_ENTER/)
  // a hover presses nothing, so S6's pointer count stays put
  const after = await board(explorer, s6Board)
  assert.equal(counter(after, 'IA_POINTER'), counter(before, 'IA_POINTER'), 'a refused hover should not count as a root pointer press')
}, options)

scenario('S5 C\'s enters and leaves balance on the readout', async ({ explorer }) => {
  // a leave swallowed for a tight-reach target reads as more enters than leaves; more leaves than
  // enters is a leave written for an entity that was never entered
  const readout = await entityId(explorer, 'S5 readout')
  const text = await board(explorer, readout)
  const [enters, leaves] = balance(text, 'C (maxDistance 2) enters/leaves')
  assert.ok(enters >= 1, `C should have been entered: ${text}`)
  assert.equal(leaves, enters, `C's leaves should match its enters: ${text}`)
}, options)

scenario('S5 the free reticle is read without a hover or a press', async ({ explorer, t }) => {
  // where the free cursor rests is not the driver's, so what it targets is not asserted
  const log = new SceneLog(explorer)
  await log.mark()
  const read = await pointerTarget(explorer)
  t.diagnostic(`free reticle: ${JSON.stringify(read)}`)
  assert.ok(['scene_entity', 'ui', 'avatar', 'nothing'].includes(read.kind), `kind should be one of the four: ${read.kind}`)
  assert.equal(read.aimedByCommand, false, 'no command aims now')
  assert.equal(read.rayFromScreenCenter, false, 'with a free cursor the ray does not go through the screen centre')
  await log.none(/^\[S5-HOVER\] /)
}, options)

scenario('S5 a click at A\'s pixel parks the free reticle on A', async ({ explorer, t }) => {
  // the script's consistency check, run the other way round: /debug_pointer names the ray, not
  // the cursor pixel it entered at, so the pixel is A's own and the reticle read after a click
  // there must name A. The click parks the cursor on A, which enters A: counts stay deltas.
  const a = await entityId(explorer, 'S5 hover target A')
  await explorer.setCameraMode('first_person')
  await approach(explorer, world(20, 0, 23), world(20, 1, 19))
  const at = await explorer.entityScreenPosition(a)
  assert.ok(at.onScreen && at.normalized, `A should be on screen from its mark: ${JSON.stringify(at)}`)
  await explorer.clickAt(at.normalized.x, at.normalized.y, 'left', { normalized: true })
  const read = await pointerTarget(explorer)
  t.diagnostic(`reticle after the click at ${JSON.stringify(at.normalized)}: ${JSON.stringify(read)}`)
  assert.equal(read.rayFromScreenCenter, false, 'with a free cursor the ray does not go through the screen centre')
  assert.equal(read.kind, 'scene_entity', `the reticle should be on a scene entity: ${read.kind}`)
  assert.equal(read.container, a, 'the reticle should be on A, where the click landed')
}, options)

scenario('S5 a locked reticle reads what the camera aims at', async ({ explorer, t }) => {
  const toggle = await entityId(explorer, 'S5 pointer-lock toggle')
  const a = await entityId(explorer, 'S5 hover target A')
  const c = await entityId(explorer, 'S5 hover target C')
  const log = new SceneLog(explorer)
  await explorer.setCameraMode('first_person')
  await approach(explorer, await mark(explorer, 'S5 pointer-lock approach mark'), world(22, 1, 22.5))
  await log.mark()
  assertHit(await explorer.clickEntity(toggle), toggle, 'the pointer-lock toggle')
  await log.waitFor(/^\[S5-HOVER\] pointer lock REQUESTED \(click\)$/)
  lockRequested = true
  // the scene only asks; its own onChange logs LOCKED for its request too, so the proof that the
  // client took the lock is the ray going through the screen centre
  const locked = await waitCentred(explorer, true)
  if (!locked.rayFromScreenCenter) {
    t.diagnostic(`after the request: ${JSON.stringify(locked)}; scene lines: ${(await log.since()).map((l) => l.text).join(' | ')}`)
    t.skip('the client did not take the cursor lock the scene asked for, so there is no locked reticle to read')
    return
  }
  lockTaken = true

  // A from the north: the real reticle is on it, so the scene's own hover fires
  await log.mark()
  await centreOn(explorer, world(20, 0, 23), world(20, 1, 19))
  const onA = await pointerTarget(explorer)
  t.diagnostic(`reticle on A: ${JSON.stringify(onA)}`)
  assert.equal(onA.kind, 'scene_entity')
  assert.equal(onA.container, a, 'the locked reticle should be on A')
  assert.equal(onA.rayFromScreenCenter, true)
  assert.equal(onA.aimedByCommand, false)
  assert.ok(onA.entries.some((e) => e.hoverText === 'Hover A' && e.enabled), `A should be in reach: ${JSON.stringify(onA.entries)}`)
  assert.equal(typeof onA.playerDistance, 'number')
  assert.equal(typeof onA.cameraDistance, 'number')
  await log.waitFor(/^\[S5-HOVER\] A: PET_HOVER_ENTER \(#\d+\) hoverText="Hover A"$/)

  // C from its far mark: found, but out of reach
  await log.mark()
  const far = await mark(explorer, 'S5 hover-C far mark')
  await centreOn(explorer, far, world(28, 1, 19))
  const onC = await pointerTarget(explorer)
  t.diagnostic(`reticle on C: ${JSON.stringify(onC)}`)
  assert.equal(onC.kind, 'scene_entity')
  assert.equal(onC.container, c, 'the locked reticle should be on C')
  assert.ok(onC.entries.length > 0 && onC.entries.every((e) => !e.enabled), `C should be out of reach: ${JSON.stringify(onC.entries)}`)
  await log.none(/^\[S5-HOVER\] C: PET_HOVER_ENTER/)

  // into the sky: nothing
  await approach(explorer, far, [far[0], far[1] + 60, far[2] + 1])
  const sky = await pointerTarget(explorer)
  t.diagnostic(`reticle in the sky: ${JSON.stringify(sky)}`)
  assert.equal(sky.kind, 'nothing')
  assert.equal(sky.container, null)
  assert.equal(sky.hitPoint, null)
  assert.deepEqual(sky.entries, [])
}, options)

scenario('S5 the toggle releases the cursor lock', async ({ explorer, t }) => {
  if (!lockRequested) {
    t.skip('the lock was never requested, so there is nothing to release')
    return
  }
  const toggle = await entityId(explorer, 'S5 pointer-lock toggle')
  const log = new SceneLog(explorer)
  await explorer.setCameraMode('first_person')
  await approach(explorer, await mark(explorer, 'S5 pointer-lock approach mark'), world(22, 1, 22.5))
  await log.mark()
  assertHit(await explorer.clickEntity(toggle), toggle, 'the pointer-lock toggle')
  await log.waitFor(/^\[S5-HOVER\] pointer lock released \(click\)$/)
  lockRequested = false
  if (lockTaken) {
    await log.waitFor(/^\[S5-HOVER\] client pointer lock is now free$/)
    const free = await waitCentred(explorer, false)
    assert.equal(free.rayFromScreenCenter, false, 'the ray should leave the screen centre once the lock is released')
    lockTaken = false
  }
}, options)
