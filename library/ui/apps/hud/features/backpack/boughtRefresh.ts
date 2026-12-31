// What a purchase made in this page (the in-world Shop, a passport's BUY) brings to the Backpack. The Backpack reads its
// items from the index of what each account holds, which takes the purchase's transaction in some seconds after it is
// final (about half a minute at most on Polygon). So while the Backpack is open and doesn't show yet what was bought,
// it reads again, quietly: after 3 s, then 6, 12 and 24 s later, then every 30 s, for ten minutes from the purchase.
// Coming back to this tab with the Backpack open (from a purchase on the web Shop, say) reads at once and then on the
// same schedule for two minutes: the node answers these reads through two caches of 30 s each. The desktop HUD's window
// can't tell the page that the player came back, so there an open Backpack reads every 30 s (as fresh as those caches
// get), for five minutes from opening it or from the last touch, waiting longer after a read that failed. Nothing is read while it is closed: each opening reads its page and the owned emotes. The session reads one
// at a time, and a read that brings nothing new changes nothing on screen.
// Until the server lists it, an item bought this way shows in the Backpack as the purchase's message describes it (its
// `shown`), marked NEW and not to be equipped: nothing is equipped without its token. A message that describes
// nothing, or not in the shape asked for, shows nothing and still counts for the reads.

import { useCallback, useEffect, useRef, useState } from 'react'
import { onShellMessage } from '@explorer-core/lib/shell'
import { SHOP_EVENT, SHOP_PROTOCOL } from '@explorer-core/features/shop/shopEvent'

/** How long after a purchase the Backpack still reads again for it. */
export const BOUGHT_FOR_MS = 10 * 60_000
/** How long after coming back to the tab the Backpack reads again: past the node's two 30 s caches. */
export const RETURN_FOR_MS = 2 * 60_000
const FIRST_READ_MS = 3_000
const LAST_READ_MS = 30_000
/** The desktop HUD's read of an open Backpack: how often, for how long after opening it or the last touch, and the
 *  longest wait after reads that failed. */
export const POLL_EVERY_MS = 30_000
export const POLL_FOR_MS = 5 * 60_000
const POLL_LONGEST_MS = 120_000

/** An item's `<contract>:<item id>`, lowercase, from its collections-v2 urn (a token's too); null for any other urn. */
export function boughtKey(urn: string): string | null {
  const parts = urn.toLowerCase().split(':')
  const at = parts.indexOf('collections-v2')
  return at >= 0 && parts.length > at + 2 ? `${parts[at + 1]}:${parts[at + 2]}` : null
}

/** An item bought and not listed yet, as its purchase's message describes it (ShopShownItem), checked. */
export interface BoughtItem {
  /** Lowercase, with no token id. */
  urn: string
  name: string
  /** `emote`, or the wearable's body part. */
  category: string
  rarity: string
  smart: boolean
}

/** An item bought here that the Backpack still waits for: its key, the copies it must show, when it was bought, and what
 *  its purchase said of it (none when it said nothing usable). */
export interface JustBought {
  key: string
  count: number
  at: number
  item?: BoughtItem
}

const COLLECTIBLE = new Set(['common', 'uncommon', 'rare', 'epic', 'legendary', 'exotic', 'mythic', 'unique'])
const ITEM_URN = /^urn:decentraland:[a-z0-9]{1,16}:collections-v2:0x[0-9a-f]{40}:(0|[1-9][0-9]{0,77})$/

/** Each line's item as a message's `shown` describes it, by key: null when it is missing or any part of it is not in the
 *  shape asked for (a line it doesn't buy, twice the same, an urn of another item, a long name). */
function shownBy(shown: unknown, keys: ReadonlySet<string>): Map<string, BoughtItem> | null {
  if (!Array.isArray(shown) || shown.length === 0 || shown.length > keys.size) return null
  const items = new Map<string, BoughtItem>()
  for (const entry of shown as unknown[]) {
    if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) return null
    const { contract, itemId, urn, name, category, rarity, smart } = entry as Record<string, unknown>
    if (typeof contract !== 'string' || typeof itemId !== 'string') return null
    const key = `${contract}:${itemId}`.toLowerCase()
    if (!keys.has(key) || items.has(key)) return null
    if (typeof urn !== 'string' || urn.length > 200 || !ITEM_URN.test(urn.toLowerCase()) || boughtKey(urn) !== key) return null
    if (typeof name !== 'string' || name.trim() === '' || name.length > 120) return null
    if (typeof category !== 'string' || !/^[a-z_]{1,32}$/.test(category)) return null
    if (typeof rarity !== 'string' || !COLLECTIBLE.has(rarity)) return null
    if (smart !== undefined && smart !== true) return null
    items.set(key, { urn: urn.toLowerCase(), name: name.trim(), category, rarity, smart: smart === true })
  }
  return items
}

