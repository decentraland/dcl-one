// Synthetic input showcase, S6 global input board and suppression (`MCP_SHOWCASE.md`: S6, steps 1
// to 4). A press no entity takes is the scene root's and the board counts it; the same press aimed
// at the suppression target is that entity's and the root's count does not move.
//
// An unaimed press is a key (`/press_key`, the action's default binding). It is the root's only
// when the pointer target declares nothing for the action, so each unaimed press first turns the
// camera to the sky and reads `/debug_pointer` to check that. An aimed press is `/click_entity
// <id> --button <action>`, always by id: the script's two forms (by point, by id) are one here, so
// step 3 runs the other press this client has, the one-command click.
//
// | Scenario                                                    | Script step | Console lines                                        |
// | an unaimed primary press is the scene root's                | 1           | `/debug_pointer`, `/press_key KeyE`                  |
// | a primary press aimed at the target suppresses the root     | 2           | `/click_entity --button primary --event down`, `up`  |
// | the one-command primary click on the target suppresses too  | 3           | `/click_entity --button primary`                     |
// | unaimed action_3, secondary and a held jump reach the root  | 4           | `/press_key Digit1`, `KeyF`, `Space --state down/up` |
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Explorer } from '../../driver/explorer.ts'
import { spec } from '../../driver/index.ts'
import { approach, assertHit, board, counter, entityId, mark, pointerTarget, resetStations, SceneLog, SHOWCASE_SESSION, STATION_TIMEOUT_MS, world } from './showcase.ts'

const scenario = spec(import.meta.url)
const options = { session: SHOWCASE_SESSION, timeoutMs: STATION_TIMEOUT_MS }

/** The keys the client binds by default to the actions this station presses unaimed. */
const ACTION_KEYS = { primary: 'KeyE', secondary: 'KeyF', action_3: 'Digit1', jump: 'Space' } as const
type Action = keyof typeof ACTION_KEYS
/** Each action as the pointer replies name it, and its board row. */
const ACTION_NAMES: Record<Action, { button: string; row: string }> = {
  primary: { button: 'IaPrimary', row: 'IA_PRIMARY' },
  secondary: { button: 'IaSecondary', row: 'IA_SECONDARY' },
  action_3: { button: 'IaAction3', row: 'IA_ACTION_3' },
  jump: { button: 'IaJump', row: 'IA_JUMP' }
}

