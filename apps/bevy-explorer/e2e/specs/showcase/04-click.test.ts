// Synthetic input showcase, S4 click targets (`MCP_SHOWCASE.md`: S4, steps 1 to 8). A click is a
// press then a release on a later scene tick, a held press commits on its release, a target past
// its reach or behind another collider takes no press, and a press for a button the target does
// not declare is not its press.
//
// Every pointer command here aims at an entity by id. The script aims at world points, so its
// deliberate misses become this client's answers: a target past its reach is still hit by the ray
// but its entry is `tooFar` and the press it gets is the scene root's; a target behind the occluder
// is `blocked by entity <occluder>` with no press at all; the offset pivot, which has no collider,
// is aimed by id and the ray reaches nothing of it.
//
// | Scenario                                                      | Script step | Console lines                                       |
// | a click is a down then an up on a later tick                  | 1           | `/click_entity --event down`, `--event up`, click   |
// | a held press commits on its release                           | 2           | `/click_entity --event down`, `--event up`          |
// | a target past its reach takes no press, one in reach does     | 3           | `/move_player_to --camera-target`, `/click_entity`  |
// | a collider in the way blocks the click, a clear line lands it | 4           | `/click_entity`: `blocked by entity <id>`           |
// | the offset target is reached through its collider, not pivot  | 5           | `/click_entity` on the pivot and on its child       |
// | a screen click on the big target presses it                   | 6           | `/entity_screen_position`, `/click_at --normalized` |
// | a click with the secondary button reaches its target          | 7           | `/click_entity --button secondary`                  |
// | a press for an undeclared button is not the target's          | 8           | `/click_entity` (pointer, then primary)             |
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import type { PointerReport } from '../../driver/explorer.ts'
import { spec } from '../../driver/index.ts'
import { approach, assertHit, board, counter, entityId, mark, resetStations, SceneLog, SHOWCASE_SESSION, STATION_TIMEOUT_MS, world } from './showcase.ts'

const scenario = spec(import.meta.url)
const options = { session: SHOWCASE_SESSION, timeoutMs: STATION_TIMEOUT_MS }

/** The frames a click that is expected to take no press may wait for the scene to log one. */
const NO_PRESS_FRAMES = 120

/** The events a reply names, as `event/button` pairs in order. */
function edges(reply: PointerReport): string[] {
  return reply.events.map((e) => `${e.event}/${e.button}`)
}

