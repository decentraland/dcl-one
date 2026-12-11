// Synthetic input showcase, S9: UI text entry (`MCP_SHOWCASE.md`: S9 steps 1 to 10, and the S9 rows
// of the negative-case summary). The world toggle opens a left-anchored React panel of five
// `<Input />` fields (uncontrolled, controlled and seeded, submit-only, disabled, a two-field form)
// with SUBMIT FORM and CLEAR FIELDS. Opening and closing it is a world click; the fields are read
// from the scene's `UiInput` components, which stand in for the script's `ui_list`. Every step that
// writes into a field or presses a button of the panel is a `todo`: no console line addresses a
// scene UI element or reports where it is.
//
// | Scenario                                                        | Script step       | Console lines                                   |
// | the panel opens from its world toggle, approached from the west | 1                 | `/move_player_to --camera-target`, `/click_entity` |
// | the panel shows six fields and two buttons                      | 2                 | `/scene_entities`, `/inspect_component`         |
// | a write into FREE reads back                                    | 3                 | todo: no scene UI typing                        |
// | a submit into FREE counts a submit and a change                 | 4                 | todo: no scene UI typing                        |
// | a write replaces SEEDED's seed                                  | 5                 | todo: no scene UI typing                        |
// | a plain write into SUBMIT-ONLY does not submit                  | 6, negative       | todo: no scene UI typing                        |
// | a submit into SUBMIT-ONLY counts                                | 6                 | todo: no scene UI typing                        |
// | the disabled field refuses a write                              | 7, negative       | todo: no scene UI typing                        |
// | two writes, then SUBMIT FORM reads both                         | 8                 | todo: no scene UI typing or press               |
// | SUBMIT FORM under the chat feed is refused until forced         | negative          | todo: no scene UI press                         |
// | CLEAR FIELDS, then SUBMIT FORM rejects the empty form           | 9, negative       | todo: no scene UI press                         |
// | the panel closes from its world toggle                          | 10                | `/click_entity`                                 |
import assert from 'node:assert/strict'
import { spec } from '../../driver/index.ts'
import type { Explorer } from '../../driver/explorer.ts'
import { until } from '../../driver/wait.ts'
import { approach, assertHit, entityId, resetStations, SceneLog, SHOWCASE_SESSION, STATION_TIMEOUT_MS, statusLine, uiHandlers, world } from './showcase.ts'

const scenario = spec(import.meta.url)
const options = { session: SHOWCASE_SESSION, timeoutMs: STATION_TIMEOUT_MS }

const NO_UI_TYPE = 'no console line types into a scene UI input by id or reports where one is on screen to focus it'
const NO_UI_PRESS = 'no console line presses a scene UI element by id or reports where one is on screen'

/** The panel's title label: shown while the panel is open. */
const TITLE = 'S9 -- UI TEXT ENTRY'
/** The script's approach: west of the toggle, looking east. The three world buttons share one line
 *  (S9, S8, RESET from west to east), so from anywhere east the S8 toggle is hit instead, and from
 *  the south the S10 stamp canvas. */
const STAND = world(6, 0, 16)
const TOGGLE_AIM = world(10, 1, 16)

/** `PBUiInput` as `/inspect_component` reports it. */
interface UiInputComponent {
  placeholder?: string
  disabled?: boolean
  value?: string | null
}

/** Clicks the S9 toggle from the script's approach and waits for the scene to log `want` and for
 *  the panel's title to show or go. Returns the cursor taken before the click. */
async function toggle(explorer: Explorer, want: 'opened' | 'closed'): Promise<SceneLog> {
  const button = await entityId(explorer, 'S9 world toggle button')
  const log = new SceneLog(explorer)
  await explorer.setCameraMode('first_person')
  await approach(explorer, STAND, TOGGLE_AIM)
  await log.mark()
  // the hit names the S9 toggle, not the S8 one three metres east on the same line
  assertHit(await explorer.clickEntity(button), button, 'the S9 toggle')
  await log.waitFor(new RegExp(`^\\[S9-TEXT\\] panel ${want}$`))
  await until(() => explorer.uiTexts(), (texts) => texts.includes(TITLE) === (want === 'opened'), {
    timeoutMs: 10_000,
    intervalMs: 250,
    what: `the S9 panel's title to ${want === 'opened' ? 'show' : 'go'}`
  })
  return log
}

/** Opens the panel unless it already shows. */
async function ensureOpen(explorer: Explorer): Promise<void> {
  if (!(await explorer.uiTexts()).includes(TITLE)) await toggle(explorer, 'opened')
}

scenario('S9 the panel opens from its world toggle, approached from the west', async ({ explorer }) => {
  await resetStations(explorer)
  const log = await toggle(explorer, 'opened')
  await log.none(/^\[S8-UI\] panel /)
  const texts = await explorer.uiTexts()
  assert.equal(statusLine(texts, 'S9'), 'S9 panel: OPEN', 'the status bar should name the S9 panel open')
  assert.match(statusLine(texts, 'S8') ?? '', /^S8 panel: closed/, 'the S8 panel should stay closed')
}, options)