const ENTITY_LINE = /^\[S6-GLOBAL\] entity-bound PRIMARY on suppression target \(#\d+\) -- global PRIMARY should NOT increment this frame$/
const ROOT_PRIMARY = /^\[S6-GLOBAL\] IA_PRIMARY scene-root broadcast/

/** S5's far mark: clear of other interactables and within the suppression target's reach. */
async function stand(explorer: Explorer): Promise<[number, number, number]> {
  return mark(explorer, 'S5 hover-C far mark')
}

/** Turns the camera to the sky and checks the pointer target takes none of `actions`, so a key
 *  press goes to the scene root. With the cursor outside the window the target is the last one
 *  the pipeline had, which the sky does not clear: the check says so if it holds one. */
async function clearReticle(explorer: Explorer, actions: Action[]): Promise<void> {
  const at = await stand(explorer)
  await approach(explorer, at, [at[0], at[1] + 60, at[2] + 1])
  const read = await pointerTarget(explorer)
  const buttons = new Set<string>(['IaAny', ...actions.map((action) => ACTION_NAMES[action].button)])
  const takes = read.entries.filter((e) => e.enabled && buttons.has(e.button))
  assert.deepEqual(takes, [], `the pointer target (${read.kind} ${read.container}) should take no ${actions.join(', ')} press, or the press binds to it`)
}

scenario('S6 an unaimed primary press is the scene root\'s', async ({ explorer }) => {
  await resetStations(explorer)
  const s6Board = await entityId(explorer, 'S6 board')
  const log = new SceneLog(explorer)
  await explorer.setCameraMode('first_person')
  await clearReticle(explorer, ['primary'])
  const before = await board(explorer, s6Board)
  await log.mark()
  await explorer.key(ACTION_KEYS.primary)
  await log.waitFor(/^\[S6-GLOBAL\] IA_PRIMARY scene-root broadcast -- count now \d+$/)
  await log.none(ENTITY_LINE)
  const after = await board(explorer, s6Board)
  assert.equal(counter(after, 'scene-root PRIMARY'), counter(before, 'scene-root PRIMARY') + 1, `the root count should rise by one: ${after}`)
  assert.equal(counter(after, 'entity PRIMARY'), counter(before, 'entity PRIMARY'), `the entity count should not move: ${after}`)
}, options)

scenario('S6 a primary press aimed at the target suppresses the root', async ({ explorer, t }) => {
  const target = await entityId(explorer, 'S6 suppression target')
  const s6Board = await entityId(explorer, 'S6 board')
  const log = new SceneLog(explorer)
  await explorer.setCameraMode('first_person')
  await approach(explorer, await stand(explorer), world(20, 1, 29))
  const before = await board(explorer, s6Board)
  await log.mark()
  let held = false
  try {
    const down = await explorer.clickEntity(target, { button: 'primary', event: 'down' })
    held = true
    t.diagnostic(`down: ${JSON.stringify(down)}`)
    assertHit(down, target, 'the suppression target')
    assert.ok(down.events.some((e) => e.event === 'PetDown' && e.button === 'IaPrimary'), `the press should be the target's: ${JSON.stringify(down.events)}`)
    assert.ok(down.entries.some((e) => e.hoverText === 'press_input PRIMARY aimed here (entity-bound)' && e.enabled), `the target's entry should be in reach: ${JSON.stringify(down.entries)}`)
    const up = await explorer.clickEntity(target, { button: 'primary', event: 'up' })
    held = false
    assert.equal(up.diagnosis, null, `the release should land (diagnosis: ${up.diagnosis})`)
  } finally {
    if (held) await explorer.clearPointer()
  }
  await log.waitFor(ENTITY_LINE)
  await log.none(ROOT_PRIMARY)
  const after = await board(explorer, s6Board)
  assert.equal(counter(after, 'scene-root PRIMARY'), counter(before, 'scene-root PRIMARY'), `the root count should not move: ${after}`)
  assert.equal(counter(after, 'entity PRIMARY'), counter(before, 'entity PRIMARY') + 1, `the entity count should rise by one: ${after}`)
}, options)

scenario('S6 the one-command primary click on the target suppresses too', async ({ explorer }) => {
  const target = await entityId(explorer, 'S6 suppression target')
  const s6Board = await entityId(explorer, 'S6 board')
  const log = new SceneLog(explorer)
  await explorer.setCameraMode('first_person')
  await approach(explorer, await stand(explorer), world(20, 1, 29))
  const before = await board(explorer, s6Board)
  await log.mark()
  const click = await explorer.clickEntity(target, { button: 'primary' })
  assertHit(click, target, 'the suppression target')
  assert.ok(click.events.some((e) => e.event === 'PetDown' && e.button === 'IaPrimary'), `the press should be the target's: ${JSON.stringify(click.events)}`)
  await log.waitFor(ENTITY_LINE)
  await log.none(ROOT_PRIMARY)
  const after = await board(explorer, s6Board)
  assert.equal(counter(after, 'scene-root PRIMARY'), counter(before, 'scene-root PRIMARY'), `the root count should not move: ${after}`)
  assert.equal(counter(after, 'entity PRIMARY'), counter(before, 'entity PRIMARY') + 1, `the entity count should rise by one: ${after}`)
}, options)

scenario('S6 unaimed action_3, secondary and a held jump reach the root', async ({ explorer }) => {
  const s6Board = await entityId(explorer, 'S6 board')
  const log = new SceneLog(explorer)
  await explorer.setCameraMode('first_person')
  const actions: Action[] = ['action_3', 'secondary', 'jump']
  await clearReticle(explorer, actions)
  const before = await board(explorer, s6Board)
  await log.mark()
  await explorer.key(ACTION_KEYS.action_3)
  await explorer.key(ACTION_KEYS.secondary)
  // the script holds the jump for a second
  await explorer.key(ACTION_KEYS.jump, 'down')
  try {
    await sleep(1000)
  } finally {
    await explorer.key(ACTION_KEYS.jump, 'up')
  }
  for (const action of actions) {
    const { row } = ACTION_NAMES[action]
    await log.waitFor(new RegExp(`^\\[S6-GLOBAL\\] ${row} scene-root broadcast -- count now \\d+$`))
  }
  const after = await board(explorer, s6Board)
  for (const action of actions) {
    const { row } = ACTION_NAMES[action]
    const lines = await log.matching(new RegExp(`^\\[S6-GLOBAL\\] ${row} scene-root broadcast`))
    assert.equal(lines.length, 1, `one ${row} press should reach the root: ${lines.map((l) => l.text).join(' | ')}`)
    assert.equal(counter(after, row), counter(before, row) + 1, `${row} should rise by one: ${after}`)
  }
}, options)
