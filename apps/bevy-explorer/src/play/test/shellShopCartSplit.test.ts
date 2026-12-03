// A cart paid with Credits and MANA together in the in-world Shop (behind `dapps-shop-credits-mana-cart-split`): the plan
// (shell/shop/ledger CartSplitRecord), its parts run in order (split, Credits, MANA) on the web Shop's real rails, each
// credit asked for under the plan's id for it, and each bought part delivered with its cart receipt. The Shop server, the
// chain, the relay and the wallet are the checkout's fakes.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { maxUint256, type Hex } from 'viem'
import { batchAuthorization, createFakeChain, createFakeLocks, createFakeRelay, createFakeShop, createFakeWallet } from '@ui/shop/checkout/fakes'
import { createLedger, type CartSplitRecord } from '../shell/shop/ledger'
import type { CatalogItem } from '@shop/discovery/lib/catalogItem'
import type { UsdCents } from '@shop/model/money'
import type { PurchaseOffer } from '@shop/model/purchase'
import type { Session } from '@shop/model/settlement'
import { BOOK, serverOffer, storeMint, storePrice } from '@shop/payment/fixtures'
import { itemAsset, type AssetId } from '@shop/model/asset'
import { CHAIN } from '@shop/model/chain'
import type { StoredLogin } from '@explorer-core/features/auth/sso'
import { SHOP_PROTOCOL, type ShopItemOperation, type ShopOperationEvent } from '@dcl/one-ui/apps/shop/shopProtocol'
import { cartStampFor, touchCart } from './cartRecordFixture'
import { createShellShop, RECEIPT_AUTO_MS, type ShellPurchaseHandlers, type ShellPurchaseView, type ShellShopServices } from '../shell/shop/purchase'
import type { ManaEvidence } from '../shell/shop/manaEvidence'

const BUYER = BOOK.buyer.toLowerCase()
const CONTRACT = BOOK.collection.toLowerCase()
const MANA = BOOK.mana.toLowerCase()
const STORE = BOOK.store.contract.toLowerCase()
/** The book's Polygon CreditsManager: the credit names it, and the rails encode for it alone. */
const MANAGER = '0x8b3a40ca1b6f5cafc99d112a4d02e897d1fd8cc5'
const PRICE = storePrice('wearable').toString()
const WEI = 10n ** 18n
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const LOGIN: StoredLogin = {
  address: BUYER,
  identity: {
    ephemeralIdentity: { address: '0x' + '1'.repeat(40), publicKey: '0x04', privateKey: '0x' + 'ab'.repeat(32) },
    expiration: new Date(Date.now() + 3_600_000).toISOString(),
    authChain: [{ type: 'SIGNER', payload: BUYER, signature: '' }]
  }
}

/** Item 7 and item 8: Credits or MANA, 12 credits (115 cents) or 2.3 MANA each. Item 9: MANA only. */
const BOTH_A = 7n
const BOTH_B = 8n
const MANA_ONLY = 9n
const manaOnly = (session: Session): PurchaseOffer =>
  serverOffer(
    { asset: itemAsset(CHAIN.POLYGON, BOOK.collection, MANA_ONLY), kind: 'wearable', sale: 'primaryMint', price: { manaWei: storePrice('wearable') }, venues: { mana: BOOK.store }, call: { kind: 'storeBuy' }, available: 10 },
    session
  )
const offerFor = (asset: AssetId, session: Session): PurchaseOffer => {
  const id = asset.token.kind === 'item' ? BigInt(asset.token.itemId) : 0n
  return id === MANA_ONLY ? manaOnly(session) : storeMint(session, 'wearable', id)
}

function memoryStorage(refuse: (key: string, value: string) => boolean = () => false): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (k) => map.get(k) ?? null,
    key: (i) => [...map.keys()][i] ?? null,
    removeItem: (k) => void map.delete(k),
    setItem: (k, v) => {
      if (refuse(k, v)) throw new DOMException('full', 'QuotaExceededError')
      map.set(k, v)
    }
  }
}

afterEach(() => {
  vi.unstubAllEnvs()
  for (const key of Object.keys(localStorage)) if (key.startsWith('dcl-shop-exact-grant') || key.startsWith('dcl-shop-buynow-split')) localStorage.removeItem(key)
})

type World = ReturnType<typeof world>

/**
 * The fakes a purchase runs against, shared by the pages made over them (a reload shares them). The node answers each
 * credit as asked: a split line's credit is its share of the store's price, a batch's the fixture's.
 */
