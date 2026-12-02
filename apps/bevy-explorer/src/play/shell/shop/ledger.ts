// The shell's record of in-world purchases, per buyer, in this browser's storage: each operation's state,
// a copy of its checkout progress, what its dialog shows, and its own cart and checkout (the web Shop's
// cart store, under the operation's own prefix, apart from the web Shop's cart). A purchase handed off to
// the wallet or the relay outlives the dialog, the app frame and the page: a reload restores it and
// watches it to its end (./purchase), and its state answers shop.status for as long as it is kept.
//
// Writes are observable: the web Shop's cart store swallows a failed write, so every write here goes
// through a wrapper that remembers which operation it failed for, and `saved` reads an operation back
// from storage. The purchase requires both before it lets anything reach the wallet or the relay.
//
// Each operation's record is a key of its own, written only by the tab that holds the operation's lock
// (./purchase): tabs running different purchases never write the same key, so neither can undo the
// other's checkpoint. A buyer's operations are found by their keys' prefix. A purchase paid in MANA is
// kept under a prefix of its own: a build that doesn't know MANA (an older one, after a rollback or in a
// tab left open) never finds it, so it never reads it as a Credits purchase and never ends it.

import { CART_KEY_PREFIX, CHECKOUT_KEY_PREFIX, createCartStore, type CartStorage, type CartStore } from '@ui/shop/cart/store'
import type { GroupProgress, GroupStatus } from '@shop/model/purchase'
import { MAX_PURCHASE_UNITS, OPERATION_STATES, parseLines, TERMINAL_STATES, type ShopLine, type ShopOperationState } from '@dcl/one-ui/apps/shop/shopProtocol'
import { isManaAttempt, type ManaAttemptRecord } from './manaPurchase'
import { isSplitSale, type SplitSale } from '@ui/shop/checkout/purchase/splitEvidence'

/** What the buyer is told when a write the purchase depends on was refused: nothing goes without its record. */
export const STORAGE_REFUSED = "This browser can't keep a record of the purchase right now (its storage is full or blocked), so nothing was bought."

/** What a purchase's dialog shows of one item it buys (one per unit: two of an item are two). */
export interface PurchaseDisplay {
  name: string
  creator: string
  rarity: string
  thumbnail?: string
  category?: string
  credits: number
  /** The item's identity (its cart line), shared by its units. */
  key?: string
}

export interface OperationRecord {
  id: string
  /** Lowercase; null while signed out (never stored). */
  buyer: string | null
  /** What it buys: the items of one checkout group (one transaction, one credit). */
  items: ShopLine[]
  /** Bought from the app's cart. */
  cart?: true
  state: ShopOperationState
  next?: 'backpack'
  txHash?: string | null
  /** The chain it settles on, kept before anything is reserved: a known hash is read there. */
  chainId?: number
  /** The checkout group's progress as the executor last wrote it, kept apart from the checkout itself. */
  progress?: GroupProgress
  /** One per unit it buys, in order. */
  displays?: PurchaseDisplay[]
  /** Paid in MANA: how far its sale got on each way it was sent (./manaPurchase). A Credits purchase has none. */
  mana?: ManaAttemptRecord
  /**
   * Paid with Credits and MANA together: its sale's terms, kept before it was signed (./splitEvidence). Only an execution
   * carrying exactly these counts as this purchase, live or after a reload.
   */
  split?: SplitSale
  /**
   * Paid by its Credits alone: its group's useCredits as built (and the bytes it sent), kept before it was signed. Only an
   * execution carrying exactly these terms counts as this purchase: a successful receipt for the hash it was answered, its
   * checkout's confirmed step or its credit's SETTLED aren't enough on their own. Such a record lives apart from the Credits
   * records (`record:kept-v1`): a build that doesn't read the terms would take those for the purchase.
   */
  sale?: SplitSale
  /**
   * A Credits part whose credit the node lists as spent, in a transaction this page reads but can't read as its call (a
   * bundle through an EntryPoint, a smart wallet's call to itself): not known bought, so its items stay in the cart and it
   * says so; never sent again, and its credit never given back. Bought only by evidence of its own terms.
   */
  unverified?: true
  /**
   * A part of a cart paid with Credits and MANA together: its plan and its place in it (CartSplitRecord). Such a part never
   * says `cart`: it leaves the cart by its receipt, once bought.
   */
  cartSplit?: { planId: string; part: number }
  /** When it was first recorded bought (succeeded), for the cart's receipt. */
  boughtAt?: number
  createdAt: number
  updatedAt: number
}

