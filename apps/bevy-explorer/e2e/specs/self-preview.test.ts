// explorer-automation `BackpackWearablePreviewTests` (2, Category SelfPreview): the client is
// launched with `--self-preview-wearables <urns>`, which adds wearables the account does not own to
// the Backpack, and the test equips one and checks its slot thumbnail.
//
// | Unity test                      | Here                                                                   | Class   |
// | TestL1WearableSlotThumbnail     | the L1 wearable is listed, equipped and rendered; nothing is published | Partial |
// | TestL2WearableSlotThumbnail     | the L2 wearable is listed, equipped and rendered; nothing is published | Partial |
//
// Two more scenarios have no Unity test, and run on two base-avatar wearables, which every
// backend serves: the session opens the Backpack on landing (`forceOpenBackpack`), lists only the
// launch wearables and says that nothing is saved; and an equip there stays local.
//
// Partial, both: a slot tile's thumbnail is not in the HUD's accessibility tree (see
// wearable-visibility.test.ts), so the engine answers instead: once the Backpack closes,
// `/avatar_state` renders the wearable. The session saves nothing, so the check adds that
// `/self_preview_state` counts the change as a local edit and that `/profile_requests` keeps the
// version peers read.
//
// The L1 and L2 wearables come from `DCL_E2E_SELF_PREVIEW_L1_URN` and `DCL_E2E_SELF_PREVIEW_L2_URN`,
// published wearables on the configured backend that the account does not own; a scenario whose
// wearable is not set is skipped.
import assert from 'node:assert/strict'
import { spec, type Explorer } from '../driver/index.ts'
import { BACKPACK_HUD } from '../driver/session.ts'
import {
  type Card,
  EQUIP_TIMEOUT_MS,
  PREVIEW_NOTICE,
  commitBackpack,
  equipCard,
  hoverCard,
  openBackpack,
  sameUrn,
  startLook,
  waitForCards,
  waitForPlayer,
  wearableCards
} from './backpack.ts'

const scenario = spec(import.meta.url)

const L1 = process.env.DCL_E2E_SELF_PREVIEW_L1_URN?.trim() || undefined
const L2 = process.env.DCL_E2E_SELF_PREVIEW_L2_URN?.trim() || undefined
const URNS = [L1, L2].filter((urn): urn is string => urn !== undefined)
const UNSET = 'set DCL_E2E_SELF_PREVIEW_L1_URN and DCL_E2E_SELF_PREVIEW_L2_URN to published wearables the account does not own'

const session = { launch: { selfPreviewWearables: URNS.join(','), forceOpenBackpack: true as const } }

// Two categories, so at least one is not already worn and offers EQUIP.
const BASE = ['urn:decentraland:off-chain:base-avatars:sport_jacket', 'urn:decentraland:off-chain:base-avatars:basketball_shorts']
const baseSession = { launch: { selfPreviewWearables: BASE.join(','), forceOpenBackpack: true as const } }

scenario(
  'a self-preview session opens the Backpack on landing, lists only its wearables and says nothing is saved',
  async ({ explorer }) => {
    // the boot waited for the heading with no key pressed (driver/session.ts)
    assert.ok(await explorer.hud.isVisible(BACKPACK_HUD), 'the Backpack should be open on landing')
    const cards = await waitForCards(explorer, wearableCards)
    assert.equal(cards.length, BASE.length, `the grid should list the ${BASE.length} launch wearables, not ${cards.map((card) => card.name).join(', ')}`)
    const notice = await explorer.hud.wait(PREVIEW_NOTICE)
    assert.ok(notice.found, 'the Backpack should say that nothing is saved')
  },
  { session: baseSession, noEscape: true }
)

/** What `/self_preview_state` replies that the scenarios read. */
interface PreviewState {
  active: boolean
  localEdits: number
}

/** What `/profile_requests` replies that the scenarios read: the local and the published version. */
interface ProfileVersions {
  ownVersion: number | null
  peerVersion: number | null
  deployPending: boolean
}

/** Equip a launch wearable, found by its launch order in the grid (the first of `urns` that offers
 *  EQUIP when `urn` is not given), close the Backpack, and check the engine renders it, kept the
 *  change local and left the version peers read as it was. */
async function equipPreviewWearable(explorer: Explorer, urns: readonly string[], urn?: string): Promise<void> {
  const before = await explorer.json<PreviewState>('/self_preview_state')
  assert.ok(before.active, 'the session should be a self-preview one')
  const published = await explorer.json<ProfileVersions>('/profile_requests')
  await openBackpack(explorer, 'wearables')
  const cards = await waitForCards(explorer, wearableCards)
  const names = cards.map((c) => c.name).join(', ')
  // a wearable the catalyst does not know is left out of the grid, which shifts the ones after it
  assert.equal(cards.length, urns.length, `the grid should list every launch wearable: ${names}`)
  let picked: { urn: string; card: Card } | undefined
  for (const [i, candidate] of urns.entries()) {
    if (urn !== undefined && candidate !== urn) continue
    const card = cards[i]
    assert.ok(card, `the grid should list ${candidate} at ${i}: ${names}`)
    if (urn !== undefined || (await hoverCard(explorer, card, ['EQUIP'])).action) {
      picked = { urn: candidate, card }
      break
    }
  }
  assert.ok(picked, `no launch wearable offers EQUIP: ${names}`)
  const start = await startLook(explorer)
  await equipCard(explorer, picked.card)
  await commitBackpack(explorer, start, `equipping the self-preview wearable "${picked.card.name}"`)
  const equipped = picked.urn
  await waitForPlayer(
    explorer,
    (avatar) => avatar.rendered?.processed === true && avatar.rendered.wearables.some((wearable) => sameUrn(wearable.urn, equipped)),
    EQUIP_TIMEOUT_MS * 4,
    `the engine to render ${equipped}`
  )
  const after = await explorer.json<PreviewState>('/self_preview_state')
  assert.ok(after.localEdits > before.localEdits, 'the look change should be applied locally, not deployed')
  const versions = await explorer.json<ProfileVersions>('/profile_requests')
  assert.equal(versions.peerVersion, published.peerVersion, 'peers should keep reading the published version')
  assert.equal(versions.deployPending, published.deployPending, 'the look change should not be waiting for a deploy')
}

scenario(
  'an equip in a self-preview session stays local and peers keep the published profile',
  async ({ explorer }) => equipPreviewWearable(explorer, BASE),
  { session: baseSession, timeoutMs: 240_000 }
)

scenario(
  'an L1 (Ethereum) self-preview wearable can be equipped and its slot shows a thumbnail',
  async ({ explorer }) => equipPreviewWearable(explorer, URNS, L1!),
  { session, timeoutMs: 240_000, skip: L1 ? undefined : UNSET }
)

scenario(
  'an L2 (Polygon) self-preview wearable can be equipped and its slot shows a thumbnail',
  async ({ explorer }) => equipPreviewWearable(explorer, URNS, L2!),
  { session, timeoutMs: 240_000, skip: L2 ? undefined : UNSET }
)