/**
 * What a purchase the shell made bought, from its message: the operation, the buyer (lowercase) and each line's item key
 * with how many it bought, and what the message shows of them, once it succeeded; null for anything else (a NAME, a
 * purchase not over, a message of another shape). The whole message is the Shop's to read (shopProtocol's
 * parseOperationEvent, which loads the Shop's own rules and chain code); this reads only what the Backpack needs, so the
 * HUD loads none of that.
 */
export function boughtBy(message: Record<string, unknown>): { operation: string; buyer: string; lines: { key: string; quantity: number }[]; boughtAt?: number; shown?: Map<string, BoughtItem> } | null {
  const { type, v, state, name, operation, buyer, items, cartReceipt } = message
  if (type !== SHOP_EVENT || v !== SHOP_PROTOCOL || state !== 'succeeded' || name !== undefined) return null
  if (typeof operation !== 'string' || typeof buyer !== 'string' || !Array.isArray(items) || items.length === 0) return null
  const lines: { key: string; quantity: number }[] = []
  for (const line of items as unknown[]) {
    if (line == null || typeof line !== 'object') return null
    const { contract, itemId, quantity } = line as Record<string, unknown>
    if (typeof contract !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(contract) || typeof itemId !== 'string' || !/^(0|[1-9][0-9]{0,77})$/.test(itemId)) return null
    if (typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity < 1) return null
    lines.push({ key: `${contract}:${itemId}`.toLowerCase(), quantity })
  }
  // A cart part's receipt says when it was bought (a reloaded page hears it again later).
  const boughtAt = cartReceipt != null && typeof cartReceipt === 'object' ? (cartReceipt as { boughtAt?: unknown }).boughtAt : undefined
  const shown = shownBy(message.shown, new Set(lines.map((line) => line.key)))
  return { operation, buyer: buyer.toLowerCase(), lines, ...(typeof boughtAt === 'number' && Number.isFinite(boughtAt) ? { boughtAt } : {}), ...(shown ? { shown } : {}) }
}

/** An item the Backpack shows, with how many copies it holds (one when it says none). */
type Shown = { urn: string; amount?: number; lastAcquiredAt?: number }

/** How far a receipt's time may run ahead of its copy's transfer (the block before the shell recorded it, and two clocks). */
const RECEIPT_SKEW_MS = 30_000

export interface BoughtRefresh {
  /** The signed-in account, lowercase: only its purchases count. */
  account: string | null
  /** Whether the Backpack is open. */
  open: boolean
  /** What the Backpack shows now: its page of wearables and its emotes. */
  wearables: readonly Shown[]
  emotes: readonly Shown[]
  /** Reads the Backpack's page and its emotes again, keeping what they show until the answers come; false, reading
   *  nothing, while the last read is unanswered. */
  reread: () => boolean
  /** How many of these reads in a row failed. */
  failures: () => number
  /** Read every 30 s while open: a host whose page can't tell that the player came back (the desktop HUD). */
  poll?: boolean
}

