// The QA Automation Suite's WEARABLES cases beyond explorer-automation's BackpackWearablesTests
// (backpack-wearables.test.ts: equip, search, pagination): the category tiles, Filter & Sort, the
// empty search with its Explore the Shop button, and the cases the HUD or one client cannot show. Names are
// the HUD's (BackpackPage.tsx): a category tile is a button named by its category, pressed while it
// filters the grid, which then shows a `Clear <category>` chip in the breadcrumb; an empty grid keeps
// the breadcrumb and shows an empty state with an `Explore the Shop` button (EmptyState) below it (it opens the
// in-world Shop where the HUD runs it, which the HUD host this suite drives does not). Filter & Sort opens a menu of
// `menuitemradio` options, checked when chosen: Sort by (Newest, Rarest, Less Rare,
// Name A-Z, Name Z-A, Oldest) and View (All Items, Collectibles Only, Smart Wearables Only).
//
// | Suite case                    | Here                                                                   | Class   |
// | Category Selection            | each of the 18 tiles filters the grid: pressed, then its chip with cards or the empty state | Port    |
// | Filters                       | Name A-Z and Name Z-A reorder the first page; each View option loads    | Partial |
// | Search                        | a search nothing matches empties the grid and offers the Shop           | Port    |
// | Wearable Details Panel        | a selected card's name, rarity and description show in the side panel   | Port    |
// | Smart Wearables               | an equipped smart wearable runs and the sidebar lists it                 | Partial |
// | Avatar Updates for Other Users| another user sees the new look                                          | Gap     |
//
// Partial, Filters: the suite applies "different filters" and reads the list. Here the sort is
// checked through the first page's first card, which differs between Name A-Z and Name Z-A and comes
// first alphabetically under A-Z; the View options are checked to load (the cards carry no
// collectible or smart flag the console can read: Smart Wearables Only may well be empty). The
// sort and the view are put back to Newest and All Items, whatever the outcome.
// Port, Wearable Details Panel: the panel beside the grid is the `Item details` aside
// (BackpackPage DetailPanel), read as text: the item's name, its rarity, DESCRIPTION and the
// description (or the HUD's line for an item without one). Two cards are selected in turn, and the
// panel follows each.
// Partial, Smart Wearables: the account's first card under View `Smart Wearables Only` is equipped
// (when it is not already) and the Backpack closed, which deploys the look; `/smart_wearables` then
// lists a running smart wearable, and the sidebar's `Portable experiences` popover offers `Stop` for
// it. What the experience does in the world is the wearable's own and is not checked. The
// scenario is skipped when the account owns no smart wearable (the view is empty), and an
// equip it made is undone. specs/smart-wearables.test.ts runs a fixture smart wearable with no
// ownership needed.
// Gap: another user's view of the look needs a second client in the realm; the suite drives one.
import assert from 'node:assert/strict'
import { spec, until, type Explorer } from '../driver/index.ts'
import {
  CATALOG,
  CATEGORIES,
  EQUIP_TIMEOUT_MS,
  GRID_TIMEOUT_MS,
  commitBackpack,
  hoverCard,
  normalize,
  openBackpack,
  pointAtCard,
  searchFor,
  startLook,
  waitForAction,
  waitForCards,
  wearableCards,
  type Card,
  type Category
} from './backpack.ts'
import { PAGES, closePage } from './pages.ts'

const scenario = spec(import.meta.url)

const FILTER_BUTTON = { name: 'Filter & Sort', role: 'button' } as const
const EXPLORE_SHOP = { name: 'Explore the Shop', role: 'button' } as const
const CONTROL_TIMEOUT_MS = 10_000
const NO_MATCH = 'zzqx automation nothing'
/** The panel beside the grid (BackpackPage DetailPanel). */
const DETAIL = { name: 'Item details', role: 'complementary' } as const
/** Its text: the name, the rarity, then DESCRIPTION and the description (and HIDES, when it hides any). */
// <name> <rarity>, a collectible's copy out of its supply (35/100), its CREATOR once the shop names one, then
// DESCRIPTION <description>.
const DETAIL_TEXT =
  /^(.+?) (base|common|uncommon|rare|epic|legendary|mythic|unique|exotic)(?: \d+\/\d+)?(?: CREATOR .+?)? DESCRIPTION (.+)$/i