const NS = 'dcl-inworld-shop'
const recordPrefix = (buyer: string): string => `${NS}:record:v1:${buyer}:`
const recordKey = (buyer: string, id: string): string => recordPrefix(buyer) + id
const manaPrefix = (buyer: string): string => `${NS}:record:mana-v1:${buyer}:`
const manaKey = (buyer: string, id: string): string => manaPrefix(buyer) + id
/** A purchase paid with Credits and MANA together lives apart too: a build that doesn't know splits never reads it. */
const splitPrefix = (buyer: string): string => `${NS}:record:split-v1:${buyer}:`
const splitKey = (buyer: string, id: string): string => splitPrefix(buyer) + id
/**
 * A Credits purchase kept with its call lives apart as well: a build that doesn't find a purchase out by its own execution
 * never reads it (it would take its checkout's confirmed step for the purchase).
 */
const keptPrefix = (buyer: string): string => `${NS}:record:kept-v1:${buyer}:`
const keptKey = (buyer: string, id: string): string => keptPrefix(buyer) + id
/** The key a record belongs under, by how it pays, and the keys it must not be left under. */
const keysOf = (record: OperationRecord & { buyer: string }): { key: string; others: string[] } => {
  const all = { mana: manaKey(record.buyer, record.id), split: splitKey(record.buyer, record.id), kept: keptKey(record.buyer, record.id), credits: recordKey(record.buyer, record.id) }
  const kind = record.mana ? 'mana' : record.split ? 'split' : record.sale ? 'kept' : 'credits'
  return { key: all[kind], others: Object.entries(all).filter(([k]) => k !== kind).map(([, v]) => v) }
}
/**
 * A cart paid with Credits and MANA together keeps a plan of its own beside its parts' records (one operation each): what
 * the buyer confirmed and how far each part got. A build that doesn't know such plans never reads one.
 */
const planPrefix = (buyer: string): string => `${NS}:record:cart-split-v1:${buyer}:`
const planKey = (buyer: string, planId: string): string => planPrefix(buyer) + planId
/**
 * The cart's word for one part of such a plan, each kind under a key of its own, written once and never rewritten: any tab
 * answering the HUD writes them, while only the tab running the plan writes the plan, so none undoes another. `applied`
 * (the HUD took the part out on its durable marker) outranks `manual` (the buyer settled it by hand), whichever was written
 * first.
 */
const appliedKey = (buyer: string, opId: string): string => `${NS}:record:cart-applied-v1:${buyer}:${opId}`
const manualKey = (buyer: string, opId: string): string => `${NS}:record:cart-manual-v1:${buyer}:${opId}`
/**
 * A part of such a plan, bought: what it bought and when it was recorded so, written once by the page that saw it bought.
 * It lives apart from the operations' records, under a prefix no build before plans prunes, so the cart's receipt is said,
 * and answered, even after such a build dropped the operation's own record.
 */
const receiptKey = (buyer: string, opId: string): string => `${NS}:record:cart-receipt-v1:${buyer}:${opId}`
const receiptPrefix = (buyer: string): string => `${NS}:record:cart-receipt-v1:${buyer}:`
const opPrefix = (id: string): string => `${NS}:operation:v1:${id}:`
/** Each ledger probes its own key, so two tabs probing at once don't answer for each other. */
const probeKey = (): string => `${NS}:probe:${Math.random().toString(36).slice(2)}`
/** Operations kept per buyer; the oldest settled ones go first. */
const KEEP = 20

// What storage hands back is checked whole (another version of this page, or anything on the origin,
// may have written it): a record that doesn't match is skipped, never half-trusted.
const GROUP_STATUSES: readonly GroupStatus[] = ['idle', 'authorizing', 'submitted', 'pending', 'confirmed', 'failed', 'expired']
const HASH = /^0x[0-9a-fA-F]{64}$/
const MAX_DISPLAYS = MAX_PURCHASE_UNITS

const isObject = (v: unknown): v is Record<string, unknown> => v != null && typeof v === 'object' && !Array.isArray(v)
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string')
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
const isChain = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const isHash = (v: unknown): boolean => v === null || (typeof v === 'string' && HASH.test(v))

function isProgress(v: unknown): v is GroupProgress {
  if (!isObject(v) || !isObject(v.key)) return false
  const { key, failure } = v
  return (
    typeof v.keyId === 'string' &&
    (key.method === 'credits' || key.method === 'mana') &&
    isChain(key.chainId) &&
    typeof key.contract === 'string' &&
    isObject(key.call) &&
    typeof key.call.kind === 'string' &&
    isStrings(v.lineIds) &&
    GROUP_STATUSES.includes(v.status as GroupStatus) &&
    isStrings(v.creditIds) &&
    isHash(v.txHash) &&
    (failure === null || (isObject(failure) && typeof failure.kind === 'string' && typeof failure.message === 'string')) &&
    isTime(v.updatedAt) &&
    typeof v.attempts === 'number'
  )
}