function world(opts: { authorize?: (body: { items: { usdPriceCents: number; creditsCents?: number }[]; operationId?: string }, n: number) => unknown } = {}) {
  vi.stubEnv('VITE_SHOP_CHAIN_ID', '137')
  const chain = createFakeChain()
  // The MANA sale's and the split's allowances are already in place: no Authorize MANA step unless a test removes them.
  chain.allowances.set(`137:${BUYER}:${STORE}`, maxUint256)
  chain.allowances.set(`137:${BUYER}:${MANAGER}`, maxUint256)
  const txs = new Map<string, { to: string; input: Hex }>()
  // Each finalized-block read is past the one before; each relayed transaction lands just past the latest read (its sale's
  // checkpoint), as a chain that moves on does.
  const onChain = { foreignHash: false, head: 1000n, blocks: new Map<string, bigint>() }
  const relay = createFakeRelay({
    chain,
    confirm: 'success',
    onRelay: (hash, body) => {
      const [to, input] = (body as { transactionData: { params: [string, Hex] } }).transactionData.params
      txs.set(hash.toLowerCase(), { to, input: onChain.foreignHash ? ('0xdeadbeef' as Hex) : input })
      onChain.blocks.set(hash.toLowerCase(), onChain.head + 1n)
    }
  })
  const evidence: ManaEvidence = {
    finalized: async () => (onChain.head += 100n),
    nonceAt: async (_c, venue, user) => chain.nonces.get(`${venue.address.toLowerCase()}:${user.toLowerCase()}`) ?? 0n,
    executions: async () => [],
    transaction: async (_c, hash) => txs.get(hash.toLowerCase()) ?? null,
    finalizedTime: async () => 0,
    receipt: async (_c, hash) => {
      const status = chain.receipts.get(hash.toLowerCase())
      return status ? { transactionHash: hash as Hex, status, blockNumber: onChain.blocks.get(hash.toLowerCase()) ?? onChain.head } : null
    }
  }
  let authorizations = 0
  const shop = createFakeShop({
    authorizeCreditBatch: ({ body }) => {
      const b = body as { items: { usdPriceCents: number; creditsCents?: number }[]; operationId?: string }
      const n = ++authorizations
      const custom = opts.authorize?.(b, n)
      if (custom !== undefined) return custom
      const salt = `0x${n.toString(16).padStart(2, '0').repeat(32)}`
      const [line] = b.items
      if (line?.creditsCents != null) {
        const share = ((BigInt(PRICE) * BigInt(line.creditsCents)) / BigInt(line.usdPriceCents)).toString()
        const answer = batchAuthorization([line], salt)
        return { ...answer, credit: { ...answer.credit, amount: share, availableAmount: share }, maxCreditedValue: share }
      }
      return batchAuthorization(b.items, salt)
    },
    cancelCreditAuthorizations: ({ body }) => ({ released: (body as { salts: string[] }).salts.length, retired: 0, spendableAtSeconds: null }),
    reportCreditSubmission: () => ({ recorded: 1 })
  })
  const wallet = createFakeWallet({ account: BUYER })
  // `price`: the store's live price, as the chain reads it at review; `cartSplit`: the rollout, as the page reads it now.
  return { chain, relay, shop, wallet, storage: memoryStorage(), txs, onChain, evidence, clock: { now: 1_000_000 }, price: { wei: PRICE }, rollout: { cartSplit: true } }
}

function page(
  w: World,
  opts: {
    creditsCents?: number
    manaBalance?: bigint
    /** `dapps-shop-credits-mana-cart-split` (on unless said). */
    cartSplit?: boolean
    storage?: Storage
    services?: Partial<ShellShopServices>
  } = {}
) {
  const shown: { view: ShellPurchaseView; handlers: ShellPurchaseHandlers }[] = []
  const events: ShopOperationEvent[] = []
  const locks = createFakeLocks()
  let clock = 0
  const cents = opts.creditsCents ?? 150
  const shell = createShellShop({
    login: () => LOGIN,
    wallet: { kind: () => 'web3', provider: () => w.wallet },
    ui: { show: (view, handlers) => void shown.push({ view, handlers }), hide: () => {} },
    post: (e) => void events.push(e),
    openExternal: vi.fn(),
    signIn: vi.fn(),
    services: {
      client: () => w.shop.client,
      fetchItem: async (contract, itemId) => ({ id: `listing-${itemId}`, name: `Item ${itemId}`, creator: BOOK.creator, contractAddress: contract, itemId, chainId: 137, rarity: 'epic', category: 'wearable', wearableCategory: 'upper_body', available: 10 }) as unknown as CatalogItem,
      offers: () => async (queries, session) => Object.fromEntries(queries.map((q) => [q.key, offerFor(q.asset, session)])),
      balance: async () => ({ balanceCents: cents as UsdCents, credits: Math.floor(cents / 10) }),
      resolvers: () => ({ trade: async () => null, store: async () => ({ priceWei: w.price.wei, available: 10 }) }),
      reader: () => w.chain,
      primeFlags: async () => {},
      claim: async () => () => {},
      creatorName: async () => null,
      creatorFace: async () => null,
      manager: (chainId) => ({ chainId, address: MANAGER, name: 'Decentraland Credits', version: '1.0.0' }),
      rail: () => ({
        relayerUrl: 'https://node.test/transactions-api/v1',
        fetchImpl: w.relay.fetchImpl,
        gasless: true,
        wait: { timeoutMs: 30, pollMs: 10, now: () => clock, sleep: async (ms) => void (clock += ms) }
      }),
      storage: () => opts.storage ?? w.storage,
      sleep: () => new Promise(() => {}),
      now: () => w.clock.now,
      manaEvidence: () => w.evidence,
      manaInWorld: () => true,
      creditsManaSplit: () => true,
      creditsManaCartSplit: () => opts.cartSplit ?? w.rollout.cartSplit,
      locks: () => locks,
      manaBalance: async () => opts.manaBalance ?? 40n * WEI,
      ...opts.services
    }
  })
  const until = async (step: ShellPurchaseView['step']) => {
    await vi.waitFor(() => expect(shown.at(-1)?.view.step).toBe(step), { timeout: 3000 })
    return shown.at(-1)!
  }
  /**
   * BUY on the cart, from a HUD that takes the cart's parts by their receipts (unless `receipts: false`) and sends the stamp of
   * the cart it read (its record written to hold these lines where it doesn't; `stamp` to send another, `false` for none).
   */
  const open = (items: (bigint | [bigint, number])[], o: { cart?: boolean; receipts?: boolean; stamp?: string | false } = {}) => {
    const lines = items.map((it) => (Array.isArray(it) ? { contract: CONTRACT, itemId: String(it[0]), quantity: it[1] } : { contract: CONTRACT, itemId: String(it), quantity: 1 }))
    return shell.request('shop.buy', {
      v: SHOP_PROTOCOL,
      items: lines,
      method: 'credits',
      ...(o.cart === false ? {} : { cart: true, ...(o.stamp === false ? {} : { cartStamp: o.stamp ?? cartStampFor(opts.storage ?? w.storage, BUYER, lines) }) }),
      ...(o.receipts === false ? {} : { receipts: true })
    })
  }
  return { shell, shown, events, until, open, locks }
}