const ALL_ITEMS = 'All Items'
const SMART_ONLY = 'Smart Wearables Only'
const PORTABLES = { name: 'Portable experiences', role: 'button' } as const
const PORTABLES_POPOVER = { name: 'Portable experiences', role: 'dialog' } as const
/** How long an equipped smart wearable has to load and run once its look is deployed. */
const PORTABLE_TIMEOUT_MS = 60_000

const option = (name: string) => ({ name, role: 'menuitemradio' }) as const

/** The grid answered its newest query: a region out of `aria-busy`. */
async function catalogReady(explorer: Explorer): Promise<void> {
  await explorer.hud.waitReady(CATALOG, GRID_TIMEOUT_MS)
}

/** Press a pressed category tile again, which lets it go and shows every category. */
async function releaseTile(explorer: Explorer, category: Category): Promise<void> {
  const tile = { name: category, role: 'button', index: 0 } as const
  if ((await explorer.hud.get(tile)).checked === true) await explorer.hud.click(tile)
  await until(async () => (await explorer.hud.get(tile)).checked, (pressed) => pressed !== true, { timeoutMs: CONTROL_TIMEOUT_MS, what: `the ${category} tile to let go` })
  await catalogReady(explorer)
}

/** Choose an option of Filter & Sort, opening the menu when it is closed and closing it after. */
async function choose(explorer: Explorer, name: string): Promise<void> {
  if (!(await explorer.hud.isVisible(option(name)))) await explorer.hud.click(FILTER_BUTTON)
  await explorer.hud.click(option(name))
  await until(async () => (await explorer.hud.find(option(name)))?.checked ?? true, (checked) => checked, { timeoutMs: CONTROL_TIMEOUT_MS, what: `${name} to read checked` })
  // The button toggles the menu; a menu that closed on the pick is left closed.
  if (await explorer.hud.isVisible(option(name))) await explorer.hud.click(FILTER_BUTTON)
  await catalogReady(explorer)
}

/** The cards of the grid once it has answered: none when it shows its empty state instead. */
async function settledCards(explorer: Explorer, what: string): Promise<Card[]> {
  await until(async () => (await wearableCards(explorer)).length > 0 || (await explorer.hud.isVisible(EXPLORE_SHOP)), (settled) => settled, {
    timeoutMs: GRID_TIMEOUT_MS,
    intervalMs: 500,
    what
  })
  return wearableCards(explorer)
}

/** The side panel once it shows `card`: its name, rarity and description. */
async function detailOf(explorer: Explorer, card: Card): Promise<{ name: string; rarity: string; description: string }> {
  const panel = await until(
    () => explorer.hud.find(DETAIL),
    (read) => read !== undefined && normalize(read.text).startsWith(`${normalize(card.name)} `),
    { timeoutMs: CONTROL_TIMEOUT_MS, intervalMs: 250, what: `the side panel to show "${card.name}"` }
  )
  const match = DETAIL_TEXT.exec(panel!.text)
  assert.ok(match, `the side panel should read <name> <rarity> [CREATOR <creator>] DESCRIPTION <description>: "${panel!.text}"`)
  return { name: match[1]!, rarity: match[2]!.toLowerCase(), description: match[3]! }
}