function isDisplay(v: unknown): boolean {
  return (
    isObject(v) &&
    typeof v.name === 'string' &&
    typeof v.creator === 'string' &&
    typeof v.rarity === 'string' &&
    typeof v.credits === 'number' &&
    (v.thumbnail === undefined || typeof v.thumbnail === 'string') &&
    (v.category === undefined || typeof v.category === 'string') &&
    (v.key === undefined || typeof v.key === 'string')
  )
}

/**
 * A record written in the one-item shape (an `item` and its `display`, before purchases bought several),
 * in today's: one line of one unit, and one display. Anything else is left as it is, to be checked whole.
 */
function upgrade(v: unknown): unknown {
  if (!isObject(v) || !('item' in v) || 'items' in v) return v
  const { item, display, ...rest } = v
  return { ...rest, items: isObject(item) ? [{ ...item, quantity: 1 }] : item, ...(display !== undefined ? { displays: [display] } : {}) }
}

/** A stored operation of `buyer`'s, every field the shape this page writes. */
function isRecord(v: unknown, buyer: string): v is OperationRecord {
  if (!isObject(v)) return false
  // The lines as this page writes them: lowercase contracts, as parseLines gives them back.
  const lines = parseLines(v.items)
  return (
    typeof v.id === 'string' &&
    /^[0-9a-f-]{8,64}$/.test(v.id) &&
    v.buyer === buyer &&
    lines !== null &&
    lines.every((l, i) => (v.items as ShopLine[])[i].contract === l.contract) &&
    (v.cart === undefined || v.cart === true) &&
    OPERATION_STATES.includes(v.state as ShopOperationState) &&
    (v.next === undefined || v.next === 'backpack') &&
    (v.txHash === undefined || isHash(v.txHash)) &&
    (v.chainId === undefined || isChain(v.chainId)) &&
    (v.progress === undefined || isProgress(v.progress)) &&
    (v.displays === undefined || (Array.isArray(v.displays) && v.displays.length <= MAX_DISPLAYS && v.displays.every(isDisplay))) &&
    (v.mana === undefined || isManaAttempt(v.mana)) &&
    (v.split === undefined || isSplitSale(v.split)) &&
    (v.sale === undefined || isSplitSale(v.sale)) &&
    (v.unverified === undefined || v.unverified === true) &&
    (v.cartSplit === undefined ||
      (isObject(v.cartSplit) && typeof v.cartSplit.planId === 'string' && /^[0-9a-f-]{36}$/.test(v.cartSplit.planId) && Number.isSafeInteger(v.cartSplit.part) && (v.cartSplit.part as number) >= 0 && v.cart === undefined)) &&
    (v.boughtAt === undefined || isTime(v.boughtAt)) &&
    isTime(v.createdAt) &&
    isTime(v.updatedAt)
  )
}

/** How a part of a cart paid with Credits and MANA together pays: the one line paid by both, Credits alone, or MANA alone. */
export type CartSplitPartKind = 'split' | 'credits' | 'mana'

/**
 * How far a part of the plan got, each written and read back before the step it guards. `approving`: the split part's exact
 * MANA approval may have been asked for. `authorizing`: its credit's request may have been posted (`request`). `authorized`:
 * the node's credit for it is kept (`credit`). `handedOff`: its sale may have gone. `bought`: its own execution says so.
 * `authUnknown`: a request may have reserved a credit and no answer was read. `failed` and `cancelled`: nothing of it is
 * on its way.
 */
export type CartSplitPartState = 'planned' | 'approving' | 'authorizing' | 'authorized' | 'handedOff' | 'bought' | 'authUnknown' | 'failed' | 'cancelled'

export const CART_SPLIT_PART_STATES: readonly CartSplitPartState[] = ['planned', 'approving', 'authorizing', 'authorized', 'handedOff', 'bought', 'authUnknown', 'failed', 'cancelled']

export interface CartSplitPart {
  kind: CartSplitPartKind
  /** The operation that runs it (its own record, lock and watch). */
  opId: string
  /** The split and Credits parts' authorization id (a UUID): the same request posted again replays the same credit. */
  operationId?: string
  items: ShopLine[]
  /** The part's terms as the buyer confirmed them: reviewed again before it starts, it must read the same. */
  terms: string
  state: CartSplitPartState
  /** The authorization request last handed to the node for it, as it went: what reproduces it. */
  request?: { body: unknown; session?: unknown }
  /** When `authorizing` was written. */
  dispatchedAt?: number
  /** The credit the node issued for it, kept before anything was signed. */
  credit?: { id: string; expiresAt: number }
}

