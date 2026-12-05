// Synthetic input showcase, S8: scene UI (`MCP_SHOWCASE.md`: S8 steps 1 to 10, and the S8 rows of
// the negative-case summary). The world toggle opens a centred React panel of buttons, a text
// input, a dropdown, a scrollable list, a drag surface and a hover-only tile. Opening and closing
// it is a world click; the panel's elements are read from the scene's components, which stand in
// for the script's `ui_list`. Every step that presses, types into, scrolls or drags an element of
// the panel is a `todo`: no console line addresses a scene UI element or reports where it is.
//
// | Scenario                                                        | Script step       | Console lines                                   |
// | the panel opens from its world toggle                           | 1                 | `/move_player_to --camera-target`, `/click_entity` |
// | the panel shows its ten elements                                | 2                 | `/scene_entities`, `/inspect_component`         |
// | a click on Button 1 counts it                                   | 3                 | todo: no scene UI press                         |
// | a device click on Button 1 says what the scene consumed         | 4, negative       | todo: no scene UI press                         |
// | a device click on the drag surface's left half is consumed      | 4                 | todo: no scene UI press                         |
// | a click on the hover-only tile tells the scene nothing          | 4, negative       | todo: no scene UI press                         |
// | a write and a submit reach the text input                       | 5                 | todo: no scene UI typing                        |
// | the dropdown selects Charlie                                    | 6                 | todo: no scene UI press                         |
// | a scroll down moves the list                                    | 7                 | todo: no scene UI scroll                        |
// | a scroll into the clamp does not move the list                  | negative          | todo: no scene UI scroll                        |
// | a drag from the left half to the right completes                | 8                 | todo: no scene UI drag                          |
// | the modal covers Button 2 until the click is forced             | 9, negative       | todo: no scene UI press                         |
// | the panel's RESET ALL (UI) resets every station                 | 2 (its element)   | todo: no scene UI press                         |
// | the panel closes from its world toggle                          | 10                | `/click_entity`                                 |
import assert from 'node:assert/strict'
import { spec } from '../../driver/index.ts'
import type { Explorer } from '../../driver/explorer.ts'
import { until } from '../../driver/wait.ts'
import { approach, assertHit, entityId, resetStations, SceneLog, SHOWCASE_SESSION, STATION_TIMEOUT_MS, statusLine, uiHandlers, world } from './showcase.ts'

const scenario = spec(import.meta.url)
const options = { session: SHOWCASE_SESSION, timeoutMs: STATION_TIMEOUT_MS }

const NO_UI_PRESS = 'no console line presses a scene UI element by id or reports where one is on screen'
const NO_UI_TYPE = 'no console line types into a scene UI input by id or reports where one is on screen to focus it'
const NO_UI_SCROLL = 'no console line scrolls a scene UI element by id or reports where one is on screen'
const NO_UI_DRAG = 'no console line drags across scene UI elements by id or reports where they are on screen'

/** The panel's title label: shown while the panel is open. */
const TITLE = 'S8 -- SCENE UI PANEL'
/** The script's approach: south of the toggle and north of both S10 canvases, so nothing else is
 *  in the line (from the east the ray reaches RESET, from further south the S10 stroke canvas). */
const STAND = world(13, 0, 12)
const TOGGLE_AIM = world(13, 1, 16)

const DROPDOWN_OPTIONS = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo']

/** Clicks the S8 toggle from the script's approach and waits for the scene to log `want` and for
 *  the panel's title to show or go. */
async function toggle(explorer: Explorer, want: 'opened' | 'closed'): Promise<void> {
  const button = await entityId(explorer, 'S8 world toggle button')
  const log = new SceneLog(explorer)
  await explorer.setCameraMode('first_person')
  await approach(explorer, STAND, TOGGLE_AIM)
  await log.mark()
  assertHit(await explorer.clickEntity(button), button, 'the S8 toggle')
  await log.waitFor(new RegExp(`^\\[S8-UI\\] panel ${want}$`))
  await until(() => explorer.uiTexts(), (texts) => texts.includes(TITLE) === (want === 'opened'), {
    timeoutMs: 10_000,
    intervalMs: 250,
    what: `the S8 panel's title to ${want === 'opened' ? 'show' : 'go'}`
  })
}

/** Opens the panel unless it already shows. */
async function ensureOpen(explorer: Explorer): Promise<void> {
  if (!(await explorer.uiTexts()).includes(TITLE)) await toggle(explorer, 'opened')
}

scenario('S8 the panel opens from its world toggle', async ({ explorer }) => {
  await resetStations(explorer)
  await toggle(explorer, 'opened')
  const texts = await explorer.uiTexts()
  assert.equal(statusLine(texts, 'S8'), 'S8 panel: OPEN', 'the status bar should name the S8 panel open')
  assert.match(statusLine(texts, 'S9') ?? '', /^S9 panel: closed/, 'the S9 panel should stay closed')
  assert.match(statusLine(texts, 'S11') ?? '', /^S11 panel: closed/, 'the S11 panel should stay closed')
}, options)