scenario(
  'each category tile filters the grid to its category',
  async ({ explorer, restore, t }) => {
    await openBackpack(explorer, 'wearables')
    const counts: string[] = []
    let previous: Category | undefined
    // The Backpack keeps its category across closes, and every later Backpack scenario starts from
    // all categories: the tile left pressed is released.
    restore(async () => {
      if (!previous || !(await explorer.hud.isVisible(PAGES.backpack.marker))) return
      await releaseTile(explorer, previous)
      await closePage(explorer, 'backpack')
    })
    for (const category of CATEGORIES) {
      const tile = { name: category, role: 'button', index: 0 } as const
      if ((await explorer.hud.get(tile)).checked !== true) await explorer.hud.click(tile)
      await until(async () => (await explorer.hud.get(tile)).checked, (pressed) => pressed === true, { timeoutMs: CONTROL_TIMEOUT_MS, what: `the ${category} tile to read pressed` })
      await catalogReady(explorer)
      // Both show the category's chip; an empty category also shows the empty state's Explore the Shop
      // button, so that is checked first, and a category with the chip and no such button has cards.
      const shown = await until(
        async () => ((await explorer.hud.isVisible(EXPLORE_SHOP)) ? 'empty' : (await explorer.hud.isVisible({ name: `Clear ${category}`, role: 'button' })) ? 'chip' : undefined),
        (state) => state !== undefined,
        { timeoutMs: GRID_TIMEOUT_MS, what: `the ${category} grid to show its chip or the empty state` }
      )
      const cards = shown === 'chip' ? (await wearableCards(explorer)).length : 0
      counts.push(`${category}: ${shown === 'chip' ? `${cards} cards` : 'empty'}`)
      // One category filters at a time: the tile pressed before lets go.
      if (previous) {
        assert.notEqual((await explorer.hud.find({ name: previous, role: 'button', index: 0 }))?.checked, true, `${previous} should not stay pressed once ${category} filters the grid`)
      }
      previous = category
    }
    t.diagnostic(counts.join('; '))
    if (previous) await releaseTile(explorer, previous)
    previous = undefined
    await closePage(explorer, 'backpack')
  },
  { timeoutMs: 420_000 }
)

scenario(
  'Name A-Z and Name Z-A reorder the grid, and every View option loads',
  async ({ explorer, restore, t }) => {
    await openBackpack(explorer, 'wearables')
    restore(async () => {
      if (!(await explorer.hud.isVisible(FILTER_BUTTON))) await openBackpack(explorer, 'wearables')
      await choose(explorer, 'Newest')
      await choose(explorer, 'All Items')
      await closePage(explorer, 'backpack')
    })
    await choose(explorer, 'Name A-Z')
    const ascending = await wearableCards(explorer)
    await choose(explorer, 'Name Z-A')
    const descending = await wearableCards(explorer)
    assert.ok(ascending.length > 0 && descending.length > 0, 'the grid should list wearables under both name sorts')
    if (ascending.length > 1) {
      const [first, last] = [normalize(ascending[0]!.name), normalize(descending[0]!.name)]
      assert.notEqual(first, last, 'Name A-Z and Name Z-A should start the grid with different cards')
      assert.ok(first.localeCompare(last, undefined, { sensitivity: 'base' }) <= 0, `Name A-Z should start before Name Z-A: "${first}" vs "${last}"`)
    }

    const views: string[] = []
    for (const view of ['Collectibles Only', 'Smart Wearables Only', 'All Items']) {
      await choose(explorer, view)
      views.push(`${view}: ${(await wearableCards(explorer)).length} cards`)
    }
    t.diagnostic(views.join('; '))
  },
  { timeoutMs: 240_000 }
)

scenario('a search nothing matches empties the grid and offers the Shop', async ({ explorer, restore }) => {
  await openBackpack(explorer, 'wearables')
  restore(async () => {
    if (await explorer.hud.isVisible({ name: 'Search', role: 'textbox' })) {
      await searchFor(explorer, '')
      await closePage(explorer, 'backpack')
    }
  })
  await searchFor(explorer, NO_MATCH)
  // The Explore the Shop button is the empty state's alone (EmptyState): it shows only when no card does.
  await explorer.hud.wait(EXPLORE_SHOP, { timeoutMs: GRID_TIMEOUT_MS })
  await searchFor(explorer, '')
  await closePage(explorer, 'backpack')
})