/**
 * A part as it stands, from its plan, its operation's own record and the cart's word for it: `bought` once its operation
 * succeeded (`boughtAt`, when it was recorded so); `cartAck`, the cart's word that its items left it (`applied` on the
 * HUD's durable marker, `manual` when the buyer settled it from the cart by hand).
 */
export interface CartSplitPartView {
  part: CartSplitPart
  state: CartSplitPartState
  boughtAt?: number
  cartAck: 'applied' | 'manual' | null
  /** Its operation's record as read with it, or null where it has none. */
  op: OperationRecord | null
}

export interface CartSplitRecord {
  v: 1
  planId: string
  buyer: string
  /** What the buyer confirmed: whole credits, and MANA in wei (a decimal string). */
  credits: number
  manaWei: string
  /** In the order they run: the split part first, then the Credits parts, then the MANA ones. */
  parts: CartSplitPart[]
  /**
   * Closed to spending, for good: no part of it signs, sends or resumes anything any more. `replaced`: the buyer started a
   * new purchase over what it left (`by`, the new plan); `notSent`: its runner went before any part started; `stopped`: its
   * runner went with some parts over and the rest never started (each part keeps its own outcome).
   */
  closed?: { at: number; reason: 'replaced' | 'notSent' | 'stopped'; by?: string }
  createdAt: number
  updatedAt: number
}

