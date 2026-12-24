// The Backpack's unsaved look. Equips, emote slots and outfits edit this draft while the Backpack is
// open, the preview avatar wears it, and closing the Backpack deploys it in one setAvatar (Unity
// publishes the profile when its Backpack closes: BackpackController.Deactivate).
//   from: equip / equipEmote / equipOutfit (editLook), commitAvatar (the page, on close or Retry),
//         revertAvatar (the page, Revert), /lambdas/collections (which body shapes each item fits,
//         via ./collections)
//   to:   BevyApi.setAvatar; avatarSaveFailed to the page
import { getPlayer } from '@dcl/sdk/players'
import { BevyApi } from '../bevy-api'
import type { Ctx } from '../bridge'
import { catalystBase } from '../http'
import { resolveDefsByUrn } from './collections'
import { itemUrn } from './urns'
import { lookDeploy, sameLook, type AvatarLook } from '@explorer-core/engine/avatarEquip'
import { bodyShapesOf, isCompatible } from '@explorer-core/engine/bodyShape'
import { identity } from '../identity'
import { waitMs } from '../system-helpers'

let draft: AvatarLook | null = null
// The look last known to be on the server: the draft's seed, then each successful deploy. A failed
// deploy keeps the draft, so the next close (or Retry) deploys it again; the engine has already put
// the deployed look back on the player.
let deployed: AvatarLook | null = null
// The look the stage wears before there is a player: a new account's pick, which the sign-in then
// carries, so the player arrives already wearing it.
let standIn: AvatarLook | null = null
// Compare a close against the latest look sent to the engine, including an in-flight close
// that the player is undoing. Finish replies can arrive in either order.
const submitted = new Map<number, AvatarLook>()
let latestClose = 0
let committedClose = 0
let latestSubmission = 0
let draftAccount: (() => boolean) | undefined
// The equip last sent to the engine, its account and whether an unequip sent it: the player keeps
// showing the look before it for a few ticks after setAvatar resolves, and a removal read from that
// would be undone. Kept until the player shows it, for at most SENT_HOLD_MS, so an equip another
// path sends is not hidden for long. Only an unequip reads a close's; the Backpack reads an unequip's.
let sent: { account: string; look: Equip; at: number; unequip: boolean } | null = null
const SENT_HOLD_MS = 5_000
type Equip = Pick<AvatarLook, 'wearables' | 'emotes' | 'forceRender'>
function clearAccountLook(): void {
  draft = null
  deployed = null
  standIn = null
  submitted.clear()
  takenOff.length = 0
  closing.clear()
  sent = null
  draftAccount = undefined
}
identity.onChange(clearAccountLook)

function checkDraftAccount(): void {
  if (draftAccount && !draftAccount()) clearAccountLook()
}

function playerLook(anySent = false): AvatarLook | null {
  const p = getPlayer()
  if (p == null) return null
  const live: AvatarLook = {
    bodyShape: p.avatar?.bodyShapeUrn ?? '',
    eyes: p.avatar?.eyesColor ?? null,
    hair: p.avatar?.hairColor ?? null,
    skin: p.avatar?.skinColor ?? null,
    wearables: (p.wearables ?? []).map(String),
    emotes: (p.emotes ?? []).map(String),
    forceRender: (p.forceRender ?? []).map(String)
  }
  if (sent != null && (sent.account !== p.userId || sameEquip(live, sent.look) || Date.now() - sent.at > SENT_HOLD_MS)) sent = null
  return sent == null || !(anySent || sent.unequip) ? live : { ...live, ...sent.look }
}

// the profile stores base items by short name
const BASE_PREFIX = /^urn:decentraland:off-chain:base-(avatars|emotes):/
const itemKey = (urn: string): string => urn.toLowerCase().replace(BASE_PREFIX, '')
function sameEquip(a: Equip, b: Equip): boolean {
  const sorted = (urns: string[]): string => JSON.stringify(urns.map(itemKey).sort())
  return sorted(a.wearables) === sorted(b.wearables) && sorted(a.forceRender) === sorted(b.forceRender) &&
    JSON.stringify(a.emotes.map(itemKey)) === JSON.stringify(b.emotes.map(itemKey))
}

async function sendEquip(look: Equip, data: Parameters<typeof BevyApi.setAvatar>[0], unequip: boolean): Promise<void> {
  const account = getPlayer()?.userId
  if (account != null) sent = { account, look, at: Date.now(), unequip }
  try {
    await BevyApi.setAvatar(data)
    if (sent?.look === look) sent.at = Date.now()
  } catch (e) {
    // the engine put the deployed look back on the player, so nothing is held
    if (sent?.look === look) sent = null
    throw e
  }
}

