// The HUD at rest: every panel closed and no field holding the keyboard, as a scenario starts.
import { ConsoleError } from './console.ts'
import type { Explorer, HudRead } from './explorer.ts'
import type { Selector } from './selectors.ts'
import { WORLD_HUD } from './session.ts'
import { TimeoutError, until } from './wait.ts'

/** The rail buttons of the panels that open beside the rail, which leave it uncovered: each reads
 *  pressed while its panel is open. (The rail's top button, `WORLD_HUD`, takes a click only with
 *  nothing over the world: a page hides the rail, a popup such as the passport covers it.) The
 *  rail's Map button is not one: it reads pressed for as long as the minimap shows, which is a
 *  HUD at rest. */
export const RAIL_PANELS = ['Notifications', 'Emotes', 'Friends'] as const
/** The rail buttons whose panel is a list of rows beside the rail, one open at a time: each panel
 *  is a `dialog` named as its button, and Escape closes it. */
export const RAIL_MENUS = ['Me', 'Discover', 'Shop', 'System', 'Volume', 'Camera'] as const
/** The rail's own settings popover, which its button shows through `aria-expanded`, not as pressed. */
export const RAIL_SETTINGS: Selector = { name: 'Sidebar settings', role: 'dialog' }
/** The chat input while it has the focus, and with it the keys, which then never reach the engine. */
export const CHAT_TYPING: Selector = { name: 'Write a message', role: 'textbox' }
/** What a client without the HUD answers a `/hud_*` command: the standalone built without the
 *  CEF HUD has none, and one whose page is not up says so (`src/react_hud_cef/automation.rs`). */
const NO_HUD = /Command not recognized|there is no HUD page|the HUD page has not started yet/
/** Escape closes one layer a press (a dropdown, a modal, the page under it, the chat input's
 *  focus), and a failed scenario can leave several. */
export const REST_ESCAPES = 4
/** The most one press is given to close a layer the HUD shows. A press that closes one is followed
 *  as soon as the HUD shows it (the next press waits on that, not on this); this only bounds a
 *  press that closes nothing the HUD reports, which is then followed by the next press anyway. */
export const REST_PRESS_TIMEOUT_MS = 10_000
/** The roles of the layers inside a page that Escape closes: a modal, a dropdown's options. */
const LAYER_ROLES = new Set(['dialog', 'alertdialog', 'option', 'menu', 'listbox'])

/** The HUD as a scenario's start finds it: at `rest`, with something `open` that Escape closes,
 *  or with `no-hud` to read (the standalone built without its bundle). Any other error is the
 *  scenario's: it fails at its start saying so. */
type Rest = 'rest' | 'open' | 'no-hud'

/** The HUD's state as Escape changes it. */
interface Layers {
  rest: Rest
  /** What is open, layer by layer: a press that closed one changes it. */
  open: string
  /** The rail is on its way back in: what the last press closed is still going away. */
  moving: boolean
  /** The chat input has the focus, as the HUD shows it. */
  typing: boolean
  /** The engine's word on the keyboard (`/world_state`): it hears of a field's focus a few
   *  frames after the HUD shows it. */
  keyboardClaimed: boolean | null | undefined
}

const NO_LAYERS: Layers = { rest: 'no-hud', open: '', moving: false, typing: false, keyboardClaimed: null }

/** The HUD has left the chat input but the engine still holds the keys for it: the bridge has
 *  not relayed the blur yet, and a key sent now is typed into nothing. */
function relaying(before: Layers, now: Layers): boolean {
  return before.typing && !now.typing && now.keyboardClaimed === true
}

/** The rail, the panels beside it, the chat input, the layers inside a page, and the engine's
 *  word on whether a field holds the keyboard. At rest the rail takes a click, no panel beside it
 *  is open (neither one its button shows as pressed nor one of the rail's lists of rows) and no
 *  field holds the keys (the chat comes up with its input focused). */
async function hudLayers(explorer: Explorer): Promise<Layers> {
  let rail: HudRead
  try {
    rail = await explorer.hud.read(WORLD_HUD)
  } catch (error) {
    if (error instanceof ConsoleError && NO_HUD.test(error.output)) return NO_LAYERS
    throw error
  }
  const shown = await explorer.hud.list()
  if (!rail.found && shown.length === 0) return NO_LAYERS
  const pressed: string[] = []
  if (rail.found) {
    for (const name of RAIL_PANELS) {
      if ((await explorer.hud.find({ name, role: 'button' }))?.checked) pressed.push(name)
    }
  }
  for (const name of RAIL_MENUS) {
    if (shown.some((entry) => entry.role === 'dialog' && entry.name === name)) pressed.push(name)
  }
  const typing = await explorer.hud.isVisible(CHAT_TYPING)
  const settings = await explorer.hud.isVisible(RAIL_SETTINGS)
  const { keyboardClaimed } = await explorer.worldState()
  const railState = rail.found ? (rail.actionable ? 'rail' : `rail ${rail.reason ?? 'not actionable'}`) : 'no rail'
  const layers = shown.filter((entry) => LAYER_ROLES.has(entry.role)).map((entry) => `${entry.role} ${entry.name}`)
  const atRest = rail.found && rail.actionable && !typing && !settings && pressed.length === 0 && keyboardClaimed !== true
  return {
    rest: atRest ? 'rest' : 'open',
    open: JSON.stringify({ railState, pressed, typing, settings, layers, keyboardClaimed }),
    moving: rail.found && rail.reason === 'still moving',
    typing,
    keyboardClaimed
  }
}

/** The layers once the rail holds still: a rail still sliding in reads as open with nothing
 *  open. Past `timeoutMs` the last read stands. */
async function stillLayers(explorer: Explorer, timeoutMs: number): Promise<Layers> {
  try {
    return await until(() => hudLayers(explorer), (now) => !now.moving, { timeoutMs, intervalMs: 100, what: 'the HUD rail to hold still' })
  } catch (error) {
    if (!(error instanceof TimeoutError)) throw error
    return hudLayers(explorer)
  }
}

/** Close what an earlier scenario left open, a layer per Escape, until the HUD is at rest. Each
 *  press waits for the HUD to show it took effect (a layer gone, the rail done moving back in,
 *  the engine told of a field the HUD left) before the next, so no press lands in the middle of
 *  the last one's change. A HUD at rest, the rail held still, gets no Escape, which would have
 *  nothing to close. At rest no field holds the keys. A HUD that never gets to rest is left to
 *  the scenario, whose first step then fails saying what it found. */
export async function closeToRest(explorer: Explorer, pressTimeoutMs = REST_PRESS_TIMEOUT_MS): Promise<void> {
  let layers = await stillLayers(explorer, pressTimeoutMs)
  for (let press = 0; press < REST_ESCAPES && layers.rest === 'open'; press++) {
    const before = layers
    await explorer.escape()
    try {
      const took = (now: Layers): boolean => now.rest !== 'open' || (now.open !== before.open && !now.moving && !relaying(before, now))
      layers = await until(() => hudLayers(explorer), took, {
        timeoutMs: pressTimeoutMs,
        intervalMs: 100,
        what: 'the Escape to close a layer of the HUD'
      })
    } catch (error) {
      if (!(error instanceof TimeoutError)) throw error
    }
  }
}
