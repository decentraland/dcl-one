// Synthetic input showcase, S11: UI hover (`MCP_SHOWCASE.md`: S11 steps 1 to 11, and the S11 rows of
// the negative-case summary). The world toggle opens a right-anchored React panel of hover tiles:
// A and B for a parked hover, C for a hover then a click, E inside the container D for scope, F
// under a toggleable cover, with the cover's toggle and CLEAR S11 COUNTS. Each tile paints itself
// from its open count (`idle`, `HOVERED`, `DEFECT`). Opening and closing the panel is a world click;
// its elements are read from the scene's components, which stand in for the script's `ui_list`.
// Every step that hovers or presses an element of the panel is a `todo`: no console line addresses
// a scene UI element or reports where it is.
//
// | Scenario                                                        | Script step       | Console lines                                   |
// | the panel opens from S7's stand mark                            | 1                 | `/move_player_to --camera-target`, `/click_entity` |
// | the panel shows its eight elements                              | 2                 | `/scene_entities`, `/inspect_component`         |
// | a parked hover outlives its call                                | 3                 | todo: no scene UI hover                         |
// | the next hover ends the previous one                            | 4                 | todo: no scene UI hover                         |
// | a leave ends the parked hover                                   | 5                 | todo: no scene UI hover                         |
// | a leave with nothing parked says so                             | 5, negative       | todo: no scene UI hover                         |
// | a click after a hover on C delivers the leave first             | 6, negative       | todo: no scene UI hover or press                |
// | another UI gesture ends the parked hover                        | 7                 | todo: no scene UI hover or press                |
// | only the addressed element is entered                           | 8                 | todo: no scene UI hover                         |
// | a cover refuses the hover, and still ends the parked one        | 9, negative       | todo: no scene UI hover or press                |
// | a device hover on scene UI is refused                           | 10, negative      | todo: no scene UI hover                         |
// | a leave that names an element is refused                        | 10, negative      | todo: no scene UI hover                         |
// | a parked hover on a removed element is dropped                  | 11                | todo: no scene UI hover                         |
// | the panel closes from its world toggle with nothing hovered     | 11 (its close)    | `/click_entity`                                 |
import assert from 'node:assert/strict'
import { spec } from '../../driver/index.ts'
import type { Explorer } from '../../driver/explorer.ts'
import { until } from '../../driver/wait.ts'
import { approach, assertHit, entityId, resetStations, SceneLog, SHOWCASE_SESSION, STATION_TIMEOUT_MS, statusLine, uiHandlers, world } from './showcase.ts'

const scenario = spec(import.meta.url)
const options = { session: SHOWCASE_SESSION, timeoutMs: STATION_TIMEOUT_MS }

const NO_UI_HOVER = 'no console line hovers a scene UI element by id or reports where one is on screen'
const NO_UI_HOVER_PRESS = 'no console line hovers or presses a scene UI element by id or reports where one is on screen'

/** The panel's title label: shown while the panel is open. */
const TITLE = 'S11 -- UI HOVER (ui_hover)'
/** The script's approach: S7's stand mark, looking north at the toggle, which sits off the line
 *  the other world buttons share. */
const STAND = world(16, 0, 16)
const TOGGLE_AIM = world(16, 1, 20)

/** Clicks the S11 toggle from the script's approach and waits for the scene to log `want` and for
 *  the panel's title to show or go. Returns the cursor taken before the click. */
async function toggle(explorer: Explorer, want: 'opened' | 'closed'): Promise<SceneLog> {
  const button = await entityId(explorer, 'S11 world toggle button')
  const log = new SceneLog(explorer)
  await explorer.setCameraMode('first_person')
  await approach(explorer, STAND, TOGGLE_AIM)
  await log.mark()
  assertHit(await explorer.clickEntity(button), button, 'the S11 toggle')
  await log.waitFor(new RegExp(`^\\[S11-HOVER\\] panel ${want}$`))
  await until(() => explorer.uiTexts(), (texts) => texts.includes(TITLE) === (want === 'opened'), {
    timeoutMs: 10_000,
    intervalMs: 250,
    what: `the S11 panel's title to ${want === 'opened' ? 'show' : 'go'}`
  })
  return log
}

/** Opens the panel unless it already shows. */
async function ensureOpen(explorer: Explorer): Promise<void> {
  if (!(await explorer.uiTexts()).includes(TITLE)) await toggle(explorer, 'opened')
}

scenario('S11 the panel opens from S7\'s stand mark', async ({ explorer }) => {
  await resetStations(explorer)
  await toggle(explorer, 'opened')
  const texts = await explorer.uiTexts()
  assert.equal(statusLine(texts, 'S11'), 'S11 panel: OPEN', 'the status bar should name the S11 panel open')
  assert.equal(texts.filter((text) => text === 'idle').length, 6, 'all six tiles should read idle')
}, options)

