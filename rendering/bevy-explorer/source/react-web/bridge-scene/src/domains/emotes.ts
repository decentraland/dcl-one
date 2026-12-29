// Emotes: the player's OWNED emote collection + which are equipped to the 10 wheel slots, playing
// one, and assigning one to a slot.
//   from: the Backpack's look (equipped, by slot index; ./avatarDraft, which deploys it on close),
//         catalyst GET /explorer/:address/emotes (owned catalog), /lambdas/collections/emotes
//         (equipped-by-urn resolve, via ./collections), RestrictedActions.triggerEmote (play),
//         the self-preview session's emote URNs (./selfPreview) or its builder collections' drafts
//         (./builderPreview), listed in place of the owned catalog.
import { getPlayer } from '@dcl/sdk/players'
import { triggerEmote } from '~system/RestrictedActions'
import { catalystBase, getJson } from '../http'
import { resolveDefsByUrn, resolveDefsByUrnChecked, thumbnailUrl, type ItemDef } from './collections'
import { resolveShopUrls } from './marketplace'
import { itemUrn, ownedCopies, tokenUrnOf } from './urns'
import type { Ctx } from '../bridge'
import type { Emote } from '@explorer-core/engine/protocol'
import { readAllPages, type Page } from '@explorer-core/engine/paging'
import { currentLook, editLook } from './avatarDraft'
import { identity } from '../identity'
import { BASE_EMOTE_PREFIX, BASE_EMOTES, lookSlots } from './emoteSlots'
import { previewBuilderCollections, previewEmoteUrns } from './selfPreview'
import { builderDrafts, onDraftsChanged } from './builderPreview'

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

