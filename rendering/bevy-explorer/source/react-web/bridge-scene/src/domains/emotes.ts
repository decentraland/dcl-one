// Emotes: the player's OWNED emote collection + which are equipped to the 10 wheel slots, playing
// one, and assigning one to a slot.
//   from: the Backpack's look (equipped, by slot index; ./avatarDraft, which deploys it on close),
//         catalyst GET /explorer/:address/emotes (owned catalog), /lambdas/collections/emotes
//         (equipped-by-urn resolve, via ./collections), RestrictedActions.triggerEmote (play).
import { getPlayer } from '@dcl/sdk/players'
import { triggerEmote } from '~system/RestrictedActions'
import { catalystBase, getJson } from '../http'
import { resolveDefsByUrn, thumbnailUrl } from './collections'
import { resolveShopUrls } from './marketplace'
import { itemUrn, ownedCopies, tokenUrnOf } from './urns'
import type { Ctx } from '../bridge'
import type { Emote } from '@explorer-core/engine/protocol'
import { readPages, type Page } from '@explorer-core/engine/paging'
import { currentLook, editLook } from './avatarDraft'
import { identity } from '../identity'
import { BASE_EMOTE_PREFIX, BASE_EMOTES, lookSlots } from './emoteSlots'

// getPlayer().emotes stores base emotes by SHORT name ("handsair"), not the full off-chain urn:
// the engine strips base emotes to their short form when it writes the profile (see the explorer's
// system_ui/src/profile.rs, and avatar/src/lib.rs which feeds emote_urns back verbatim). The catalog
// + BASE_EMOTES use the full urn, so expand bare short names or equipped base emotes never match a
// slot and the wheel renders empty.
function fullEmoteUrn(urn: string): string {
  return urn !== '' && !urn.includes(':') ? `${BASE_EMOTE_PREFIX}${urn}` : urn
}

const isBase = (urn: string): boolean => BASE_EMOTES.includes(itemUrn(urn))