scenario('S9 the panel shows six fields and two buttons', async ({ explorer }) => {
  await ensureOpen(explorer)
  const fields: UiInputComponent[] = []
  for (const id of await explorer.sceneEntities('UiInput')) fields.push(await explorer.inspect<UiInputComponent>(id, 'UiInput'))
  assert.deepEqual(
    fields.map((field) => field.placeholder).sort(),
    ['(seeded)', 'callsign', 'code', 'disabled', 'needs submit:true to register', 'write anything here...'],
    'the panel should hold the five fields, the form counting two'
  )
  // the listing flags the disabled field, which names it without relying on the order
  const disabled = fields.filter((field) => field.disabled === true)
  assert.deepEqual(disabled.map((field) => field.placeholder), ['disabled'], 'exactly the DISABLED field should be disabled')
  assert.equal(disabled[0]?.value, 'read-only')
  // the controlled field holds the seed a write has to replace
  assert.equal(fields.find((field) => field.placeholder === '(seeded)')?.value, 'seeded-value')

  const texts = await explorer.uiTexts()
  const labels = [
    '1. FREE (uncontrolled) -- changes 0 / submits 0',
    'read back: ""',
    '2. SEEDED (controlled value) -- changes 0',
    'still the seed value',
    '3. SUBMIT-ONLY (no onChange) -- submits 0',
    'last submitted: ""',
    '4. DISABLED -- rejected writes must keep this at 0: 0',
    '5. FORM (two writes, then click SUBMIT) -- submits 0 / accepted 0',
    'SUBMIT FORM',
    'CLEAR FIELDS',
    'not submitted yet'
  ]
  assert.deepEqual(labels.filter((label) => !texts.includes(label)), [], 'the panel should show every label, its counters at zero')
  // only the two buttons take a pointer; the fields take writes through their own component
  assert.deepEqual(await uiHandlers(explorer), ['down', 'down'], 'SUBMIT FORM and CLEAR FIELDS should declare a press each')
}, options)

scenario('S9 a write into FREE reads back', async () => {}, {
  ...options,
  todo: `${NO_UI_TYPE}; the script expects "[S9-TEXT] FREE changed -> \\"hello from mcp\\" (14 chars, change #1)" and the read back label echoing it`
})

scenario('S9 a submit into FREE counts a submit and a change', async () => {}, {
  ...options,
  todo: `${NO_UI_TYPE}; the script expects "FREE submitted -> \\"final answer\\" (submit #1)" and a change line, and "changes 2 / submits 1"`
})

scenario('S9 a write replaces SEEDED\'s seed', async () => {}, {
  ...options,
  todo: `${NO_UI_TYPE}; the script expects "SEEDED changed -> \\"overwritten\\" (was \\"seeded-value\\" at start, change #1)" and the label "replaced: \\"overwritten\\""`
})

scenario('S9 a plain write into SUBMIT-ONLY does not submit', async () => {}, {
  ...options,
  todo: `${NO_UI_TYPE}; the script expects no [S9-TEXT] line and "submits 0" after a write without a submit`
})

scenario('S9 a submit into SUBMIT-ONLY counts', async () => {}, {
  ...options,
  todo: `${NO_UI_TYPE}; the script expects "[S9-TEXT] SUBMIT-ONLY submitted -> \\"now submitted\\" (submit #1)"`
})

scenario('S9 the disabled field refuses a write', async () => {}, {
  ...options,
  todo: `${NO_UI_TYPE}; the script expects no [S9-TEXT] line and line 4 to stay at 0 (the field's disabled flag is checked when the panel opens)`
})

scenario('S9 two writes, then SUBMIT FORM reads both', async () => {}, {
  ...options,
  todo: `${NO_UI_TYPE}, and none presses a scene UI button; the script expects "FORM callsign -> \\"delta-9\\"", "FORM code -> \\"77123\\"", then "FORM submit #1 -- ACCEPTED callsign=\\"delta-9\\" code=\\"77123\\""`
})

scenario('S9 SUBMIT FORM under the chat feed is refused until forced', async () => {}, {
  ...options,
  todo: `${NO_UI_PRESS}, and none reports a client surface covering one; the script expects a plain click refused naming the chat feed's viewport where it covers the button, and a forced click delivered`
})

scenario('S9 CLEAR FIELDS, then SUBMIT FORM rejects the empty form', async () => {}, {
  ...options,
  todo: `${NO_UI_PRESS}; the script expects "[S9-TEXT] fields cleared" then "FORM submit #2 -- REJECTED callsign=\\"\\" code=\\"\\""`
})

scenario('S9 the panel closes from its world toggle', async ({ explorer }) => {
  await ensureOpen(explorer)
  await toggle(explorer, 'closed')
  const texts = await explorer.uiTexts()
  assert.match(statusLine(texts, 'S9') ?? '', /^S9 panel: closed -- world button /, 'the status bar should name the S9 panel closed')
  assert.deepEqual(await explorer.sceneEntities('UiInput'), [], 'no field should remain')
}, options)