scenario('S8 the panel shows its ten elements', async ({ explorer }) => {
  await ensureOpen(explorer)
  const texts = await explorer.uiTexts()
  const labels = [
    'Button 1 (0)',
    'Button 2 (0) [coverable]',
    'Open modal (covers btn 2)',
    'echo: ""',
    'START',
    'END',
    'RESET ALL (UI)',
    'HOVER-ONLY tile (no click handler)',
    ...Array.from({ length: 20 }, (_, index) => `ROW ${index + 1}`)
  ]
  assert.deepEqual(labels.filter((label) => !texts.includes(label)), [], 'the panel should show every element\'s label, its counters at zero')

  // the text input and the dropdown
  const inputs = await explorer.sceneEntities('UiInput')
  assert.equal(inputs.length, 1, 'the panel should hold one text input')
  const input = await explorer.inspect<{ placeholder?: string; disabled?: boolean }>(inputs[0]!, 'UiInput')
  assert.equal(input.placeholder, 'type here...')
  assert.notEqual(input.disabled, true, 'the text input should take writes')
  const dropdowns = await explorer.sceneEntities('UiDropdown')
  assert.equal(dropdowns.length, 1, 'the panel should hold one dropdown')
  const dropdown = await explorer.inspect<{ options?: string[] }>(dropdowns[0]!, 'UiDropdown')
  assert.deepEqual(dropdown.options, DROPDOWN_OPTIONS)

  // the scrollable list: the one container whose overflow scrolls (`YGO_SCROLL` 2)
  let scrolling = 0
  for (const id of await explorer.sceneEntities('UiTransform')) {
    const transform = await explorer.inspect<{ overflow?: number }>(id, 'UiTransform')
    if (transform.overflow === 2) scrolling++
  }
  assert.equal(scrolling, 1, 'the panel should hold one scrollable list')

  // the seven that take a pointer: three buttons and the reset press only, the drag surface's left
  // half takes press and release, its right half the release, the hover-only tile enter and leave
  assert.deepEqual(
    await uiHandlers(explorer),
    ['down', 'down', 'down', 'down', 'down+up', 'enter+leave', 'up'],
    'the panel\'s elements should declare the pointer events the script lists'
  )
}, options)

scenario('S8 a click on Button 1 counts it', async () => {}, {
  ...options,
  todo: `${NO_UI_PRESS}; the script expects "[S8-UI] button 1 clicked -- count 1" and the label "Button 1 (1)"`
})

scenario('S8 a device click on Button 1 says what the scene consumed', async () => {}, {
  ...options,
  todo: `${NO_UI_PRESS}, and none reports which pointer events the scene consumed; the script expects down "consumed", up "not_declared" and "count 2"`
})

scenario('S8 a device click on the drag surface\'s left half is consumed', async () => {}, {
  ...options,
  todo: `${NO_UI_PRESS}; the script expects down and up both "consumed" and "[S8-UI] drag surface: LEFT down (armed)"`
})

scenario('S8 a click on the hover-only tile tells the scene nothing', async () => {}, {
  ...options,
  todo: `${NO_UI_PRESS}; the script expects a refusal naming the missing PET_DOWN/PET_UP handler, and only the tile's enter and leave lines`
})

scenario('S8 a write and a submit reach the text input', async () => {}, {
  ...options,
  todo: `${NO_UI_TYPE}; the script expects "input changed -> \\"hello mcp\\" (change #1)", then a submit and a change for "submitted value"`
})

scenario('S8 the dropdown selects Charlie', async () => {}, {
  ...options,
  todo: `${NO_UI_PRESS}; the script expects "[S8-UI] dropdown selected index 2 (\\"Charlie\\")"`
})

scenario('S8 a scroll down moves the list', async () => {}, {
  ...options,
  todo: `${NO_UI_SCROLL}; the script expects the list's offset to move down from ROW 1`
})

scenario('S8 a scroll into the clamp does not move the list', async () => {}, {
  ...options,
  todo: `${NO_UI_SCROLL}; the script expects a scroll up at the top of the list to report that the offset did not move`
})

scenario('S8 a drag from the left half to the right completes', async () => {}, {
  ...options,
  todo: `${NO_UI_DRAG}; the script expects "LEFT down (armed)" then "RIGHT up while armed -- drag #1 completed", on the semantic and the device path`
})

scenario('S8 the modal covers Button 2 until the click is forced', async () => {}, {
  ...options,
  todo: `${NO_UI_PRESS}, and none reports what covers one; the script expects the modal to open, a plain click on Button 2 refused with its cover named and no "button 2 clicked" line, then a forced click counting it`
})

scenario('S8 the panel\'s RESET ALL (UI) resets every station', async () => {}, {
  ...options,
  todo: `${NO_UI_PRESS}; the world RESET ALL STATIONS button, which every station presses first, runs the same reset`
})

scenario('S8 the panel closes from its world toggle', async ({ explorer }) => {
  await ensureOpen(explorer)
  await toggle(explorer, 'closed')
  const texts = await explorer.uiTexts()
  assert.match(statusLine(texts, 'S8') ?? '', /^S8 panel: closed -- world button /, 'the status bar should name the S8 panel closed')
  assert.equal(texts.includes('Button 1 (0)'), false, 'the panel\'s elements should go with it')
  assert.deepEqual(await explorer.sceneEntities('UiInput'), [], 'no text input should remain')
  assert.deepEqual(await explorer.sceneEntities('UiDropdown'), [], 'no dropdown should remain')
}, options)