scenario('S11 the panel shows its eight elements', async ({ explorer }) => {
  await ensureOpen(explorer)
  const texts = await explorer.uiTexts()
  const labels = ['HOVER A', 'HOVER B', 'HOVER + CLICK C', 'CONTAINER D', 'CHILD E', 'HOVER F', 'Cover F: OFF', 'CLEAR S11 COUNTS', 'C sequence: (none)']
  assert.deepEqual(labels.filter((label) => !texts.includes(label)), [], 'the panel should show every element\'s label, the cover off')
  assert.equal(texts.includes('COVER'), false, 'the cover over F should be off')
  // the counts, each tile's own; C also counts its presses
  assert.equal(texts.filter((text) => text === 'enters 0 / leaves 0').length, 5, 'A, B, D, E and F should count nothing')
  assert.ok(texts.includes('enters 0 / leaves 0 / downs 0 / ups 0'), 'C should count nothing')
  // C alone declares all four, the two buttons a press, A, B, D, E and F the hover pair; the cover
  // takes no pointer events and is not an element
  assert.deepEqual(
    await uiHandlers(explorer),
    ['down', 'down', 'down+enter+leave+up', 'enter+leave', 'enter+leave', 'enter+leave', 'enter+leave', 'enter+leave'],
    'the panel\'s elements should declare the pointer events the script lists'
  )
}, options)

scenario('S11 a parked hover outlives its call', async () => {}, {
  ...options,
  todo: `${NO_UI_HOVER}, nor parks a hover across calls; the script expects "[S11-HOVER] A: enter (#1) -- open 1" and no leave in a later read`
})

scenario('S11 the next hover ends the previous one', async () => {}, {
  ...options,
  todo: `${NO_UI_HOVER}; the script expects "A: leave (#1) -- open 0", then "B: enter (#1) -- open 1"`
})

scenario('S11 a leave ends the parked hover', async () => {}, {
  ...options,
  todo: `${NO_UI_HOVER}; the script expects "B: leave (#1) -- open 0"`
})

scenario('S11 a leave with nothing parked says so', async () => {}, {
  ...options,
  todo: `${NO_UI_HOVER}; the script expects a reply saying no hover was parked, and no [S11-HOVER] line`
})

scenario('S11 a click after a hover on C delivers the leave first', async () => {}, {
  ...options,
  todo: `${NO_UI_HOVER_PRESS}; the script expects C's sequence "enter > leave > enter > down > up > leave" and C idle after the click`
})

scenario('S11 another UI gesture ends the parked hover', async () => {}, {
  ...options,
  todo: `${NO_UI_HOVER_PRESS}; the script expects "A: enter (#1) -- open 1", "A: leave (#1) -- open 0", then "cover over F ON"`
})

scenario('S11 only the addressed element is entered', async () => {}, {
  ...options,
  todo: `${NO_UI_HOVER}; the script expects "E: enter (#1) -- open 1" with no "D: enter", then E's leave, D's enter and D's leave`
})

scenario('S11 a cover refuses the hover, and still ends the parked one', async () => {}, {
  ...options,
  todo: `${NO_UI_HOVER_PRESS}; the script expects a hover on F refused naming the cover with no "F: enter", B's leave, and a forced hover entering F`
})

scenario('S11 a device hover on scene UI is refused', async () => {}, {
  ...options,
  todo: `${NO_UI_HOVER}; the script expects the refusal to leave the parked hover on A with no leave`
})

scenario('S11 a leave that names an element is refused', async () => {}, {
  ...options,
  todo: `${NO_UI_HOVER}; the script expects the refusal to leave the parked hover on A with no leave`
})

scenario('S11 a parked hover on a removed element is dropped', async () => {}, {
  ...options,
  todo: `${NO_UI_HOVER}; the script expects "panel closed while A was hovered (open 1) -- a removed element gets no leave; dropped" when the world toggle closes the panel, and A reopening idle with "dropped 1"`
})

scenario('S11 the panel closes from its world toggle with nothing hovered', async ({ explorer }) => {
  await ensureOpen(explorer)
  const log = await toggle(explorer, 'closed')
  // nothing was parked, so no tile is dropped
  await log.none(/^\[S11-HOVER\] panel closed while /)
  const texts = await explorer.uiTexts()
  assert.match(statusLine(texts, 'S11') ?? '', /^S11 panel: closed -- world button /, 'the status bar should name the S11 panel closed')
  assert.equal(texts.includes('HOVER A'), false, 'the panel\'s tiles should go with it')
}, options)