/** What the stage shows: the draft, else the live player, else the stand-in. */
export function currentLook(): AvatarLook | null {
  checkDraftAccount()
  return draft ?? playerLook() ?? standIn
}

/** The look to show while there is no player. A look left unsaved by the account signed out since
 *  (its deploy failed, or sign-out beat it) is not this one's: without it the stage would keep
 *  showing it, and never take up the pick. */
export function setStandInLook(look: AvatarLook): void {
  clearAccountLook()
  standIn = look
}

/** Change the draft (seeded from the live player on the first edit). Nothing deploys until commit. */
export function editLook(change: Partial<AvatarLook>): void {
  const from = currentLook()
  if (from == null) return
  if (draft == null) {
    // An in-flight close may already be visible on the live player when Revert drops the draft.
    if (submitted.size === 0) deployed = from
    draftAccount = identity.session(() => getPlayer()?.userId ?? null)
  }
  draft = { ...from, ...change }
}

// Unequipping an item drops its category's force-render override.
export async function forceRenderStillWorn(forceRender: string[], wearables: string[]): Promise<string[]> {
  if (forceRender.length === 0) return forceRender
  const defs = await resolveDefsByUrn('wearables', await catalystBase(), wearables.map(itemUrn))
  const worn = new Set(wearables.map((u) => defs.get(itemUrn(u))?.data?.category))
  return forceRender.filter((c) => worn.has(c))
}

// each unequip reads the look the one before it set, so two of them don't undo each other
let unequipping: Promise<void> = Promise.resolve()
// the urns of each unequip while a close deploys, so a close deploying a look read before one can
// take them off again
const takenOff: string[][] = []
// the closes deploying, each with the draft it deploys: an unequip that edits that draft hands its
// close the edit, so the close still ends the draft
const closing = new Set<{ edited: AvatarLook }>()
// the catalyst has no deadline of its own, and a lookup that never answers would hold every unequip
const LOOKUP_TIMEOUT_MS = 10_000

/** Takes `urns` off the look: off the open Backpack's draft, else off the player. */
export function unequip(urns: string[]): Promise<void> {
  unequipping = unequipping.then(() => takeOff(urns)).catch((e: unknown) => console.error('[avatar] unequip', e))
  return unequipping
}

async function takeOff(urns: string[]): Promise<void> {
  const gone = new Set(urns.map(itemUrn))
  const kept = (urn: string): boolean => !gone.has(itemUrn(urn))
  const wears = (look: AvatarLook | null): look is AvatarLook => look != null && !(look.wearables.every(kept) && look.emotes.every(kept))
  const before = currentLook()
  // with a Backpack draft open the player may wear the urns too, and Revert would bring them back
  const from = wears(before) ? before : playerLook(true)
  if (!wears(from)) return
  const account = getPlayer()?.userId
  const timedOut = waitMs(LOOKUP_TIMEOUT_MS).then(() => from.forceRender)
  const worn = await Promise.race([forceRenderStillWorn(from.forceRender, from.wearables.filter(kept)), timedOut]).catch(() => from.forceRender)
  if (getPlayer()?.userId !== account) return
  // a close that started during the lookup may deploy a look read before it
  if (closing.size > 0) takenOff.push(urns)
  const unforced = from.forceRender.filter((c) => !worn.includes(c))
  // applied to the looks as they are now: an equip may have come during the lookup
  const strip = (look: AvatarLook): Pick<AvatarLook, 'wearables' | 'emotes' | 'forceRender'> => ({
    wearables: look.wearables.filter(kept),
    emotes: look.emotes.map((urn) => (kept(urn) ? urn : '')),
    forceRender: look.forceRender.filter((c) => !unforced.includes(c))
  })
  if (hasDraft()) {
    const look = currentLook()
    if (wears(look)) {
      const was = draft
      editLook(strip(look))
      for (const c of closing) if (c.edited === was && draft != null) c.edited = draft
    }
    if (deployed != null) deployed = { ...deployed, ...strip(deployed) }
  }
  const player = playerLook(true)
  if (!wears(player)) return
  const look = strip(player)
  await sendEquip(look, { equip: { wearableUrns: look.wearables, emoteUrns: look.emotes, forceRender: look.forceRender } }, true)
}