const isLines = (v: unknown): v is ShopLine[] => {
  const lines = parseLines(v)
  return lines !== null && lines.length > 0 && lines.every((l, i) => (v as ShopLine[])[i].contract === l.contract)
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const OP_ID = /^[0-9a-f-]{8,64}$/

function isPlanPart(v: unknown): v is CartSplitPart {
  if (!isObject(v)) return false
  const { credit, request } = v
  return (
    (v.kind === 'split' || v.kind === 'credits' || v.kind === 'mana') &&
    typeof v.opId === 'string' &&
    OP_ID.test(v.opId) &&
    (v.kind === 'mana' ? v.operationId === undefined : typeof v.operationId === 'string' && UUID.test(v.operationId)) &&
    isLines(v.items) &&
    typeof v.terms === 'string' &&
    CART_SPLIT_PART_STATES.includes(v.state as CartSplitPartState) &&
    (request === undefined || (isObject(request) && isObject(request.body) && (request.session === undefined || isObject(request.session)))) &&
    (v.dispatchedAt === undefined || isTime(v.dispatchedAt)) &&
    (credit === undefined || (isObject(credit) && typeof credit.id === 'string' && credit.id.length > 0 && isTime(credit.expiresAt)))
  )
}

/** A stored plan of `buyer`'s, every field the shape this page writes. */
export function isCartSplitRecord(v: unknown, buyer: string): v is CartSplitRecord {
  if (!isObject(v)) return false
  const { closed } = v
  return (
    v.v === 1 &&
    typeof v.planId === 'string' &&
    UUID.test(v.planId) &&
    v.buyer === buyer &&
    typeof v.credits === 'number' &&
    Number.isSafeInteger(v.credits) &&
    v.credits >= 0 &&
    typeof v.manaWei === 'string' &&
    /^(0|[1-9][0-9]*)$/.test(v.manaWei) &&
    Array.isArray(v.parts) &&
    v.parts.length > 0 &&
    v.parts.every(isPlanPart) &&
    new Set((v.parts as CartSplitPart[]).map((p) => p.opId)).size === v.parts.length &&
    (closed === undefined || (isObject(closed) && isTime(closed.at) && (closed.reason === 'replaced' || closed.reason === 'notSent' || closed.reason === 'stopped') && (closed.by === undefined || (typeof closed.by === 'string' && UUID.test(closed.by))))) &&
    isTime(v.createdAt) &&
    isTime(v.updatedAt)
  )
}

/** A part bought, as kept apart from its operation (receiptKey): its operation, plan and place, its lines, and when. */
export interface CartSplitReceipt {
  v: 1
  operation: string
  planId: string
  part: number
  items: ShopLine[]
  boughtAt: number
}

export function isCartSplitReceipt(v: unknown): v is CartSplitReceipt {
  return (
    isObject(v) &&
    v.v === 1 &&
    typeof v.operation === 'string' &&
    OP_ID.test(v.operation) &&
    typeof v.planId === 'string' &&
    UUID.test(v.planId) &&
    Number.isSafeInteger(v.part) &&
    (v.part as number) >= 0 &&
    isLines(v.items) &&
    isTime(v.boughtAt) &&
    (v.boughtAt as number) > 0
  )
}

/**
 * A part as it stands (CartSplitPartView). Its operation's end outranks the plan's last word: bought once it succeeded;
 * failed or cancelled once it ended so, unless a credit may have been reserved for it with no answer read (`authorizing`,
 * `authUnknown`), which stays unknown whatever became of the sale (it never went: nothing was signed for it).
 */
export function partView(part: CartSplitPart, op: OperationRecord | null, cartAck: 'applied' | 'manual' | null, receipt: CartSplitReceipt | null = null): CartSplitPartView {
  // Bought, by the receipt kept apart (which outlives the operation's record) or by the operation itself.
  if (receipt) return { part, state: 'bought', boughtAt: receipt.boughtAt, cartAck, op }
  if (op?.state === 'succeeded') return { part, state: 'bought', boughtAt: op.boughtAt ?? op.updatedAt, cartAck, op }
  if (op && (op.state === 'failed' || op.state === 'cancelled')) {
    const state: CartSplitPartState =
      part.state === 'authorizing' || part.state === 'authUnknown' ? 'authUnknown' : part.state === 'planned' || part.state === 'approving' ? 'cancelled' : part.state === 'bought' ? 'bought' : 'failed'
    return { part, state, cartAck, op }
  }
  return { part, state: part.state, cartAck, op }
}

/** Whether a part is over: nothing of it on its way, nothing left to learn of it, and its cart's word kept if bought. */
export const partOver = (v: CartSplitPartView): boolean => (v.state === 'bought' ? v.cartAck !== null : v.state === 'failed' || v.state === 'cancelled')

/** Whether a part was bought and the cart hasn't said yet that its items left it. */
export const cartOwed = (v: CartSplitPartView): boolean => v.state === 'bought' && v.cartAck === null

/** Whether a plan is over: every part of it is. */
export const planOver = (views: CartSplitPartView[]): boolean => views.every(partOver)

/** How long a plan closed with a part still unknown is kept for what it shows, once nothing is owed to the cart. */
const CLOSED_KEEP_MS = 30 * 24 * 60 * 60_000

export interface Ledger {
  load(buyer: string): OperationRecord[]
  /** Writes the record; false when it didn't stick. */
  save(record: OperationRecord): boolean
  /** The record as storage holds it now, read back. */
  saved(buyer: string, id: string): OperationRecord | null
  /** Whether this browser takes a write at all right now. */
  writable(): boolean
  /** Whether any write for this operation failed. */
  failed(id: string): boolean
  /** The operation's own cart and checkout, persisted with it. */
  storeFor(record: Pick<OperationRecord, 'id' | 'buyer'>): CartStore
  /**
   * `buyer`'s plans of carts paid with Credits and MANA together, oldest first, each with its parts as they stand now, read
   * whole from storage: `ok: false` when anything of them couldn't be read (a plan, a part's record, its receipt or the
   * cart's word for it, present but unreadable, or storage itself). Nothing that spends goes on such an answer.
   */
  planState(buyer: string): { ok: true; plans: { plan: CartSplitRecord; views: CartSplitPartView[] }[] } | { ok: false }
  /** `buyer`'s plans, oldest first (planState's, or none when it couldn't be read). */
  plans(buyer: string): CartSplitRecord[]
  /** One plan as storage holds it now, read back; null when it is gone or couldn't be read. */
  plan(buyer: string, planId: string): CartSplitRecord | null
  /** Writes a plan and reads it back; false unless storage holds exactly it. */
  savePlan(record: CartSplitRecord): boolean
  /** Each part of a plan as it stands now: the plan, each part's operation, its receipt and the cart's word for it (partView). */
  view(plan: CartSplitRecord): CartSplitPartView[]
  /** The cart's word for one part, as storage holds it now: `applied` wherever it was written, else `manual`, else none. */
  cartAck(buyer: string, opId: string): 'applied' | 'manual' | null
  /** Keeps the cart's word for one part under its own key, written once, and reads it back. False when it didn't stick. */
  saveCartAck(buyer: string, opId: string, ack: 'applied' | 'manual'): boolean
  /** Keeps a bought part's receipt once (never rewritten: its first `boughtAt` stands) and reads it back. */
  saveReceipt(buyer: string, receipt: CartSplitReceipt): boolean
  /** One part's receipt, or null. */
  receipt(buyer: string, opId: string): CartSplitReceipt | null
  /** Every receipt `buyer` has, oldest first. */
  receipts(buyer: string): CartSplitReceipt[]
}

export function createLedger(storage: () => Storage | null): Ledger {
  const failures = new Set<string>()
  const PROBE = probeKey()
  /**
   * The record under `key`, if it is `buyer`'s operation `id` in the shape this page writes, and under the prefix its
   * payment belongs to (a MANA purchase only under its own).
   */
  const parse = (s: Storage, key: string, buyer: string, id: string): OperationRecord | null => {
    try {
      const raw = s.getItem(key)
      const v = raw ? upgrade(JSON.parse(raw) as unknown) : null
      if (!isRecord(v, buyer) || v.id !== id) return null
      // Under the prefix its payment belongs to only: MANA under MANA's, a split under the split's, a Credits purchase kept with
      // its call under the kept one, else the Credits one.
      const prefix = v.mana !== undefined ? manaPrefix(buyer) : v.split !== undefined ? splitPrefix(buyer) : v.sale !== undefined ? keptPrefix(buyer) : recordPrefix(buyer)
      return key.startsWith(prefix) ? v : null
    } catch {
      return null
    }
  }
  /**
   * Operation `id` of `buyer`'s. Its record moves between the two prefixes when its payment changes, and a key left
   * behind may still be there (written by another build, or its removal threw). A MANA record with a send that went is
   * the purchase, whatever the other says: nothing else may end a sale that may have left. Otherwise the one written
   * last is it, and on the same instant, the MANA one.
   */
  const pick = (s: Storage, buyer: string, id: string): OperationRecord | null => {
    const mana = parse(s, manaKey(buyer, id), buyer, id)
    // A split's record holds its sale's terms from before it was signed: it is the purchase, whatever a Credits copy says.
    const split = parse(s, splitKey(buyer, id), buyer, id)
    if (split) return split
    // So does a Credits purchase kept with its call: a plain Credits copy beside it is older, or another build's.
    const kept = parse(s, keptKey(buyer, id), buyer, id)
    if (kept) return kept
    const credits = parse(s, recordKey(buyer, id), buyer, id)
    if (!mana || !credits) return mana ?? credits
    if (mana.mana?.sends.some((x) => x.stage === 'dispatched')) return mana
    return credits.updatedAt > mana.updatedAt ? credits : mana
  }
  /** `buyer`'s operations, oldest first. */
  const read = (buyer: string): OperationRecord[] => {
    try {
      const s = storage()
      if (!s) return []
      const ids = new Set<string>()
      for (let i = 0; i < s.length; i++) {
        const key = s.key(i)
        for (const prefix of [recordPrefix(buyer), manaPrefix(buyer), splitPrefix(buyer), keptPrefix(buyer)]) if (key?.startsWith(prefix)) ids.add(key.slice(prefix.length))
      }
      return [...ids]
        .map((id) => pick(s, buyer, id))
        .filter((r): r is OperationRecord => r !== null)
        .sort((a, b) => a.createdAt - b.createdAt)
    } catch {
      return []
    }
  }
  /** Thrown where something of a plan is present in storage but unreadable: the answer is `ok: false`, never a guess. */
  class Unreadable extends Error {}
  const strictPlan = (s: Storage, buyer: string, planId: string): CartSplitRecord | null => {
    const raw = s.getItem(planKey(buyer, planId))
    if (raw === null) return null
    let v: unknown
    try {
      v = JSON.parse(raw)
    } catch {
      throw new Unreadable(planId)
    }
    if (!isCartSplitRecord(v, buyer) || v.planId !== planId) throw new Unreadable(planId)
    return v
  }
  const strictReceipt = (s: Storage, buyer: string, opId: string): CartSplitReceipt | null => {
    const raw = s.getItem(receiptKey(buyer, opId))
    if (raw === null) return null
    let v: unknown
    try {
      v = JSON.parse(raw)
    } catch {
      throw new Unreadable(opId)
    }
    if (!isCartSplitReceipt(v) || v.operation !== opId) throw new Unreadable(opId)
    return v
  }
  const strictAck = (s: Storage, buyer: string, opId: string): 'applied' | 'manual' | null => {
    const applied = s.getItem(appliedKey(buyer, opId))
    const manual = s.getItem(manualKey(buyer, opId))
    if ((applied !== null && applied !== '1') || (manual !== null && manual !== '1')) throw new Unreadable(opId)
    return applied !== null ? 'applied' : manual !== null ? 'manual' : null
  }
  /** An operation's record, or null where it has none; one present under any of its keys but unreadable throws. */
  const strictOp = (s: Storage, buyer: string, id: string): OperationRecord | null => {
    const op = pick(s, buyer, id)
    if (op) return op
    for (const key of [recordKey(buyer, id), manaKey(buyer, id), splitKey(buyer, id), keptKey(buyer, id)]) if (s.getItem(key) !== null) throw new Unreadable(id)
    return null
  }
  /** Each part of a plan as it stands now, read whole (strict reads throw). */
  const viewOf = (s: Storage, plan: CartSplitRecord): CartSplitPartView[] =>
    plan.parts.map((part) => partView(part, strictOp(s, plan.buyer, part.opId), strictAck(s, plan.buyer, part.opId), strictReceipt(s, plan.buyer, part.opId)))
  /** `buyer`'s plans with their parts, oldest first, read whole; throws on anything unreadable. */
  const readState = (s: Storage, buyer: string): { plan: CartSplitRecord; views: CartSplitPartView[] }[] => {
    const prefix = planPrefix(buyer)
    const ids: string[] = []
    for (let i = 0; i < s.length; i++) {
      const key = s.key(i)
      if (key?.startsWith(prefix)) ids.push(key.slice(prefix.length))
    }
    return ids
      .map((id) => strictPlan(s, buyer, id))
      .filter((p): p is CartSplitRecord => p !== null)
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((plan) => ({ plan, views: viewOf(s, plan) }))
  }
  /**
   * The parts' operations a plan still needs (a plan not over, or one with a cart obligation open): never pruned, as the
   * plan is followed and the cart answered through them. Null when the plans couldn't be read: then nothing is pruned.
   */
  const needed = (s: Storage, buyer: string): Set<string> | null => {
    try {
      const ids = new Set<string>()
      for (const { plan, views } of readState(s, buyer)) if (!planOver(views)) for (const part of plan.parts) ids.add(part.opId)
      return ids
    } catch {
      return null
    }
  }
  const forget = (s: Storage, record: OperationRecord): void => {
    const p = opPrefix(record.id)
    for (const key of [CART_KEY_PREFIX + record.buyer, CHECKOUT_KEY_PREFIX + record.buyer]) s.removeItem(p + key)
    if (record.buyer) {
      s.removeItem(recordKey(record.buyer, record.id))
      s.removeItem(manaKey(record.buyer, record.id))
      s.removeItem(splitKey(record.buyer, record.id))
      s.removeItem(keptKey(record.buyer, record.id))
    }
  }
  /** The operation's prefix over storage, remembering a write that throws (the cart store hides it). */
  const watched = (s: Storage, id: string): CartStorage => {
    const prefix = opPrefix(id)
    return {
      getItem: (key) => s.getItem(prefix + key),
      setItem: (key, value) => {
        try {
          s.setItem(prefix + key, value)
        } catch (e) {
          failures.add(id)
          throw e
        }
      },
      removeItem: (key) => {
        try {
          s.removeItem(prefix + key)
        } catch (e) {
          failures.add(id)
          throw e
        }
      }
    }
  }
  return {
    load: read,
    save(record) {
      if (!record.buyer) return false
      const s = storage()
      if (!s) {
        failures.add(record.id)
        return false
      }
      const { key, others } = keysOf(record as OperationRecord & { buyer: string })
      try {
        s.setItem(key, JSON.stringify(record))
      } catch (e) {
        failures.add(record.id)
        console.warn('[shell/shop] could not keep the purchase record', e)
        return false
      }
      // Under the other prefixes it is gone, or this write didn't stick: a copy left there could be read as the purchase
      // (by a build that doesn't know MANA, splits or kept calls, the Credits one), so the purchase goes no further until it is gone.
      for (const left of others) {
        try {
          s.removeItem(left)
        } catch {
          // Checked below.
        }
      }
      try {
        if (others.some((left) => s.getItem(left) !== null)) throw new Error('A copy of the record under another key is still there')
      } catch (e) {
        failures.add(record.id)
        console.warn('[shell/shop] could not keep the purchase record', e)
        return false
      }
      // Settled operations beyond KEEP go, oldest first; an unsettled one, or this one, is never dropped.
      try {
        const list = read(record.buyer)
        // A part of a plan still followed (or still owed the cart's word) stays, settled or not.
        const kept = needed(s, record.buyer)
        // The plans couldn't be read: nothing is pruned rather than a part a plan still needs.
        if (!kept) return true
        const settled = list.filter((r) => r.id !== record.id && TERMINAL_STATES.includes(r.state) && !kept.has(r.id)).sort((a, b) => a.updatedAt - b.updatedAt)
        for (let count = list.length; count > KEEP && settled.length > 0; count--) forget(s, settled.shift()!)
      } catch {
        // A record left over is no harm.
      }
      return true
    },
    saved(buyer, id) {
      const s = storage()
      return s ? pick(s, buyer, id) : null
    },
    writable() {
      const s = storage()
      if (!s) return false
      try {
        s.setItem(PROBE, '1')
        const ok = s.getItem(PROBE) === '1'
        s.removeItem(PROBE)
        return ok
      } catch {
        return false
      }
    },
    failed: (id) => failures.has(id),
    storeFor(record) {
      const s = storage()
      const store = createCartStore({
        storage: () => {
          if (s) return watched(s, record.id)
          failures.add(record.id)
          return null
        }
      })
      store.scopeTo(record.buyer)
      return store
    },
    view(plan) {
      try {
        const s = storage()
        if (s) return viewOf(s, plan)
      } catch {
        // Shown as the plan says, below.
      }
      return plan.parts.map((part) => partView(part, null, null))
    },
    cartAck(buyer, opId) {
      try {
        const s = storage()
        return s ? strictAck(s, buyer, opId) : null
      } catch {
        return null
      }
    },
    saveCartAck(buyer, opId, ack) {
      const s = storage()
      if (!s) return false
      const key = ack === 'applied' ? appliedKey(buyer, opId) : manualKey(buyer, opId)
      try {
        if (s.getItem(key) !== '1') s.setItem(key, '1')
        return s.getItem(key) === '1'
      } catch {
        return false
      }
    },
    saveReceipt(buyer, receipt) {
      const s = storage()
      if (!s || !isCartSplitReceipt(receipt)) return false
      try {
        const was = strictReceipt(s, buyer, receipt.operation)
        if (was) return was.planId === receipt.planId && was.part === receipt.part
        const raw = JSON.stringify(receipt)
        s.setItem(receiptKey(buyer, receipt.operation), raw)
        return s.getItem(receiptKey(buyer, receipt.operation)) === raw
      } catch {
        return false
      }
    },
    receipt(buyer, opId) {
      try {
        const s = storage()
        return s ? strictReceipt(s, buyer, opId) : null
      } catch {
        return null
      }
    },
    receipts(buyer) {
      try {
        const s = storage()
        if (!s) return []
        const prefix = receiptPrefix(buyer)
        const found: CartSplitReceipt[] = []
        for (let i = 0; i < s.length; i++) {
          const key = s.key(i)
          if (!key?.startsWith(prefix)) continue
          try {
            const r = strictReceipt(s, buyer, key.slice(prefix.length))
            if (r) found.push(r)
          } catch {
            // An unreadable receipt is said by no one; its plan reads as unreadable too, so nothing spends over it.
          }
        }
        return found.sort((a, b) => a.boughtAt - b.boughtAt)
      } catch {
        return []
      }
    },
    planState(buyer) {
      try {
        const s = storage()
        if (!s) return { ok: false }
        return { ok: true, plans: readState(s, buyer) }
      } catch {
        return { ok: false }
      }
    },
    plans(buyer) {
      try {
        const s = storage()
        return s ? readState(s, buyer).map((p) => p.plan) : []
      } catch {
        return []
      }
    },
    plan(buyer, planId) {
      try {
        const s = storage()
        return s ? strictPlan(s, buyer, planId) : null
      } catch {
        return null
      }
    },
    savePlan(record) {
      const s = storage()
      if (!s || !isCartSplitRecord(record, record.buyer)) return false
      const raw = JSON.stringify(record)
      try {
        s.setItem(planKey(record.buyer, record.planId), raw)
        if (s.getItem(planKey(record.buyer, record.planId)) !== raw) return false
      } catch (e) {
        console.warn('[shell/shop] could not keep the purchase plan', e)
        return false
      }
      // Plans that are over go once their parts may (KEEP), oldest first, with their receipts and the cart's words for them; a
      // closed one with a part still unknown goes after CLOSED_KEEP_MS with nothing owed to the cart. One not over, and this
      // one, are never dropped; nothing is, when the plans couldn't be read.
      try {
        const now = Date.now()
        const old = readState(s, record.buyer).filter(
          ({ plan, views }) => plan.planId !== record.planId && (planOver(views) || (plan.closed !== undefined && !views.some(cartOwed) && now - plan.updatedAt > CLOSED_KEEP_MS))
        )
        for (let count = old.length; count > KEEP; count--) {
          const { plan } = old.shift()!
          s.removeItem(planKey(record.buyer, plan.planId))
          for (const part of plan.parts) for (const key of [receiptKey(record.buyer, part.opId), appliedKey(record.buyer, part.opId), manualKey(record.buyer, part.opId)]) s.removeItem(key)
        }
      } catch {
        // A plan left over is no harm.
      }
      return true
    }
  }
}