/** What the Backpack still waits for (JustBought), oldest purchase first. */
export function useBoughtRefresh({ account, open, wearables, emotes, reread, failures, poll = false }: BoughtRefresh): readonly JustBought[] {
  // Each item bought and not shown yet, by its key: when its purchase was heard and the copies the Backpack must show for
  // it. That is the copies it showed then plus those bought, or, for an item it wasn't showing, those bought: a count
  // alone can't tell a new copy from one held before that already reaches it. And what its purchase showed of it.
  const bought = useRef(new Map<string, { at: number; atLeast: number; item?: BoughtItem }>())
  const [awaiting, setAwaiting] = useState<readonly JustBought[]>(NONE)
  // What the Backpack is told it waits for, from `bought`: called after each change to it.
  const publish = useCallback((): void => {
    const now = Date.now()
    for (const [key, { at }] of bought.current) if (now - at >= BOUGHT_FOR_MS) bought.current.delete(key)
    setAwaiting(bought.current.size === 0 ? NONE : [...bought.current].map(([key, { at, atLeast, item }]) => ({ key, count: atLeast, at, ...(item ? { item } : {}) })))
  }, [])
  // Each purchase is heard once: its Go to backpack, or a repeat, says it again.
  const heard = useRef(new Set<string>())
  // Until when coming back to the tab keeps the Backpack reading.
  const returnedUntil = useRef(0)
  // Bumped by each purchase heard and each return to the tab: the schedule starts again from it.
  const [restarts, setRestarts] = useState(0)
  const rereadRef = useRef(reread)
  rereadRef.current = reread
  const failuresRef = useRef(failures)
  failuresRef.current = failures
  const shownRef = useRef<{ wearables: readonly Shown[]; emotes: readonly Shown[] }>({ wearables, emotes })
  shownRef.current = { wearables, emotes }

  useEffect(() => {
    bought.current.clear()
    heard.current.clear()
    returnedUntil.current = 0
    publish()
    // Only the shell's own messages count (onShellMessage checks their source and origin); a page with no shell gets none.
    if (account == null) return
    return onShellMessage(SHOP_EVENT, (message) => {
      const purchase = boughtBy(message)
      if (purchase == null || purchase.buyer !== account || heard.current.has(purchase.operation)) return
      heard.current.add(purchase.operation)
      const now = Date.now()
      // A purchase already ten minutes old is past waiting for; and what still awaited an older one goes first.
      const at = Math.min(purchase.boughtAt ?? now, now)
      if (now - at >= BOUGHT_FOR_MS) return
      for (const [key, awaited] of bought.current) if (now - awaited.at >= BOUGHT_FOR_MS) bought.current.delete(key)
      const shown = [...shownRef.current.wearables, ...shownRef.current.emotes]
      for (const { key, quantity } of purchase.lines) {
        // The copies it must hold: those it shows, or still awaits, plus those bought (see `bought`).
        const showing = shown.find((item) => boughtKey(item.urn) === key)
        const earlier = bought.current.get(key)
        // A cart part's receipt said again (this page reloaded within the ten minutes) for a copy the Backpack already shows,
        // transferred once it was bought or just before: that copy is this purchase's, already counted.
        if (purchase.boughtAt != null && earlier == null && showing?.lastAcquiredAt != null && showing.lastAcquiredAt * 1000 >= purchase.boughtAt - RECEIPT_SKEW_MS) continue
        const before = earlier?.atLeast ?? (showing != null ? (showing.amount ?? 1) : 0)
        const item = purchase.shown?.get(key) ?? earlier?.item
        bought.current.set(key, { at, atLeast: before + quantity, ...(item ? { item } : {}) })
      }
      publish()
      setRestarts((n) => n + 1)
    })
  }, [account, publish])

  // What the Backpack shows, with the copies bought, is no longer waited for.
  useEffect(() => {
    let changed = false
    for (const item of [...wearables, ...emotes]) {
      const key = boughtKey(item.urn)
      const awaited = key == null ? undefined : bought.current.get(key)
      if (key != null && awaited != null && (item.amount ?? 1) >= awaited.atLeast) changed = bought.current.delete(key) || changed
    }
    if (changed) publish()
  }, [wearables, emotes, publish])

  // What is still waited for ten minutes after its purchase is dropped then, quietly, open or not.
  useEffect(() => {
    if (awaiting.length === 0) return
    const due = Math.min(...awaiting.map(({ at }) => at)) + BOUGHT_FOR_MS
    const timer = setTimeout(publish, Math.max(0, due - Date.now()))
    return () => clearTimeout(timer)
  }, [awaiting, publish])

  // Back to this tab with the Backpack open: read now, and on the schedule for two minutes. A host that never hides its page
  // (the native HUD) never says it.
  useEffect(() => {
    if (!open) return
    const back = (): void => {
      if (document.visibilityState !== 'visible') return
      returnedUntil.current = Date.now() + RETURN_FOR_MS
      rereadRef.current()
      setRestarts((n) => n + 1)
    }
    document.addEventListener('visibilitychange', back)
    return () => document.removeEventListener('visibilitychange', back)
  }, [open])

  useEffect(() => {
    if (!open) return
    let wait = FIRST_READ_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    const waiting = (): boolean => {
      const now = Date.now()
      for (const [key, { at }] of bought.current) if (now - at >= BOUGHT_FOR_MS) bought.current.delete(key)
      return bought.current.size > 0 || now < returnedUntil.current
    }
    const next = (): void => {
      if (!waiting()) return
      timer = setTimeout(() => {
        if (!waiting()) return
        rereadRef.current()
        wait = Math.min(wait * 2, LAST_READ_MS)
        next()
      }, wait)
    }
    next()
    return () => clearTimeout(timer)
  }, [open, restarts])

  // The desktop HUD: every 30 s while open, for five minutes from opening or from the last touch; after reads that
  // failed, only once 60 or 120 s have passed since the last one.
  useEffect(() => {
    if (!open || !poll) return
    let until = Date.now() + POLL_FOR_MS
    let last = Date.now()
    let timer: ReturnType<typeof setTimeout> | undefined
    const next = (): void => {
      timer = setTimeout(() => {
        timer = undefined
        const now = Date.now()
        if (now >= until) return
        if (now - last >= Math.min(POLL_EVERY_MS * 2 ** failuresRef.current(), POLL_LONGEST_MS) && rereadRef.current()) last = now
        next()
      }, POLL_EVERY_MS)
    }
    const touched = (): void => {
      until = Date.now() + POLL_FOR_MS
      if (timer === undefined) next()
    }
    const touches = ['pointerdown', 'keydown', 'wheel'] as const
    for (const type of touches) window.addEventListener(type, touched, { capture: true, passive: true })
    next()
    return () => {
      clearTimeout(timer)
      for (const type of touches) window.removeEventListener(type, touched, { capture: true })
    }
  }, [open, poll])

  return awaiting
}

const NONE: readonly JustBought[] = []