scenario("a selected wearable's side panel shows its name, rarity and description", async ({ explorer, restore, t }) => {
  await openBackpack(explorer, 'wearables')
  restore(async () => {
    if (await explorer.hud.isVisible(CATALOG)) await closePage(explorer, 'backpack')
  })
  const cards = await waitForCards(explorer, wearableCards)
  const first = cards[0]!
  const second = cards.find((card) => normalize(card.name) !== normalize(first.name))
  for (const card of second ? [first, second] : [first]) {
    await pointAtCard(explorer, card.selector)
    const detail = await detailOf(explorer, card)
    t.diagnostic(`"${card.name}": ${detail.rarity}, "${detail.description}"`)
    assert.equal(normalize(detail.name), normalize(card.name), 'the side panel should name the selected card')
    assert.ok(detail.description.trim() !== '', 'the side panel should show a description')
  }
  await closePage(explorer, 'backpack')
})

scenario(
  'an equipped smart wearable runs as a portable experience and the sidebar lists it',
  async ({ explorer, restore, t }) => {
    await openBackpack(explorer, 'wearables')
    // The card this scenario equipped, which the restore unequips again.
    let equipped: string | undefined
    restore(async () => {
      if (await explorer.hud.isVisible(PORTABLES_POPOVER)) await explorer.hud.click(PORTABLES)
      if (equipped === undefined) {
        if (await explorer.hud.isVisible(CATALOG)) {
          await choose(explorer, ALL_ITEMS)
          await closePage(explorer, 'backpack')
        }
        return
      }
      if (!(await explorer.hud.isVisible(CATALOG))) await openBackpack(explorer, 'wearables')
      await choose(explorer, SMART_ONLY)
      const card = (await settledCards(explorer, 'the smart wearables to list')).find((candidate) => candidate.name === equipped)
      const start = await startLook(explorer)
      const { action } = card ? await hoverCard(explorer, card, ['UNEQUIP']) : { action: undefined }
      if (action) await explorer.hud.click(action.selector)
      await choose(explorer, ALL_ITEMS)
      if (action) await commitBackpack(explorer, start, `unequipping "${equipped}"`)
      else await closePage(explorer, 'backpack')
    })

    await choose(explorer, SMART_ONLY)
    const cards = await settledCards(explorer, 'the Smart Wearables Only view to list cards or show its empty state')
    if (cards.length === 0) {
      t.skip('the account owns no smart wearable: the Smart Wearables Only view is empty')
      return
    }
    const card = cards[0]!
    const start = await startLook(explorer)
    const { control, action } = await hoverCard(explorer, card)
    assert.ok(action, `"${card.name}" should offer EQUIP or UNEQUIP`)
    if (action.label === 'EQUIP') {
      await explorer.hud.click(action.selector)
      await waitForAction(explorer, control, 'UNEQUIP', EQUIP_TIMEOUT_MS)
      equipped = card.name
    }
    t.diagnostic(`"${card.name}" ${equipped ? 'equipped' : 'was equipped already'}`)
    await choose(explorer, ALL_ITEMS)
    if (equipped) await commitBackpack(explorer, start, `equipping "${card.name}"`)
    else await closePage(explorer, 'backpack')

    const report = await until(() => explorer.smartWearables(), (wearables) => wearables.entries.some((entry) => entry.state === 'running'), {
      timeoutMs: PORTABLE_TIMEOUT_MS,
      intervalMs: 1000,
      what: `a smart wearable to be running in /smart_wearables after "${card.name}" was equipped`
    })
    t.diagnostic(report.entries.map((entry) => `${entry.urn} ${entry.state}`).join('; '))
    await explorer.hud.wait(PORTABLES, { timeoutMs: CONTROL_TIMEOUT_MS })
    await explorer.hud.click(PORTABLES)
    await explorer.hud.wait(PORTABLES_POPOVER, { timeoutMs: CONTROL_TIMEOUT_MS })
    await explorer.hud.wait({ name: `Stop ${card.name}`, role: 'button' }, { timeoutMs: CONTROL_TIMEOUT_MS })
    await explorer.hud.click(PORTABLES)
    await explorer.hud.waitHidden(PORTABLES_POPOVER, CONTROL_TIMEOUT_MS)
  },
  { timeoutMs: 300_000 }
)

scenario("another user sees the player's new look", async () => {}, {
  todo: "needs a second client in the realm to read the player's avatar as another user's; the suite drives one"
})