// Title-case a base-emote id ("raisehand" → "Raise Hand"); custom emotes use the catalog name.
function baseEmoteName(urn: string): string {
  const i = urn.indexOf('base-emotes:')
  const seg = i >= 0 ? urn.slice(i + 'base-emotes:'.length) : urn
  return seg.replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

type CatalogElement = {
  urn: string
  name?: string
  rarity?: string
  individualData?: Array<{ id?: string; tokenId?: string; transferredAt?: string }>
  amount?: number
  entity?: { metadata?: { name?: string; description?: unknown; thumbnail?: string; rarity?: string }; content?: Array<{ file: string; hash: string }> }
}

const OWNED_PAGE_SIZE = 200
const OWNED_MAX_PAGES = 25

// Every page, not just the first 200: collectors own more. A failure rejects (see getOwned). `complete`: the whole
// listing, so what it lacks the account doesn't hold.
async function fetchOwned(base: string, address: string): Promise<{ rows: CatalogElement[]; complete: boolean }> {
  return await readPages<CatalogElement>(
    async (pageNum) =>
      (await getJson<Page<CatalogElement>>(
        `${base}/explorer/${address}/emotes?pageNum=${pageNum}&pageSize=${OWNED_PAGE_SIZE}&includeEntities=true`
      )) ?? {},
    { pageSize: OWNED_PAGE_SIZE, maxPages: OWNED_MAX_PAGES, key: (el) => itemKey(el.urn) }
  )
}

function acquired(el: CatalogElement): { firstAcquiredAt?: number; lastAcquiredAt?: number } {
  const times = (el.individualData ?? []).map((copy) => Number(copy.transferredAt)).filter((t) => t > 0)
  return times.length === 0 ? {} : { firstAcquiredAt: Math.min(...times), lastAcquiredAt: Math.max(...times) }
}

function thumbUrl(base: string, el: CatalogElement): string {
  const file = el.entity?.metadata?.thumbnail
  const hash = el.entity?.content?.find((c) => c.file === file)?.hash
  return hash != null ? `${base}/content/contents/${hash}` : thumbnailUrl(base, el.urn)
}

// item-urn → deployable token urn (see tokenUrnOf), what the equip handler sends. Rebuilt with the
// owned catalog (below), unlike the wearables map which accumulates.
const tokenUrnByItem = new Map<string, string>()

// The owned-emotes catalog, cached (with the item→token map it feeds) per address: the emote wheel
// answers from it. A `fresh` read (each Backpack opening, and after a purchase) asks again, so an
// emote bought, received or sent away since shows; when that read fails, the cached list stands.
// Equipped SLOTS are NOT cached; they're recomputed from the Backpack's look on every getEmotes, so
// assignments stay current.
let ownedCache: { address: string; elements: CatalogElement[] } | null = null
// What one sign-in has seen leave: `sentAway`, the collection emotes (item urns, lowercase) listed by one whole listing and
// missing from a later one, and `lastWhole`, the last whole listing's items, kept apart from the list shown so a read that
// stops short in between doesn't lose it. Only `sentAway` leaves the wheel's draft (getEmotes). Absence alone proves
// nothing: the listing never holds a base emote, and leaves out an owned emote whose entity this node lacks. Each sign-in
// starts empty (another account, a sign-out, the same address again, even before the scene tells the hub), so an earlier
// one's evidence never clears this player's draft.
type History = { live: () => boolean; address: string; lastWhole: Set<string> | null; sentAway: Set<string> }
let history: History | null = null
function historyOf(address: string): History {
  if (history == null || history.address !== address || !history.live()) {
    history = { live: identity.session(() => getPlayer()?.userId ?? null), address, lastWhole: null, sentAway: new Set() }
  }
  return history
}
const itemKey = (urn: string): string => itemUrn(fullEmoteUrn(urn)).toLowerCase()
identity.onChange(() => {
  ownedCache = null
  tokenUrnByItem.clear()
  history = null
})
/** The player a request is for, as the identity hub guards a pending reply: false once that account is gone (another
 *  player, a sign-out, the same address signing in again). */
const playerSession = (): (() => boolean) => identity.session(() => getPlayer()?.userId ?? null)
// Reads overlap (an opening's and the one after a purchase): each is numbered, and one that answers after a newer one
// caches nothing and answers the newer list.
let reads = 0
let newestAnswered = 0
// A read whose account is gone (`current`) caches nothing and keeps no token. `stale`: a fresh read that failed, which
// answers the list read before.
type Owned = { elements: CatalogElement[]; stale: boolean }
async function getOwned(base: string, address: string, current: () => boolean, fresh = false): Promise<Owned> {
  const cached = (): Owned | null => (ownedCache?.address === address ? { elements: ownedCache.elements, stale: false } : null)
  const before = cached()
  if (before != null && !fresh) return before
  const read = ++reads
  let elements: CatalogElement[]
  let complete: boolean
  try {
    ;({ rows: elements, complete } = await fetchOwned(base, address))
  } catch (e) {
    // the list as it stands now: another read may have filled it meanwhile
    const stands = current() ? cached() : null
    if (stands == null) throw e
    console.error('[emotes] read again failed, the list read before stands', e)
    return { ...stands, stale: true }
  }
  if (!current()) return { elements, stale: false }
  if (read < newestAnswered) return cached() ?? { elements, stale: false }
  newestAnswered = read
  const listed = new Set(elements.map((el) => itemKey(el.urn)))
  const seen = historyOf(address)
  if (complete) {
    for (const key of seen.lastWhole ?? []) if (!listed.has(key)) seen.sentAway.add(key)
    seen.lastWhole = listed
  }
  for (const key of listed) seen.sentAway.delete(key)
  ownedCache = { address, elements }
  tokenUrnByItem.clear()
  for (const el of elements) {
    const full = tokenUrnOf(el)
    if (full !== el.urn) tokenUrnByItem.set(el.urn, full)
  }
  return { elements, stale: false }
}

// Resolve a slot value for equip: clear → '', base emote → as-is, collection emote → token form.
function equipUrn(urn: string): string {
  if (urn === '') return ''
  if (isBase(urn)) return urn
  return tokenUrnByItem.get(itemUrn(urn)) ?? urn
}

// Resolve a profile's equipped-emotes list (deployed avatar.emotes: {slot, urn}[], from the catalyst
// profile lambda) into displayable Emote[] — DECOUPLED from getPlayer(), so it works for any address
// (self or another user's passport), not just nearby/local players. Base emotes resolve locally
// (no network); custom ones resolve via the catalyst collections lambda, like resolveEquippedSet.
export async function resolveEquippedEmotes(entries: Array<{ slot: number; urn: string }>): Promise<Emote[]> {
  const baseUrl = await catalystBase()
  const valid = entries.filter((e) => e.urn !== '')
  const customItemUrns = [...new Set(valid.filter((e) => !isBase(fullEmoteUrn(e.urn))).map((e) => itemUrn(fullEmoteUrn(e.urn))))]
  const resolved = await resolveDefsByUrn('emotes', baseUrl, customItemUrns)
  const shopUrls = await resolveShopUrls(
    customItemUrns.map((u) => ({ urn: u, collectionAddress: resolved.get(u)?.collectionAddress }))
  )
  return valid.map((e): Emote => {
    const full = fullEmoteUrn(e.urn)
    if (isBase(full)) {
      return { slot: e.slot, urn: full, name: baseEmoteName(full), rarity: 'base', thumbnail: thumbnailUrl(baseUrl, full) }
    }
    const item = itemUrn(full)
    const def = resolved.get(item)
    return {
      slot: e.slot,
      urn: item,
      name: def?.name ?? '',
      rarity: def?.rarity ?? 'base',
      thumbnail: thumbnailUrl(baseUrl, item),
      shopUrl: shopUrls.get(item)
    }
  })
}

export function registerEmotes(ctx: Ctx): void {
  ctx.on('triggerEmote', (msg) => {
    triggerEmote({ predefinedEmote: msg.urn }).catch((e: unknown) => {
      console.error('[emotes] trigger failed', e)
    })
  })

  // Assign an emote to a wheel slot: rebuild the 10-slot emoteUrns array (preserving the rest) with
  // the chosen emote (token form for collection emotes) at `slot`, in the Backpack's draft.
  ctx.on('equipEmote', async (msg) => {
    const current = playerSession()
    const me = getPlayer()
    if (me == null) return
    // A collection emote needs its token, read once; a cleared slot or a base emote needs none. An account change while it
    // is read (the player whose look it was for is gone) edits nothing.
    if (msg.urn !== '' && !isBase(msg.urn) && tokenUrnByItem.size === 0) {
      const base = await catalystBase()
      if (!current()) return
      await getOwned(base, me.userId, current).catch(() => null)
      if (!current()) return
    }
    const look = currentLook()
    if (look == null) return
    // Seed from the effective slots (base defaults for a fresh profile's empty wheel) so equipping
    // into a fresh profile persists the defaults alongside the new one, instead of blanking the
    // other 9 slots.
    const slots = lookSlots(look.emotes, me.emotes)
    // A move, as the HUD shows it: the emote leaves any other slot it was in, or the next read would answer the old one.
    if (msg.urn !== '') {
      const item = itemUrn(fullEmoteUrn(msg.urn))
      slots.forEach((urn, i) => {
        if (urn !== '' && itemUrn(fullEmoteUrn(urn)) === item) slots[i] = ''
      })
    }
    slots[msg.slot] = equipUrn(msg.urn)
    editLook({ emotes: slots })
  })

  ctx.on('getEmotes', async (msg) => {
    // The account this answer is for: an account change while it is read (a sign-out, another sign-in, the same address
    // signing in again) drops it whole, a failure too, so the next account's list is never replaced by the last one's.
    const current = playerSession()
    const player = getPlayer()
    const base = await catalystBase()
    if (!current()) return

    // Owned custom emotes from the catalog (cached per address; read again when `fresh`).
    const read = player != null ? await getOwned(base, player.userId, current, msg.fresh === true).catch((e: unknown) => {
      if (current()) console.error('[emotes] read failed', e)
      return null
    }) : null
    if (!current()) return
    const owned = read?.elements ?? null
    // An emote the account was seen holding and has sent away since (sentAway) leaves the draft, so closing the Backpack
    // never deploys it. Nothing else does: a base emote, or an owned one this node doesn't list, stays.
    const sentAway = player != null ? historyOf(player.userId).sentAway : null
    if (owned != null && read?.stale !== true && sentAway != null && sentAway.size > 0) {
      const look = currentLook()
      if (look != null) {
        const slots = lookSlots(look.emotes, player?.emotes)
        const kept = slots.map((urn) => (urn !== '' && sentAway.has(itemKey(urn)) ? '' : urn))
        if (kept.some((urn, i) => urn !== slots[i])) editLook({ emotes: kept })
      }
    }

    // After the read, so a slot changed meanwhile is the one shown.
    // equipped array index = wheel slot; map item-urn → slot (base defaults when the wheel is empty).
    // Normalize short base-emote names to the full urn so equipped base emotes match a slot.
    const slotByItem = new Map<string, number>()
    lookSlots(currentLook()?.emotes, player?.emotes).forEach((urn, slot) => {
      if (urn !== '') slotByItem.set(itemUrn(fullEmoteUrn(urn)), slot)
    })

    // base emotes are always available to everyone
    const baseEmotes: Emote[] = BASE_EMOTES.map((urn) => ({
      urn,
      name: baseEmoteName(urn),
      rarity: 'base',
      thumbnail: thumbnailUrl(base, urn),
      slot: slotByItem.get(itemUrn(urn))
    }))

    const customEmotes: Emote[] = (owned ?? []).map((el) => ({
      urn: el.urn,
      name: el.entity?.metadata?.name ?? el.name ?? baseEmoteName(el.urn),
      // The catalog's JSON is unchecked and the HUD trims this, so only text goes through.
      description: typeof el.entity?.metadata?.description === 'string' ? el.entity.metadata.description : undefined,
      rarity: el.rarity ?? el.entity?.metadata?.rarity ?? 'base',
      thumbnail: thumbUrl(base, el),
      slot: slotByItem.get(itemUrn(el.urn)),
      ...acquired(el),
      ...ownedCopies(el)
    }))

    // dedupe by item urn (base first, so a base emote equipped in a slot isn't duplicated)
    const seen = new Set<string>()
    const emotes = [...baseEmotes, ...customEmotes].filter((e) => {
      const k = itemUrn(e.urn)
      if (seen.has(k)) return false
      seen.add(k)
      return true
    })
    ctx.send({ kind: 'emotes', emotes, ...(owned == null ? { failed: true } : {}), ...(read?.stale ? { stale: true as const } : {}), ...(msg.requestId !== undefined ? { requestId: msg.requestId } : {}) })
  })
}