/** Whether the look has unsaved edits. */
export function hasDraft(): boolean {
  checkDraftAccount()
  return draft != null
}

/** Deploy the Welcome look and apply a name only when Welcome supplies one. A stale session
 *  drops its result. A failure in the current session rejects so Welcome can offer a retry. */
export async function deployLookAs(name: string | undefined, isCurrent: () => boolean): Promise<void> {
  const look = currentLook()
  if (look == null) throw new Error('no player')
  const edited = draft
  await BevyApi.setAvatar({
    base: {
      name: name ?? '',
      bodyShapeUrn: look.bodyShape,
      eyesColor: look.eyes,
      hairColor: look.hair,
      skinColor: look.skin,
      talking: null
    },
    equip: { wearableUrns: look.wearables, emoteUrns: look.emotes, forceRender: look.forceRender }
  })
  if (!isCurrent()) return
  deployed = look
  if (draft === edited) draft = null
}

// The look as it deploys: without the wearables that can't render on its body shape (Unity unequips
// them when the body shape changes). The draft keeps them, so switching the body shape and back while
// the Backpack is open loses nothing. An item the catalyst can't resolve is kept.
async function fittingLook(look: AvatarLook): Promise<AvatarLook> {
  const defs = await resolveDefsByUrn('wearables', await catalystBase(), look.wearables.map(itemUrn))
  const fits = (urn: string): boolean => {
    const def = defs.get(itemUrn(urn))
    if (def == null) return true
    return isCompatible({ category: def.data?.category ?? '', bodyShapes: bodyShapesOf(def.data?.representations) }, look.bodyShape || undefined)
  }
  return { ...look, wearables: look.wearables.filter(fits) }
}

// sendEquipped (./wearables) is passed in: it reads this module, so importing it here would be a cycle.
export function registerAvatarDraft(ctx: Ctx, sendEquipped: () => Promise<void>): void {
  ctx.on('commitAvatar', async (msg) => {
    checkDraftAccount()
    const edited = draft
    if (edited == null || deployed == null || getPlayer() == null) return
    const isCurrent = identity.session(() => getPlayer()?.userId ?? null)
    const close = ++latestClose
    const unequips = takenOff.length
    const flight = { edited }
    closing.add(flight)
    try {
      const from = Array.from(submitted.values()).pop() ?? deployed
      const changedWearables = edited.bodyShape !== from.bodyShape ||
        JSON.stringify(edited.wearables) !== JSON.stringify(from.wearables)
      const look = changedWearables ? await fittingLook(edited) : edited
      // A newer close can finish fitting before this one. Only submit the latest intent.
      if (!isCurrent() || close !== latestClose) return
      const pending = Array.from(submitted.values())
      const last = pending[pending.length - 1]
      if (last && sameLook(look, last)) return // Its engine reply owns this same draft.
      const patch = lookDeploy(look, deployed, ...pending)
      if (patch.base || patch.equip) {
        latestSubmission = close
        submitted.set(close, look)
        await sendEquip({ wearables: look.wearables, emotes: look.emotes, forceRender: look.forceRender }, patch, false)
        if (!isCurrent() || close < committedClose) return
        committedClose = close
        deployed = look
        for (const id of submitted.keys()) if (id <= close) submitted.delete(id)
        // an item taken off while this close deployed is back on the player
        const late = takenOff.slice(unequips).flat()
        if (late.length > 0) await unequip(late)
        if (msg.source != null) ctx.send({ kind: 'avatarSaved', source: msg.source })
      }
      if (draft && sameLook(draft, flight.edited)) draft = null
      if (look.wearables.length !== edited.wearables.length) {
        await sendEquipped().catch((e: unknown) => console.error('[avatar] refresh equipped wearables', e))
      }
    } catch (e) {
      if (!isCurrent() || close < latestSubmission) return
      console.error('[avatar] deploy failed', e)
      ctx.send({ kind: 'avatarSaveFailed', message: String(e) })
    } finally {
      submitted.delete(close)
      closing.delete(flight)
      if (closing.size === 0) takenOff.length = 0
    }
  })

  // Give up on a look the server keeps rejecting (a bad item, say): drop the draft, so the stage shows
  // the player again. The engine put the deployed look back on the player when the deploy failed, so
  // nothing deploys; the page re-reads the equipped sets straight after sending this.
  ctx.on('revertAvatar', () => {
    latestClose++ // A fit still in progress belongs to the discarded draft.
    draft = null
  })
}