const ledgerOf = (w: World) => createLedger(() => w.storage)
const plansOf = (w: World): CartSplitRecord[] => ledgerOf(w).plans(BUYER)
const relayedTo = (w: World) => w.relay.posts.map((p) => String((p as { transactionData: { params: unknown[] } }).transactionData.params[0]).toLowerCase())
const authorizations = (w: World) => w.shop.log.filter((q) => q.name === 'authorizeCreditBatch').map((q) => q.body as { items: { creditsCents?: number; itemId?: string }[]; operationId?: string })
/** The last event the app heard for each operation. */
const lastEvents = (events: ShopOperationEvent[]) => [...new Map(events.map((e) => [(e as ShopItemOperation).operation, e as ShopItemOperation])).values()]

describe('a cart paid with Credits and MANA together', () => {
  describe('when it is offered', () => {
    it('offers the cart’s plan beside the other ways: the whole credits it takes and the MANA, gap included', async () => {
      // 15 credits: item 7 whole in Credits (12), item 8 split (3 credits and the rest in MANA).
      const p = page(world())
      await p.open([BOTH_A, BOTH_B])
      const { view } = await p.until('method')
      expect(view).toMatchObject({ step: 'method', split: { credits: 15 } })
      const mana = (view as { split: { mana: bigint } }).split.mana
      expect(mana > 0n && mana < BigInt(PRICE)).toBe(true)
    })

    it('isn’t offered with its rollout off, to a HUD that doesn’t take receipts, or for one item', async () => {
      const off = page(world(), { cartSplit: false })
      await off.open([BOTH_A, BOTH_B])
      expect((await off.until('method')).view).not.toHaveProperty('split')
      const old = page(world())
      await old.open([BOTH_A, BOTH_B], { receipts: false })
      expect((await old.until('method')).view).not.toHaveProperty('split')
    })

    it('offers a line only Credits can price beside a line only MANA pays, where neither way pays the whole cart', async () => {
      // 12 credits: item 7 in Credits; item 9 (MANA only) in MANA. The whole cart in MANA would pay too, so check the plan.
      const p = page(world(), { creditsCents: 120 })
      await p.open([BOTH_A, MANA_ONLY])
      const { view } = await p.until('method')
      expect(view).toMatchObject({ split: { credits: 12, mana: BigInt(PRICE) } })
    })

    it('charges a Credits line of several units each unit rounded up to a whole credit, and never splits it', async () => {
      // Two of item 7 at 115 cents each: 24 credits in Credits (12 + 12), not 23.
      const p = page(world(), { creditsCents: 240 })
      await p.open([[BOTH_A, 2], MANA_ONLY])
      expect((await p.until('method')).view).toMatchObject({ split: { credits: 24, mana: BigInt(PRICE) } })
      // With 23 credits they don't fit, and two units are never split: MANA pays them, so there is no Credits part.
      const short = page(world(), { creditsCents: 230 })
      await short.open([[BOTH_A, 2], MANA_ONLY])
      expect((await short.until('method')).view).not.toHaveProperty('split')
    })

    it('says the shell takes the cart’s acknowledgements, whatever the rollout says now', async () => {
      const caps = (await page(world(), { cartSplit: false }).shell.request('shop.capabilities', undefined)) as { cartReceipts?: boolean }
      expect(caps.cartReceipts).toBe(true)
    })
  })

  describe('when it runs', () => {
    it('pays the split part first, then the Credits group, each credit named by its own id, and delivers both with receipts', async () => {
      const w = world()
      const p = page(w)
      await p.open([BOTH_A, BOTH_B])
      ;(await p.until('method')).handlers.onPay?.('split')
      await p.until('success')
      const asked = authorizations(w)
      // The split line (item 8, a Credits part of 30 cents) first, then the group (item 7), each with a UUID of its own.
      expect(asked).toHaveLength(2)
      expect(asked[0]).toMatchObject({ items: [{ creditsCents: 30 }] })
      expect(asked[1].items[0]).not.toHaveProperty('creditsCents')
      expect(asked.map((a) => a.operationId)).toEqual([expect.stringMatching(UUID), expect.stringMatching(UUID)])
      expect(asked[0].operationId).not.toBe(asked[1].operationId)
      expect(relayedTo(w)).toEqual([MANAGER, MANAGER])
      const [plan] = plansOf(w)
      expect(plan.parts.map((part) => [part.kind, part.state])).toEqual([
        ['split', 'bought'],
        ['credits', 'bought']
      ])
      expect(plan.parts.map((part) => part.operationId)).toEqual(asked.map((a) => a.operationId))
      // Each part, bought, leaves the cart by its receipt alone (never `cart`), to be taken out once and acknowledged.
      const parts = lastEvents(p.events).filter((e) => e.state === 'succeeded')
      expect(parts).toHaveLength(2)
      for (const e of parts) {
        expect(e).not.toHaveProperty('cart')
        expect(e.cartReceipt).toEqual({ buyer: BUYER, operation: e.operation, items: e.items, boughtAt: w.clock.now, acked: false, auto: true })
      }
    })

    it('pays a Credits group and then a MANA sale when no line is split', async () => {
      const w = world()
      const p = page(w, { creditsCents: 120 })
      await p.open([BOTH_A, MANA_ONLY])
      ;(await p.until('method')).handlers.onPay?.('split')
      await p.until('success')
      expect(authorizations(w)).toHaveLength(1)
      expect(authorizations(w)[0].operationId).toMatch(UUID)
      expect(relayedTo(w)).toEqual([MANAGER, STORE])
      const [plan] = plansOf(w)
      expect(plan.parts.map((part) => part.kind)).toEqual(['credits', 'mana'])
      expect(ledgerOf(w).view(plan).map((v) => v.state)).toEqual(['bought', 'bought'])
    })

    it('keeps an unknown credit request unknown: no next part, nothing sent after a reload, and a new plan only after closing it', async () => {
      // The node never answers the group's credit (both posts): the first may have reserved it.
      const w = world({ authorize: () => ({ status: 503, body: { ok: false, error: 'unavailable' } }) })
      const p = page(w, { creditsCents: 120 })
      await p.open([BOTH_A, MANA_ONLY])
      ;(await p.until('method')).handlers.onPay?.('split')
      const failed = await p.until('failed')
      expect(failed.view).toMatchObject({ message: expect.stringContaining("couldn't confirm whether Credits were reserved") })
      expect(authorizations(w)).toHaveLength(2)
      expect(new Set(authorizations(w).map((a) => a.operationId)).size).toBe(1)
      expect(w.relay.posts).toHaveLength(0)
      const [plan] = plansOf(w)
      expect(plan.parts.map((part) => part.state)).toEqual(['authUnknown', 'cancelled'])
      expect(plan.closed).toBeUndefined()
      // A reload sends nothing, and a new mixed checkout is held back with a way to close the old one.
      const again = page(w, { creditsCents: 120 })
      await again.open([BOTH_A, MANA_ONLY])
      ;(await again.until('method')).handlers.onPay?.('split')
      const held = await again.until('failed')
      expect(held.view).toMatchObject({ retry: true, message: expect.stringContaining("didn't finish") })
      expect(authorizations(w)).toHaveLength(2)
      expect(w.relay.posts).toHaveLength(0)
      // TRY AGAIN closes the old plan to spending, for good; what is left is bought from a fresh look at the cart. Its unknown
      // part stays unknown.
      held.handlers.onRetry?.()
      await vi.waitFor(() => expect(again.shown.at(-1)?.view).toMatchObject({ step: 'failed', message: expect.stringContaining('Open your cart again') }))
      const old = ledgerOf(w).plan(BUYER, plan.planId)!
      expect(old.closed).toMatchObject({ reason: 'replaced' })
      expect(old.parts[0].state).toBe('authUnknown')
    })

    it('reads the terms anew when the node refuses the split part after its approval went, and sends no sale', async () => {
      // No allowance yet for the gap: Authorize MANA goes first; then the node refuses the Credits part (402).
      const w = world({ authorize: (b) => (b.items[0]?.creditsCents != null ? { status: 402, body: { ok: false, error: 'insufficient', balanceCents: 0, requiredCents: 30 } } : undefined) })
      w.chain.allowances.delete(`137:${BUYER}:${MANAGER}`)
      const p = page(w)
      await p.open([BOTH_A, BOTH_B])
      ;(await p.until('method')).handlers.onPay?.('split')
      ;(await p.until('authorize')).handlers.onAuthorize?.()
      await vi.waitFor(() => expect(p.shown.filter((s) => s.view.step === 'method')).toHaveLength(2))
      // Only the approval went: no sale, no other credit asked for.
      expect(relayedTo(w)).toEqual([MANA])
      expect(authorizations(w)).toHaveLength(1)
      const [plan] = plansOf(w)
      expect(plan.parts.map((part) => part.state)).toEqual(['failed', 'cancelled'])
    })

    it('holds the MANA sale back while the Credits group’s transaction isn’t found as its own', async () => {
      const w = world()
      // The relay answers a hash whose transaction is another call: the group isn't known bought.
      w.onChain.foreignHash = true
      const p = page(w, { creditsCents: 120 })
      await p.open([BOTH_A, MANA_ONLY])
      ;(await p.until('method')).handlers.onPay?.('split')
      await vi.waitFor(() => expect(p.shown.at(-1)?.view.step).toMatch(/pending|failed/))
      expect(relayedTo(w)).toEqual([MANAGER])
      const [plan] = plansOf(w)
      expect(plan.parts.map((part) => part.state)).toEqual(['handedOff', 'cancelled'])
    })
  })

  describe('when it can’t be admitted', () => {
    it('sends and asks for nothing when the plan can’t be kept', async () => {
      const w = world()
      w.chain.allowances.delete(`137:${BUYER}:${MANAGER}`)
      const p = page(w, { storage: memoryStorage((key) => key.includes(':record:cart-split-v1:')) })
      await p.open([BOTH_A, BOTH_B])
      ;(await p.until('method')).handlers.onPay?.('split')
      expect((await p.until('failed')).view).toMatchObject({ message: expect.stringContaining("can't keep a record") })
      expect(authorizations(w)).toHaveLength(0)
      expect(w.relay.posts).toHaveLength(0)
      expect(w.wallet.requests.filter((q) => q.method === 'eth_signTypedData_v4' || q.method === 'eth_sendTransaction')).toHaveLength(0)
    })

    it('admits one of two tabs confirming at once; the other is told one is running and sends nothing', async () => {
      const w = world()
      const shared = createFakeLocks()
      const a = page(w, { creditsCents: 120, services: { locks: () => shared } })
      const b = page(w, { creditsCents: 120, services: { locks: () => shared } })
      await a.open([BOTH_A, MANA_ONLY])
      await b.open([BOTH_A, MANA_ONLY])
      const [ma, mb] = [await a.until('method'), await b.until('method')]
      ma.handlers.onPay?.('split')
      mb.handlers.onPay?.('split')
      await vi.waitFor(() => expect([a.shown.at(-1)?.view.step, b.shown.at(-1)?.view.step].sort()).toEqual(['failed', 'success']), { timeout: 5000 })
      expect(plansOf(w)).toHaveLength(1)
      expect(authorizations(w)).toHaveLength(1)
      expect(relayedTo(w)).toEqual([MANAGER, STORE])
    })
  })

  describe('what each confirmation stands for', () => {
    it('names only the part’s own lines in the first part’s receipt, live and after a reload', async () => {
      // The split part (item 8) runs as the operation the dialog opened with: its receipt names item 8 alone.
      const w = world()
      const p = page(w)
      await p.open([BOTH_A, BOTH_B])
      ;(await p.until('method')).handlers.onPay?.('split')
      await p.until('success')
      const [plan] = plansOf(w)
      const first = plan.parts[0]
      expect(first.items).toEqual([{ contract: CONTRACT, itemId: String(BOTH_B), quantity: 1 }])
      const live = lastEvents(p.events).find((e) => e.operation === first.opId)!
      expect(live.items).toEqual(first.items)
      expect(live.cartReceipt?.items).toEqual(first.items)
      const reloaded = (await page(w).shell.request('shop.status', { operation: first.opId })) as ShopItemOperation
      expect(reloaded.items).toEqual(first.items)
      expect(reloaded.cartReceipt?.items).toEqual(first.items)
    })

    it('refuses another tab’s confirmation of terms read before part of the cart was bought, and buys a fresh look at it', async () => {
      const w = world()
      const shared = createFakeLocks()
      const a = page(w, { creditsCents: 120, services: { locks: () => shared } })
      const b = page(w, { creditsCents: 120, services: { locks: () => shared } })
      await a.open([BOTH_A, MANA_ONLY])
      await b.open([BOTH_A, MANA_ONLY])
      const [ma, mb] = [await a.until('method'), await b.until('method')]
      // The clock set back changes nothing: the cart's stamp decides, not when the terms were read.
      w.clock.now -= 60_000
      ma.handlers.onPay?.('split')
      await a.until('success')
      // The HUD takes the parts out of the cart (a write of the cart's, a fresh stamp), then answers.
      touchCart(w.storage, BUYER)
      for (const e of lastEvents(a.events).filter((x) => x.state === 'succeeded')) await a.shell.request('shop.cartApplied', { v: SHOP_PROTOCOL, operation: e.operation })
      mb.handlers.onPay?.('split')
      expect((await b.until('failed')).view).toMatchObject({ message: expect.stringContaining('Your cart changed') })
      expect(authorizations(w)).toHaveLength(1)
      // The buyer adds them again: a fresh look at the cart buys them.
      const again = page(w, { creditsCents: 120, services: { locks: () => shared } })
      await again.open([BOTH_A, MANA_ONLY])
      ;(await again.until('method')).handlers.onPay?.('split')
      await again.until('success')
      expect(authorizations(w)).toHaveLength(2)
    })

    it('refuses a confirmation read just after another tab bought the cart, while its receipts were still unanswered', async () => {
      const w = world()
      const shared = createFakeLocks()
      const a = page(w, { creditsCents: 120, services: { locks: () => shared } })
      await a.open([BOTH_A, MANA_ONLY])
      ;(await a.until('method')).handlers.onPay?.('split')
      await a.until('success')
      // A millisecond later, before the HUD took the parts out, another tab reads the same cart (its stamp unchanged).
      w.clock.now += 1
      const b = page(w, { creditsCents: 120, services: { locks: () => shared } })
      await b.open([BOTH_A, MANA_ONLY])
      const mb = await b.until('method')
      touchCart(w.storage, BUYER)
      for (const e of lastEvents(a.events).filter((x) => x.state === 'succeeded')) await a.shell.request('shop.cartApplied', { v: SHOP_PROTOCOL, operation: e.operation })
      // Whole MANA and paying by both alike: the cart moved since it was read.
      mb.handlers.onPay?.('mana')
      expect((await b.until('failed')).view).toMatchObject({ message: expect.stringContaining('Your cart changed') })
      expect(authorizations(w)).toHaveLength(1)
      expect(relayedTo(w)).toEqual([MANAGER, STORE])
    })

    it('holds every way to pay for items the cart still owes an answer for, with the rollout off too, and says their receipts again', async () => {
      const w = world()
      const p = page(w, { creditsCents: 120 })
      await p.open([BOTH_A, MANA_ONLY])
      ;(await p.until('method')).handlers.onPay?.('split')
      await p.until('success')
      const relayed = w.relay.posts.length
      w.rollout.cartSplit = false
      w.clock.now += 1000
      // Item 7 (owed) beside item 8: Credits or MANA would each pay the whole cart.
      for (const method of ['mana', 'credits'] as const) {
        const other = page(w, { creditsCents: 5000 })
        await other.open([BOTH_A, BOTH_B])
        const m = await other.until('method')
        const said = other.events.length
        m.handlers.onPay?.(method)
        expect((await other.until('failed')).view).toMatchObject({ message: expect.stringContaining('Your cart still has to take out') })
        // Both bought parts' receipts are said again, unacknowledged, for the HUD to take them out.
        const again = other.events.slice(said).map((e) => e as ShopItemOperation).filter((e) => e.cartReceipt && !e.cartReceipt.acked)
        expect(again).toHaveLength(2)
      }
      expect(w.relay.posts).toHaveLength(relayed)
      expect(authorizations(w)).toHaveLength(1)
    })

    it('starts nothing when the rollout was turned off after the terms were shown', async () => {
      const w = world()
      const p = page(w, { creditsCents: 120 })
      await p.open([BOTH_A, MANA_ONLY])
      const m = await p.until('method')
      w.rollout.cartSplit = false
      m.handlers.onPay?.('split')
      expect((await p.until('failed')).view).toMatchObject({ message: expect.stringContaining('isn’t available right now') })
      expect(authorizations(w)).toHaveLength(0)
      expect(w.relay.posts).toHaveLength(0)
    })

    it('refuses a split whose sale price moved by a wei, even where the gap rounds the same', async () => {
      const w = world()
      const p = page(w)
      await p.open([BOTH_A, BOTH_B])
      const m = await p.until('method')
      w.price.wei = (BigInt(PRICE) - 1n).toString()
      m.handlers.onPay?.('split')
      expect((await p.until('failed')).view).toMatchObject({ message: expect.stringContaining('The price changed') })
      expect(authorizations(w)).toHaveLength(0)
      expect(w.relay.posts).toHaveLength(0)
    })
  })

  describe('when its record can’t be read', () => {
    it('admits nothing while an earlier plan can’t be read', async () => {
      const w = world()
      const p = page(w, { creditsCents: 120 })
      await p.open([BOTH_A, MANA_ONLY])
      ;(await p.until('method')).handlers.onPay?.('split')
      await p.until('success')
      const [plan] = plansOf(w)
      // The earlier plan's key now reads as garbage; storage itself still takes writes.
      w.storage.setItem(`dcl-inworld-shop:record:cart-split-v1:${BUYER}:${plan.planId}`, '{not json')
      const next = page(w, { creditsCents: 120 })
      await next.open([BOTH_A, BOTH_B])
      ;(await next.until('method')).handlers.onPay?.('split')
      expect((await next.until('failed')).view).toMatchObject({ message: expect.stringContaining("couldn't read its record") })
      expect(authorizations(w)).toHaveLength(1)
    })

    it('holds a new plan back on an earlier plan whose parts it says never started but whose receipts say were bought', async () => {
      const w = world()
      const ledger = ledgerOf(w)
      const planId = '0f0e0d0c-3333-4000-8000-000000000001'
      const opId = '0f0e0d0c-3333-4000-8000-000000000002'
      const items = [{ contract: CONTRACT, itemId: '7', quantity: 1 }]
      ledger.savePlan({ v: 1, planId, buyer: BUYER, credits: 12, manaWei: '0', parts: [{ kind: 'credits', opId, operationId: '0f0e0d0c-3333-4000-8000-000000000003', items, terms: 'credits', state: 'planned' }], createdAt: 1, updatedAt: 1 })
      ledger.saveReceipt(BUYER, { v: 1, operation: opId, planId, part: 0, items, boughtAt: 2 })
      const p = page(w, { creditsCents: 120 })
      await p.open([BOTH_A, MANA_ONLY])
      ;(await p.until('method')).handlers.onPay?.('split')
      expect((await p.until('failed')).view).toMatchObject({ message: expect.stringContaining('Your cart still has to take out') })
      expect(ledgerOf(w).plan(BUYER, planId)?.closed).toBeUndefined()
      expect(authorizations(w)).toHaveLength(0)
    })
  })

  describe('when the cart answers', () => {
    it('keeps the cart’s acknowledgement of a bought part once, and says it again with its receipt acknowledged', async () => {
      const w = world()
      const p = page(w, { creditsCents: 120 })
      await p.open([BOTH_A, MANA_ONLY])
      ;(await p.until('method')).handlers.onPay?.('split')
      await p.until('success')
      const [first] = lastEvents(p.events).filter((e) => e.state === 'succeeded')
      await p.shell.request('shop.cartApplied', { v: SHOP_PROTOCOL, operation: first.operation })
      expect(ledgerOf(w).cartAck(BUYER, first.operation)).toBe('applied')
      expect((p.events.at(-1) as ShopItemOperation).cartReceipt).toMatchObject({ operation: first.operation, acked: true })
      // A manual resolution never turns an applied one back.
      await p.shell.request('shop.cartResolved', { v: SHOP_PROTOCOL, operation: first.operation })
      expect(ledgerOf(w).cartAck(BUYER, first.operation)).toBe('applied')
    })

    it('ignores an acknowledgement of anything that isn’t a bought part of such a cart', async () => {
      const w = world()
      const p = page(w)
      expect(await p.shell.request('shop.cartApplied', { v: SHOP_PROTOCOL, operation: '0f0e0d0c-0000-4000-8000-000000000001' })).toBeNull()
    })

    it('holds a new mixed checkout back while the cart owes an earlier one its answer, and lets it go once answered', async () => {
      const w = world()
      const p = page(w, { creditsCents: 120 })
      await p.open([BOTH_A, MANA_ONLY])
      ;(await p.until('method')).handlers.onPay?.('split')
      await p.until('success')
      const bought = lastEvents(p.events).filter((e) => e.state === 'succeeded')
      const next = page(w, { creditsCents: 120 })
      await next.open([BOTH_A, MANA_ONLY])
      ;(await next.until('method')).handlers.onPay?.('split')
      expect((await next.until('failed')).view).toMatchObject({ message: expect.stringContaining('Your cart still has to take out') })
      for (const e of bought) await next.shell.request('shop.cartApplied', { v: SHOP_PROTOCOL, operation: e.operation })
      // The buyer adds them again, later: a fresh look at the cart.
      w.clock.now += 1000
      const third = page(w, { creditsCents: 120 })
      await third.open([BOTH_A, MANA_ONLY])
      ;(await third.until('method')).handlers.onPay?.('split')
      await third.until('success')
      expect(plansOf(w)).toHaveLength(2)
    })

    it('stops saying a receipt may leave the cart on its own past its window', async () => {
      const w = world()
      const p = page(w, { creditsCents: 120 })
      await p.open([BOTH_A, MANA_ONLY])
      ;(await p.until('method')).handlers.onPay?.('split')
      await p.until('success')
      w.clock.now += RECEIPT_AUTO_MS + 1
      const listed = (await p.shell.request('shop.status', undefined)) as ShopItemOperation[]
      const parts = listed.filter((e) => e.cartReceipt)
      expect(parts).toHaveLength(2)
      for (const e of parts) expect(e.cartReceipt).toMatchObject({ acked: false, auto: false })
    })
  })

  describe('the plan’s record', () => {
    it('keeps a plan’s parts while the cart owes them an answer, however many purchases come after', async () => {
      const w = world()
      const p = page(w, { creditsCents: 120 })
      await p.open([BOTH_A, MANA_ONLY])
      ;(await p.until('method')).handlers.onPay?.('split')
      await p.until('success')
      const [plan] = plansOf(w)
      const ledger = ledgerOf(w)
      // 25 other settled purchases after it, past what the ledger keeps (20).
      for (let i = 0; i < 25; i++) {
        const id = `0f0e0d0c-1111-4000-8000-${String(i).padStart(12, '0')}`
        const at = w.clock.now + 1000 + i
        ledger.save({ id, buyer: BUYER, items: [{ contract: CONTRACT, itemId: '7', quantity: 1 }], state: 'succeeded', createdAt: at, updatedAt: at })
      }
      for (const part of plan.parts) expect(ledger.saved(BUYER, part.opId)?.state).toBe('succeeded')
    })

    it('still says and answers an owed receipt after an older build dropped the part’s own record', async () => {
      const w = world()
      const p = page(w, { creditsCents: 120 })
      await p.open([BOTH_A, MANA_ONLY])
      ;(await p.until('method')).handlers.onPay?.('split')
      await p.until('success')
      const [plan] = plansOf(w)
      // A build from before plans prunes by its own count: it drops the parts' records (every key it knows for them).
      for (const part of plan.parts) for (const kind of ['v1', 'mana-v1', 'split-v1', 'kept-v1']) w.storage.removeItem(`dcl-inworld-shop:record:${kind}:${BUYER}:${part.opId}`)
      const reopened = page(w, { creditsCents: 120 })
      const listed = (await reopened.shell.request('shop.status', undefined)) as ShopItemOperation[]
      const receipts = listed.filter((e) => e.cartReceipt)
      expect(receipts.map((e) => e.operation).sort()).toEqual(plan.parts.map((part) => part.opId).sort())
      for (const e of receipts) expect(e.cartReceipt).toMatchObject({ acked: false, items: plan.parts.find((part) => part.opId === e.operation)!.items })
      for (const part of plan.parts) await reopened.shell.request('shop.cartApplied', { v: SHOP_PROTOCOL, operation: part.opId })
      expect(plan.parts.map((part) => ledgerOf(w).cartAck(BUYER, part.opId))).toEqual(['applied', 'applied'])
    })

    it('recovers a credit only the plan kept (the page went before the part’s own record held it) and gives it back', async () => {
      const w = world()
      const ledger = ledgerOf(w)
      const planId = '0f0e0d0c-2222-4000-8000-000000000001'
      const opId = '0f0e0d0c-2222-4000-8000-000000000002'
      const salt = `0x${'7a'.repeat(32)}`
      const at = w.clock.now
      const items = [{ contract: CONTRACT, itemId: '7', quantity: 1 }]
      expect(
        ledger.savePlan({
          v: 1,
          planId,
          buyer: BUYER,
          credits: 12,
          manaWei: PRICE,
          parts: [
            { kind: 'credits', opId, operationId: '0f0e0d0c-2222-4000-8000-000000000003', items, terms: 'credits', state: 'authorized', credit: { id: salt, expiresAt: Math.floor(Date.now() / 1000) + 900 } },
            { kind: 'mana', opId: '0f0e0d0c-2222-4000-8000-000000000004', items: [{ contract: CONTRACT, itemId: '9', quantity: 1 }], terms: 'mana', state: 'planned' }
          ],
          createdAt: at,
          updatedAt: at
        })
      ).toBe(true)
      const key = { method: 'credits' as const, chainId: 137, contract: STORE, call: { kind: 'storeBuy' } }
      expect(
        ledger.save({
          id: opId,
          buyer: BUYER,
          items,
          state: 'processing',
          cartSplit: { planId, part: 0 },
          progress: { keyId: 'k', key, lineIds: ['l'], status: 'idle', creditIds: [], txHash: null, failure: null, updatedAt: at, attempts: 0 } as never,
          createdAt: at,
          updatedAt: at
        })
      ).toBe(true)
      const reopened = page(w)
      await reopened.shell.request('shop.status', undefined)
      await vi.waitFor(() => expect(ledger.saved(BUYER, opId)?.state).toBe('cancelled'))
      const released = w.shop.log.filter((q) => q.name === 'cancelCreditAuthorizations').map((q) => (q.body as { salts: string[] }).salts)
      expect(released).toEqual([[salt]])
    })
  })
})
