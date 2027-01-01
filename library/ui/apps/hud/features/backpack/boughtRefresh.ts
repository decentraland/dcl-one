// What a purchase made in this page (the in-world Shop, a passport's BUY) brings to the Backpack. The Backpack reads its
// items from the index of what each account holds, which takes the purchase's transaction in some seconds after it is
// final (about half a minute at most on Polygon). So while the Backpack is open and doesn't show yet what was bought,
// it reads again, quietly, only the kind bought (its wearables page or its emotes; both when the purchase said nothing
// of its item), one loop for each kind: every 1 s for the first 10 s after the purchase, every 3 s to 30 s, every 10 s to
// two minutes, then every 30 s, for ten minutes from the purchase, each read asked once the last one answered and a read
// that failed moving its loop to the next slower step. The node's two 30 s caches are kept by the index publication, so
// a read after the index takes the purchase misses them. Coming back to this tab with the Backpack open (from a purchase
// on the web Shop, say) reads both at once, then after 3 s, 6, 12 and 24 s later and every 30 s, for two minutes. The
// desktop HUD's window
// can't tell the page that the player came back, so there an open Backpack reads every 30 s (as fresh as those caches
// get), for five minutes from opening it or from the last touch, waiting longer after a read that failed. Nothing is read while it is closed: each opening reads its page and the owned emotes. The session reads one
// at a time, and a read that brings nothing new changes nothing on screen.
// Until the server lists it, an item bought this way shows in the Backpack as the purchase's message describes it (its
// `shown`), marked NEW, with an EQUIP whose press the Backpack keeps until the server lists it: nothing is equipped
// without its token. A message that describes nothing, or not in the shape asked for, shows nothing and still counts
// for the reads.

import { useCallback, useEffect, useRef, useState } from 'react'
import { onShellMessage } from '@explorer-core/lib/shell'
import { SHOP_EVENT, SHOP_PROTOCOL } from '@explorer-core/features/shop/shopEvent'

/** How long after a purchase the Backpack still reads again for it. */
export const BOUGHT_FOR_MS = 10 * 60_000
/** How long after coming back to the tab the Backpack reads again: past the node's two 30 s caches. */
export const RETURN_FOR_MS = 2 * 60_000
const FIRST_READ_MS = 3_000
const LAST_READ_MS = 30_000
/** While a purchase is awaited, the wait between reads of the kind it bought: each step's wait, until how long after the
 *  purchase it applies. A read that failed moves its loop to the next slower step for good. */
export const AWAITED_STEPS: readonly { until: number; every: number }[] = [
  { until: 10_000, every: 1_000 },
  { until: 30_000, every: 3_000 },
  { until: 2 * 60_000, every: 10_000 },
  { until: Infinity, every: 30_000 }
]
/** The step a loop is on this long after the purchase. */
export function awaitedStep(elapsed: number): number {
  return AWAITED_STEPS.findIndex(({ until }) => elapsed < until)
}

/** What the Backpack reads again for an awaited purchase: its wearables page or its emotes. */
export type BoughtKind = 'wearables' | 'emotes'
const KINDS: readonly BoughtKind[] = ['wearables', 'emotes']
/** The kind an awaited item is read as: both when its purchase said nothing of it. */
function kindsOf(item: BoughtItem | undefined): readonly BoughtKind[] {
  return item == null ? KINDS : item.category === 'emote' ? ['emotes'] : ['wearables']
}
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
type Shown = { urn: string; amount?: number }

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
  /** Reads one kind again the same way: true once its answer came, false when it failed or ran out of time; null,
   *  reading nothing, while that kind's last read is unanswered. */
  rereadKind?: (kind: BoughtKind) => Promise<boolean> | null
  /** How many of these reads in a row failed. */
  failures: () => number
  /** Read every 30 s while open: a host whose page can't tell that the player came back (the desktop HUD). */
  poll?: boolean
}