scenario('S4 a click is a down then an up on a later tick', async ({ explorer }) => {
  await resetStations(explorer)
  const button = await entityId(explorer, 'S4 plain down/up button')
  const log = new SceneLog(explorer)
  await explorer.setCameraMode('first_person')
  // the five targets on z 2387 hide each other along the row: each is aimed from the south
  await approach(explorer, world(18, 0, 1), world(18, 1, 3))

  await log.mark()
  let held = false
  try {
    const down = await explorer.clickEntity(button, { event: 'down' })
    held = true
    assertHit(down, button, 'the plain button')
    assert.deepEqual(edges(down).filter((e) => e.startsWith('PetDown')), ['PetDown/IaPointer'], 'the down should reach the button as a pointer press')
    const downLine = await log.waitFor(/^\[S4-CLICK\] plain button DOWN at frame \d+$/)
    const up = await explorer.clickEntity(button, { event: 'up' })
    held = false
    assert.equal(up.diagnosis, null, `the release should land (diagnosis: ${up.diagnosis})`)
    assert.ok(edges(up).includes('PetUp/IaPointer'), `the up should reach the button: ${JSON.stringify(up.events)}`)
    const upLine = await log.waitFor(/^\[S4-CLICK\] plain button UP at frame \d+ \(click #1 complete\)$/)
    assert.ok(upLine.seq > downLine.seq, 'the scene should log the up after the down')
    const downTick = down.events.find((e) => e.event === 'PetDown')!.tick
    const upTick = up.events.find((e) => e.event === 'PetUp')!.tick
    assert.ok(upTick > downTick, `the up should be written for a later tick than the down (${downTick}, then ${upTick})`)
    const frameOf = (text: string): number => Number(/at frame (\d+)/.exec(text)![1])
    assert.ok(frameOf(upLine.text) > frameOf(downLine.text), `the scene should see the up on a later frame: ${downLine.text} | ${upLine.text}`)
  } finally {
    if (held) await explorer.clearPointer()
  }

  // the default event does both in one command
  await log.mark()
  const click = await explorer.clickEntity(button)
  assertHit(click, button, 'the plain button')
  const down = click.events.find((e) => e.event === 'PetDown')
  const up = click.events.find((e) => e.event === 'PetUp')
  assert.ok(down && up, `one click should deliver both edges: ${JSON.stringify(click.events)}`)
  assert.equal(down.button, 'IaPointer')
  assert.ok(up.tick > down.tick, `the up should be on a later tick (${down.tick}, then ${up.tick})`)
  await log.waitFor(/^\[S4-CLICK\] plain button UP at frame \d+ \(click #2 complete\)$/)
}, options)

scenario('S4 a held press commits on its release', async ({ explorer }) => {
  const charge = await entityId(explorer, 'S4 hold-to-charge target')
  const log = new SceneLog(explorer)
  await explorer.setCameraMode('first_person')
  await approach(explorer, world(20.5, 0, 1), world(20.5, 1, 3))
  await log.mark()
  let held = false
  try {
    assertHit(await explorer.clickEntity(charge, { event: 'down' }), charge, 'the charge target')
    held = true
    await log.waitFor(/^\[S4-CLICK\] charge target DOWN at frame \d+ -- charging started$/)
    // the script's two-second hold; how long it was is not asserted, only that it commits
    await sleep(2000)
    await log.none(/^\[S4-CLICK\] charge target UP/, 0)
    const up = await explorer.clickEntity(charge, { event: 'up' })
    held = false
    assert.equal(up.diagnosis, null, `the release should land (diagnosis: ${up.diagnosis})`)
    await log.waitFor(/^\[S4-CLICK\] charge target UP at frame \d+ -- commit #1, held \d+ms$/)
  } finally {
    if (held) await explorer.clearPointer()
  }
}, options)

scenario('S4 a target past its reach takes no press, one in reach does', async ({ explorer, t }) => {
  const short = await entityId(explorer, 'S4 short-range target')
  const long = await entityId(explorer, 'S4 long-range target')
  const readout = await entityId(explorer, 'S4 readout')
  const far = await mark(explorer, 'S4 far mark')
  const log = new SceneLog(explorer)
  await explorer.setCameraMode('first_person')

  // ~12 m from the short target, whose reach is 3 m: the ray reaches it, its entry is too far, and
  // the press is no press of its, so the scene never logs one for it and the command times out
  await approach(explorer, far, world(23, 1, 3))
  await log.mark()
  const miss = await explorer.clickEntity(short, { timeoutFrames: NO_PRESS_FRAMES })
  t.diagnostic(`short-range click: ${JSON.stringify(miss)}`)
  assert.equal(miss.hit?.container, short, `the ray should reach the short-range target (hit ${JSON.stringify(miss.hit)})`)
  assert.ok(miss.entries.length > 0 && miss.entries.every((e) => e.tooFar && !e.enabled), `every entry should be out of reach: ${JSON.stringify(miss.entries)}`)
  assert.deepEqual(miss.events.filter((e) => e.event === 'PetDown'), [], 'the target should get no press')
  assert.equal(miss.diagnosis, 'timed out waiting for tick')
  // a press no entity takes is the scene root's: S6 counts it, and that is expected
  await log.waitFor(/^\[S6-GLOBAL\] IA_POINTER scene-root broadcast -- count now \d+$/)
  await log.none(/^\[S4-CLICK\] short-range target hit/)

  await approach(explorer, far, world(25.5, 1, 3))
  await log.mark()
  assertHit(await explorer.clickEntity(long), long, 'the long-range target')
  await log.waitFor(/^\[S4-CLICK\] long-range target hit #1$/)
  const text = await board(explorer, readout)
  assert.equal(counter(text, 'short-range hits'), 0, `the readout should count no short-range hit: ${text}`)
  assert.equal(counter(text, 'long-range hits'), 1, `the readout should count one long-range hit: ${text}`)
}, options)

scenario('S4 a collider in the way blocks the click, a clear line lands it', async ({ explorer }) => {
  const occluded = await entityId(explorer, 'S4 occluded target')
  const occluder = await entityId(explorer, 'S4 occluder box')
  const log = new SceneLog(explorer)
  await explorer.setCameraMode('first_person')

  await approach(explorer, await mark(explorer, 'S4 blocked-shot mark'), world(17, 1, 10))
  await log.mark()
  const blocked = await explorer.clickEntity(occluded)
  assert.equal(blocked.diagnosis, `blocked by entity ${occluder}`, `the occluder should block the click (hit ${JSON.stringify(blocked.hit)})`)
  assert.deepEqual(blocked.events, [], 'a blocked click presses nothing')
  await log.none(/^\[S4-CLICK\] occluded target hit/)

  await approach(explorer, await mark(explorer, 'S4 clear-shot mark'), world(17, 1, 10))
  await log.mark()
  assertHit(await explorer.clickEntity(occluded), occluded, 'the occluded target from the side')
  await log.waitFor(/^\[S4-CLICK\] occluded target hit #1 \(clear line of sight\)$/)
}, options)

scenario('S4 the offset target is reached through its collider, not its pivot', async ({ explorer, t }) => {
  const pivot = await entityId(explorer, 'S4 offset-pivot')
  const collider = await entityId(explorer, 'S4 offset target collider')
  const log = new SceneLog(explorer)
  await explorer.setCameraMode('first_person')
  // from here the line to the pivot passes west of its child collider
  const stand = world(26.5, 0, 8)

  // the pivot has no collider, so the ray aimed at it reaches nothing of it: no press lands
  await approach(explorer, stand, world(26, 1, 13))
  await log.mark()
  const pivotClick = await explorer.clickEntity(pivot, { timeoutFrames: NO_PRESS_FRAMES })
  t.diagnostic(`pivot click: ${JSON.stringify(pivotClick)}`)
  assert.notEqual(pivotClick.diagnosis, null, 'a click aimed at the pivot should not land')
  assert.deepEqual(pivotClick.events.filter((e) => e.event === 'PetDown'), [], 'the pivot click should press nothing of the target')
  await log.none(/^\[S4-CLICK\] offset target hit/)

  await approach(explorer, stand, await mark(explorer, 'S4 offset target actual collider world point'))
  await log.mark()
  assertHit(await explorer.clickEntity(collider), collider, 'the offset collider')
  await log.waitFor(/^\[S4-CLICK\] offset target hit #1$/)
}, options)

scenario('S4 a screen click on the big target presses it', async ({ explorer, t }) => {
  const big = await entityId(explorer, 'S4 big click_at target')
  const log = new SceneLog(explorer)
  await explorer.setCameraMode('first_person')
  await approach(explorer, await mark(explorer, 'S4 big-target stand mark'), world(30, 1.5, 13))
  // the camera takes the direction from the feet, so the target is not at the screen centre from
  // the eyes: the click goes where the target is on screen
  const position = await explorer.entityScreenPosition(big)
  t.diagnostic(`big target on screen at ${JSON.stringify(position.normalized)} of ${JSON.stringify(position.screen)}`)
  assert.equal(position.onScreen, true, 'the big target should be on screen')
  assert.ok(position.normalized, 'the big target should have a screen position')
  await log.mark()
  const reply = await explorer.clickAt(position.normalized.x, position.normalized.y, 'left', { normalized: true })
  t.diagnostic(`click_at: ${JSON.stringify(reply)}`)
  await log.waitFor(/^\[S4-CLICK\] big target hit #1 \(click_at\)$/)
}, options)

scenario('S4 a click with the secondary button reaches its target', async ({ explorer }) => {
  const secondary = await entityId(explorer, 'S4 secondary-button target')
  const log = new SceneLog(explorer)
  await explorer.setCameraMode('first_person')
  await approach(explorer, world(28, 0, 1), world(28, 1, 3))
  await log.mark()
  const reply = await explorer.clickEntity(secondary, { button: 'secondary' })
  assertHit(reply, secondary, 'the secondary-button target')
  assert.ok(edges(reply).includes('PetDown/IaSecondary'), `the press should be the secondary action: ${JSON.stringify(reply.events)}`)
  await log.waitFor(/^\[S4-CLICK\] secondary-button target hit #1$/)
}, options)

scenario('S4 a press for an undeclared button is not the target\'s', async ({ explorer, t }) => {
  // S6's suppression target declares a primary press only, from S5's far mark ~9.4 m away
  const target = await entityId(explorer, 'S6 suppression target')
  const s6Board = await entityId(explorer, 'S6 board')
  const log = new SceneLog(explorer)
  await explorer.setCameraMode('first_person')
  await approach(explorer, await mark(explorer, 'S5 hover-C far mark'), world(20, 1, 29))

  // the pointer press reaches the target, which takes no pointer press: the press is the scene
  // root's, as any press no entity declares
  const before = await board(explorer, s6Board)
  await log.mark()
  const pointer = await explorer.clickEntity(target, { timeoutFrames: NO_PRESS_FRAMES })
  t.diagnostic(`pointer click: ${JSON.stringify(pointer)}`)
  assert.equal(pointer.hit?.container, target, `the ray should reach the suppression target (hit ${JSON.stringify(pointer.hit)})`)
  assert.ok(pointer.entries.length > 0 && pointer.entries.every((e) => e.button === 'IaPrimary'), `the target should declare only primary: ${JSON.stringify(pointer.entries)}`)
  assert.deepEqual(pointer.events.filter((e) => e.event === 'PetDown'), [], 'the target should get no pointer press')
  assert.equal(pointer.diagnosis, 'timed out waiting for tick')
  await log.waitFor(/^\[S6-GLOBAL\] IA_POINTER scene-root broadcast -- count now \d+$/)
  await log.none(/^\[S6-GLOBAL\] entity-bound PRIMARY/)
  const after = await board(explorer, s6Board)
  assert.equal(counter(after, 'IA_POINTER'), counter(before, 'IA_POINTER') + 1, `S6 should count one root pointer press: ${after}`)
  assert.equal(counter(after, 'entity PRIMARY'), counter(before, 'entity PRIMARY'), 'no entity press should be counted')

  // the button it declares lands, and its handler runs
  await log.mark()
  const primary = await explorer.clickEntity(target, { button: 'primary' })
  assertHit(primary, target, 'the suppression target')
  assert.ok(edges(primary).includes('PetDown/IaPrimary'), `the press should be the primary action: ${JSON.stringify(primary.events)}`)
  await log.waitFor(/^\[S6-GLOBAL\] entity-bound PRIMARY on suppression target \(#\d+\) -- global PRIMARY should NOT increment this frame$/)
  await log.none(/^\[S6-GLOBAL\] IA_PRIMARY scene-root broadcast/)
}, options)