// Every page, not just the first 200: collectors own more. A failure rejects (see getOwned).
async function fetchOwned(base: string, address: string): Promise<CatalogElement[]> {
  return await readAllPages<CatalogElement>(
    async (pageNum) =>
      (await getJson<Page<CatalogElement>>(
        `${base}/explorer/${address}/emotes?pageNum=${pageNum}&pageSize=${OWNED_PAGE_SIZE}&includeEntities=true`
      )) ?? {},
    { pageSize: OWNED_PAGE_SIZE, maxPages: OWNED_MAX_PAGES }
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

// The owned-emotes catalog rarely changes within a session, so cache it (and the item→token map it
// feeds) per address — re-opening the backpack then costs nothing. Equipped SLOTS are NOT cached;
// they're recomputed from the Backpack's look on every getEmotes, so assignments stay current.
let ownedCache: { address: string; elements: CatalogElement[] } | null = null
identity.onChange(() => {
  ownedCache = null
  tokenUrnByItem.clear()
})
async function getOwned(base: string, address: string): Promise<CatalogElement[]> {
  if (ownedCache?.address === address) return ownedCache.elements
  const elements = await fetchOwned(base, address)
  ownedCache = { address, elements }
  tokenUrnByItem.clear()
  for (const el of elements) {
    const full = tokenUrnOf(el)
    if (full !== el.urn) tokenUrnByItem.set(el.urn, full)
  }
  return elements
}

// Resolve a slot value for equip: clear → '', base emote → as-is, collection emote → token form.
function equipUrn(urn: string): string {
  if (urn === '') return ''
  if (isBase(urn)) return urn
  return tokenUrnByItem.get(itemUrn(urn)) ?? urn
}

/** A collection emote as the catalyst describes it, by its item urn. */
function collectionEmote(baseUrl: string, item: string, def: ItemDef | undefined): Pick<Emote, 'urn' | 'name' | 'rarity' | 'thumbnail'> {
  return { urn: item, name: def?.name ?? '', rarity: def?.rarity ?? 'base', thumbnail: thumbnailUrl(baseUrl, item) }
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
    return { slot: e.slot, ...collectionEmote(baseUrl, item, resolved.get(item)), shopUrl: shopUrls.get(item) }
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
    const me = getPlayer()
    if (me == null) return
    // an unanswered read takes the owned lookup: a normal session deploys the token urn it finds, and
    // a preview deploys nothing
    const previewing =
      (await previewEmoteUrns().catch(() => null)) != null || (await previewBuilderCollections().catch(() => null)) != null
    if (!previewing && !isBase(msg.urn) && tokenUrnByItem.size === 0) await getOwned(await catalystBase(), me.userId).catch(() => [])
    const look = currentLook()
    if (look == null) return
    // Seed from the effective slots (base defaults for a fresh profile's empty wheel) so equipping
    // into a fresh profile persists the defaults alongside the new one, instead of blanking the
    // other 9 slots.
    const slots = lookSlots(look.emotes, me.emotes)
    slots[msg.slot] = equipUrn(msg.urn)
    editLook({ emotes: slots })
  })

  let asked = false
  // a resend can finish before an older list; only the newest is sent
  let lists = 0
  const sendEmotes = async (): Promise<void> => {
    asked = true
    const run = ++lists
    const send = (emotes: Emote[], failed = false): void => {
      if (run === lists) ctx.send({ kind: 'emotes', emotes, ...(failed ? { failed: true } : {}) })
    }
    const player = getPlayer()
    const base = await catalystBase()

    // An unanswered read or lookup still lists what there is, never the owned emotes a preview
    // replaces, then rejects: the page forgets the request and asks again the next time it opens.
    const preview = await Promise.all([previewEmoteUrns(), previewBuilderCollections()]).then(
      ([urns, builderCollections]) => ({ urns, builderCollections }),
      (error: unknown) => ({ error })
    )
    // Owned custom emotes from the catalog (cached per address), outside a preview only.
    const owned =
      player != null && 'urns' in preview && preview.urns == null && preview.builderCollections == null
        ? await getOwned(base, player.userId).catch((e: unknown) => {
            console.error('[emotes] read failed', e)
            return null
          })
        : null

    // After the read, so a slot changed meanwhile is the one shown.
    // equipped array index = wheel slot; map item-urn → slot (base defaults when the wheel is empty).
    // Normalize short base-emote names to the full urn so equipped base emotes match a slot.
    const slotsNow = (): Map<string, number> => {
      const slots = new Map<string, number>()
      lookSlots(currentLook()?.emotes, player?.emotes).forEach((urn, slot) => {
        if (urn !== '') slots.set(itemUrn(fullEmoteUrn(urn)), slot)
      })
      return slots
    }
    const slotByItem = slotsNow()

    // base emotes are always available to everyone
    const baseEmotes: Emote[] = BASE_EMOTES.map((urn) => ({
      urn,
      name: baseEmoteName(urn),
      rarity: 'base',
      thumbnail: thumbnailUrl(base, urn),
      slot: slotByItem.get(itemUrn(urn))
    }))

    if ('error' in preview) {
      send(baseEmotes)
      throw preview.error
    }
    const { urns: previewUrns, builderCollections } = preview
    if (previewUrns != null || builderCollections != null) {
      const seen = new Set(baseEmotes.map((e) => itemUrn(e.urn)))
      const drafts = (builderCollections != null ? await builderDrafts(builderCollections, 'emote') : []).map(
        (d): Emote => ({ urn: d.urn, name: d.name, description: d.description, rarity: d.rarity, draft: true, thumbnail: d.def.thumbnailUrl })
      )
      for (const draft of drafts) seen.add(draft.urn)
      // The slots keep the player's own emotes, which the wheel and the Backpack find in this list.
      const items = [...new Set([...(previewUrns ?? []).map(itemUrn), ...slotByItem.keys()])].filter((urn) => !seen.has(urn))
      const { defs, failed } = await resolveDefsByUrnChecked('emotes', base, items)
      const previewed = items.flatMap((urn): Emote[] => {
        const def = defs.get(urn)
        if (def == null) return []
        return [collectionEmote(base, urn, def)]
      })
      // read again after the waits, so an emote moved meanwhile shows in its new slot
      const slots = slotsNow()
      const emotes = [...baseEmotes, ...drafts, ...previewed].map((e) => ({ ...e, slot: slots.get(itemUrn(e.urn)) }))
      // a resend after the drafts changed only logs the throw, so the list itself says it is short
      send(emotes, failed.size > 0)
      if (failed.size > 0) throw new Error(`no answer for ${failed.size} preview emotes`)
      return
    }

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
    send(emotes, owned == null)
  }
  ctx.on('getEmotes', sendEmotes)
  // a list already sent is sent again with late draft pictures
  onDraftsChanged(() => {
    if (asked) sendEmotes().catch((err: unknown) => console.error('[emotes] resend after the drafts changed failed', err))
  })
}