/** What the Backpack still waits for (JustBought), oldest purchase first. */
export function useBoughtRefresh({ account, open, wearables, emotes, reread, rereadKind, failures, poll = false }: BoughtRefresh): readonly JustBought[] {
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
  const rereadKindRef = useRef(rereadKind)
  rereadKindRef.current = rereadKind
  // Each kind's slowest step after a read that failed, kept across a return to the tab or a purchase of the other kind
  // while that kind is still awaited, and forgotten once it isn't, or when a purchase of that kind starts its own steps
  // (they count from the purchase).
  const slowestRef = useRef(new Map<BoughtKind, number>())
  // Each kind's purchase read under way, kept across the loops' restarts (a purchase, a return to the tab): its answer sets
  // that kind's steps whichever loop asked it, and no loop asks again before it answers. And when that kind's last read
  // answered, from which the next wait counts. Both belong to the account they were asked for (`accountEpoch`).
  const kindReadRef = useRef(new Map<BoughtKind, Promise<boolean>>())
  const answeredAtRef = useRef(new Map<BoughtKind, number>())
  const accountEpoch = useRef(0)
  // Each kind's generation: a purchase of that kind starts a new one, with its own steps from its purchase. A read asked
  // in an older generation still holds its slot until it answers, but its answer sets nothing of the new one.
  const kindGenRef = useRef(new Map<BoughtKind, number>())
  const failuresRef = useRef(failures)
  failuresRef.current = failures
  const shownRef = useRef<{ wearables: readonly Shown[]; emotes: readonly Shown[] }>({ wearables, emotes })
  shownRef.current = { wearables, emotes }

  useEffect(() => {
    bought.current.clear()
    heard.current.clear()
    slowestRef.current.clear()
    kindReadRef.current.clear()
    answeredAtRef.current.clear()
    accountEpoch.current += 1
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
        const before = earlier?.atLeast ?? (showing != null ? (showing.amount ?? 1) : 0)
        const item = purchase.shown?.get(key) ?? earlier?.item
        bought.current.set(key, { at, atLeast: before + quantity, ...(item ? { item } : {}) })
        for (const kind of kindsOf(item)) {
          slowestRef.current.delete(kind)
          answeredAtRef.current.delete(kind)
          kindGenRef.current.set(kind, (kindGenRef.current.get(kind) ?? 0) + 1)
        }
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

  // After coming back to the tab (a purchase in another tab, say): both kinds, 3 s after, then twice as long each time, up
  // to 30 s. Without a reader by kind, awaited purchases are read this way too.
  useEffect(() => {
    if (!open) return
    let wait = FIRST_READ_MS
    let timer: ReturnType<typeof setTimeout> | undefined
    const byKind = rereadKindRef.current != null
    const waiting = (): boolean => {
      const now = Date.now()
      for (const [key, { at }] of bought.current) if (now - at >= BOUGHT_FOR_MS) bought.current.delete(key)
      return (!byKind && bought.current.size > 0) || now < returnedUntil.current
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

  // While a purchase is awaited and the Backpack is open: one loop for each kind bought, however many purchases, on the
  // steps of AWAITED_STEPS from the newest purchase of that kind, each read asked a step after the last one answered (one
  // asked before a restart included). A loop ends when nothing of its kind is awaited any more (listed, or past ten
  // minutes); a purchase heard starts it again.
  useEffect(() => {
    if (!open || rereadKindRef.current == null) return
    let stopped = false
    const timers = new Map<BoughtKind, ReturnType<typeof setTimeout>>()
    const newest = (kind: BoughtKind): number | null => {
      const now = Date.now()
      let at: number | null = null
      for (const [key, awaited] of bought.current) {
        if (now - awaited.at >= BOUGHT_FOR_MS) bought.current.delete(key)
        else if (kindsOf(awaited.item).includes(kind)) at = Math.max(at ?? awaited.at, awaited.at)
      }
      return at
    }
    for (const kind of KINDS) {
      // `again`: the last attempt read nothing (another read under way), so wait a whole step, not from the last answer.
      const next = (again = false): void => {
        if (stopped) return
        const since = newest(kind)
        if (since == null) {
          slowestRef.current.delete(kind)
          return
        }
        const pending = kindReadRef.current.get(kind)
        if (pending != null) {
          void pending.then(() => next())
          return
        }
        const step = Math.max(awaitedStep(Date.now() - since), slowestRef.current.get(kind) ?? 0)
        const wait = AWAITED_STEPS[step].every
        const answeredAt = answeredAtRef.current.get(kind)
        const delay = again || answeredAt == null ? wait : Math.max(0, Math.min(wait, answeredAt + wait - Date.now()))
        timers.set(kind, setTimeout(() => {
          if (stopped) return
          if (newest(kind) == null) {
            slowestRef.current.delete(kind)
            return
          }
          const read = rereadKindRef.current?.(kind)
          if (read == null) return next(true)
          const epoch = accountEpoch.current
          const generation = kindGenRef.current.get(kind) ?? 0
          const asked: Promise<boolean> = read.then((ok) => {
            if (epoch !== accountEpoch.current) return ok
            if (kindReadRef.current.get(kind) === asked) kindReadRef.current.delete(kind)
            if (generation !== (kindGenRef.current.get(kind) ?? 0)) return ok
            if (!ok) slowestRef.current.set(kind, Math.min(step + 1, AWAITED_STEPS.length - 1))
            answeredAtRef.current.set(kind, Date.now())
            return ok
          })
          kindReadRef.current.set(kind, asked)
          void asked.then(() => next())
        }, delay))
      }
      next()
    }
    return () => {
      stopped = true
      for (const timer of timers.values()) clearTimeout(timer)
    }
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
