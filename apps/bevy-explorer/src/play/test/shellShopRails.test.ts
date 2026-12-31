// The shell purchase on the web Shop's real rails: the executor, its relayed and direct paths, and the
// wallet guard bound to the confirmed purchase. The Shop server, the chain, the relay and the wallet are
// the checkout's fakes; a credit is issued for a dedicated CreditsManager, as the server requires.
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Hex } from 'viem'
import { batchAuthorization, createFakeChain, createFakeRelay, createFakeShop, createFakeWallet } from '@dcl/one-ui/apps/shop/checkout/fakes'
import type { CatalogItem } from '@shop/discovery/lib/catalogItem'
import type { UsdCents } from '@shop/model/money'
import { BOOK, ITEM, storeMint } from '@shop/payment/fixtures'
import type { StoredLogin } from '@explorer-core/features/auth/sso'
import { SHOP_PROTOCOL, type ShopOperationEvent } from '@dcl/one-ui/apps/shop/shopProtocol'
import { createShellShop, type ShellPurchaseHandlers, type ShellPurchaseView } from '../shell/shop/purchase'

const BUYER = BOOK.buyer.toLowerCase()
const CONTRACT = BOOK.collection.toLowerCase()
/** A CreditsManager this deployment controls, not the shared registry one. */
const DEDICATED = '0x' + 'de'.repeat(20)
const REGISTRY = '0x8b3a40ca1b6f5cafc99d112a4d02e897d1fd8cc5'

const LOGIN: StoredLogin = {
  address: BUYER,
  identity: {
    ephemeralIdentity: { address: '0x' + '1'.repeat(40), publicKey: '0x04', privateKey: '0x' + 'ab'.repeat(32) },
    expiration: new Date(Date.now() + 3_600_000).toISOString(),
    authChain: [{ type: 'SIGNER', payload: BUYER, signature: '' }]
  }
}

const LISTING = {
  id: 'listing',
  name: 'Golden Armour',
  creator: BOOK.creator,
  contractAddress: CONTRACT,
  itemId: String(ITEM),
  chainId: 137,
  rarity: 'epic',
  category: 'wearable',
  wearableCategory: 'upper_body',
  available: 10
} as unknown as CatalogItem

/** A Storage in memory; `refuse` makes chosen writes throw, as a full or blocked storage does. */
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
})

function rails(opts: { trusted: string; kind: 'managed' | 'web3'; gasless?: boolean; storage?: Storage; walletChain?: number }) {
  // The deployment names its manager the way a build does, so the checkout's address book (which the rails
  // spend through) and the shell's trust agree on it.
  vi.stubEnv('VITE_SHOP_CHAIN_ID', '137')
  vi.stubEnv('VITE_SHOP_CREDITS_MANAGER', opts.trusted)
  const chain = createFakeChain()
  const relay = createFakeRelay({ chain, confirm: 'success' })
  const shop = createFakeShop({
    authorizeCreditBatch: ({ body }) => {
      const auth = batchAuthorization((body as { items: { usdPriceCents: number }[] }).items)
      return { ...auth, credit: { ...auth.credit, contract: DEDICATED } }
    },
    cancelCreditAuthorizations: ({ body }) => ({ released: (body as { salts: string[] }).salts.length, retired: 0, spendableAtSeconds: null }),
    reportCreditSubmission: () => ({ recorded: 1 })
  })
  const wallet = createFakeWallet({
    ...(opts.walletChain != null ? { chainId: opts.walletChain } : {}),
    account: BUYER,
    onSend: (tx) => {
      const hash = `0x${'e'.repeat(63)}1` as Hex
      chain.receipts.set(hash, 'success')
      // The chain holds the wallet's own transaction too, so a purchase can be found out by its call.
      chain.transactions.set(hash.toLowerCase(), { from: BUYER, to: tx.to, input: tx.data })
      return hash
    }
  })
  const storage = opts.storage ?? memoryStorage()
  const shown: { view: ShellPurchaseView; handlers: ShellPurchaseHandlers }[] = []
  const events: ShopOperationEvent[] = []
  let clock = 0
  const shell = createShellShop({
    login: () => LOGIN,
    wallet: { kind: () => opts.kind, provider: () => wallet },
    ui: { show: (view, handlers) => void shown.push({ view, handlers }), hide: () => {} },
    post: (e) => void events.push(e),
    openExternal: vi.fn(),
    signIn: vi.fn(),
    services: {
      client: () => shop.client,
      fetchItem: async () => LISTING,
      offers: () => async (queries, session) => Object.fromEntries(queries.map((q) => [q.key, storeMint(session)])),
      balance: async () => ({ balanceCents: 7000 as UsdCents, credits: 700, cardPurchases: 'open' as const }),
      resolvers: () => ({ trade: async () => null, store: async () => ({ priceWei: '2300000000000000000', available: 10 }) }),
      reader: () => chain,
      // What the chain says a hash's transaction is: the relay's and the wallet's, as the fake chain holds them.
      manaEvidence: () => ({ transaction: async (c: number, h: string) => (await chain.transaction?.(c as never, h)) ?? null, receipt: (c: number, h: string) => chain.receipt(c as never, h), finalizedTime: async () => 0 }) as never,
      primeFlags: async () => {},
      // One tab: every operation's lock is this page's.
      claim: async () => () => {},
      creatorName: async () => null,
      creatorFace: async () => null,
      manager: (chainId) => ({ chainId, address: opts.trusted, name: 'Decentraland Credits', version: '1.0.0' }),
      rail: () => ({
        relayerUrl: 'https://node.test/transactions-api/v1',
        fetchImpl: relay.fetchImpl,
        gasless: opts.gasless ?? true,
        wait: { timeoutMs: 30, pollMs: 10, now: () => clock, sleep: async (ms) => void (clock += ms) }
      }),
      storage: () => storage
    }
  })
  const until = async (step: ShellPurchaseView['step']) => {
    await vi.waitFor(() => expect(shown.at(-1)?.view.step).toBe(step), { timeout: 3000 })
    return shown.at(-1)!
  }
  const buy = async () => {
    await shell.request('shop.buy', { v: SHOP_PROTOCOL, items: [{ contract: CONTRACT, itemId: String(ITEM), quantity: 1 }], method: 'credits' })
    ;(await until('confirm')).handlers.onConfirm?.()
  }
  return { shell, shop, chain, relay, wallet, shown, events, until, buy }
}

describe('the shell purchase on the real rails', () => {
  it('relays a managed wallet’s purchase through the dedicated manager the deployment trusts', async () => {
    const r = rails({ trusted: DEDICATED, kind: 'managed' })
    await r.buy()
    await r.until('success')
    const signed = r.wallet.requests.find((q) => q.method === 'eth_signTypedData_v4')!
    const typed = JSON.parse(signed.params![1] as string) as { domain: { verifyingContract: string } }
    expect(typed.domain.verifyingContract.toLowerCase()).toBe(DEDICATED)
    expect(r.relay.posts).toHaveLength(1)
    expect(r.events.at(-1)).toMatchObject({ state: 'succeeded' })
    expect(r.shop.log.some((q) => q.name === 'cancelCreditAuthorizations')).toBe(false)
  })

  it('refuses a credit issued for a manager the deployment doesn’t trust, and gives the credit back', async () => {
    const r = rails({ trusted: REGISTRY, kind: 'managed' })
    await r.buy()
    const failed = await r.until('failed')
    expect(failed.view).toMatchObject({ step: 'failed', retry: true })
    expect(r.wallet.requests.some((q) => q.method === 'eth_signTypedData_v4')).toBe(false)
    expect(r.relay.posts).toHaveLength(0)
    expect(r.shop.log.find((q) => q.name === 'cancelCreditAuthorizations')?.body).toEqual({ salts: [`0x${'a1'.repeat(32)}`] })
  })

  it('signs nothing when the checkout can’t be kept', async () => {
    const r = rails({ trusted: DEDICATED, kind: 'managed', storage: memoryStorage((key) => key.includes('dcl-shop-checkout')) })
    await r.buy()
    await r.until('failed')
    expect(r.wallet.requests.some((q) => q.method === 'eth_signTypedData_v4')).toBe(false)
    expect(r.relay.posts).toHaveLength(0)
  })

  // Answers after a send, without the relay's evidence that nothing was sent: this relay's 504 (the
  // node took it but its answer was lost, or answered an error to the send), and the 500 JSON an
  // earlier version of this relay, or a transactions-server, answers after it sent.
  it.each([
    ['managed', 504],
    ['web3', 504],
    ['managed', 500],
    ['web3', 500]
  ] as const)('follows a %s wallet’s purchase the relay may have sent (%i), and never signs a second one for it', async (kind, failStatus) => {
    const r = rails({ trusted: DEDICATED, kind })
    r.relay.state.mode = 'fail-after-send'
    r.relay.state.failStatus = failStatus
    await r.buy()
    const pending = await r.until('pending')
    expect(r.events.at(-1)).toMatchObject({ state: 'pending' })
    // No TRY AGAIN, no cancel, no second send from the wallet.
    expect(r.shown.some((s) => s.view.step === 'failed')).toBe(false)
    expect(r.shop.log.some((q) => q.name === 'cancelCreditAuthorizations')).toBe(false)
    expect(r.wallet.sent).toHaveLength(0)
    pending.handlers.onClose()
    // Buying the same item again shows that purchase: the same operation, the same credit.
    const first = r.events.at(-1)!.operation
    const again = await r.shell.request('shop.buy', { v: SHOP_PROTOCOL, items: [{ contract: CONTRACT, itemId: String(ITEM), quantity: 1 }], method: 'credits' })
    expect(again).toMatchObject({ operation: first, state: 'pending' })
    expect(r.shown.at(-1)?.view.step).toBe('pending')
    expect(r.shop.log.filter((q) => q.name === 'authorizeCreditBatch')).toHaveLength(1)
    expect(r.wallet.requests.filter((q) => q.method === 'eth_signTypedData_v4')).toHaveLength(1)
    expect(r.relay.posts).toHaveLength(1)
    expect(r.wallet.sent).toHaveLength(0)
  })

  it('still treats a refusal the relay marks as not sent as one', async () => {
    // The relay's 400 with `"not_sent": true`. A managed wallet: the purchase fails with TRY AGAIN and
    // gives its credit back.
    const managed = rails({ trusted: DEDICATED, kind: 'managed' })
    managed.relay.state.mode = 'refuse'
    await managed.buy()
    expect((await managed.until('failed')).view).toMatchObject({ step: 'failed', retry: true })
    expect(managed.shop.log.find((q) => q.name === 'cancelCreditAuthorizations')?.body).toEqual({ salts: [`0x${'a1'.repeat(32)}`] })
    // A web3 wallet: the same, and it is never asked to pay the fee.
    const web3 = rails({ trusted: DEDICATED, kind: 'web3' })
    web3.relay.state.mode = 'refuse'
    await web3.buy()
    expect((await web3.until('failed')).view).toMatchObject({ step: 'failed', retry: true })
    expect(web3.shop.log.find((q) => q.name === 'cancelCreditAuthorizations')?.body).toEqual({ salts: [`0x${'a1'.repeat(32)}`] })
    expect(web3.wallet.sent).toHaveLength(0)
  })

  const asked = (r: ReturnType<typeof rails>, method: string) => r.wallet.requests.some((q) => q.method === method)

  it.each([
    ['on Polygon', 137],
    ['on another network', 1]
  ])('tells a web3 wallet %s that the fee-free way is unavailable, gives its Credits back and never opens it to pay', async (_, walletChain) => {
    const r = rails({ trusted: DEDICATED, kind: 'web3', walletChain })
    r.relay.state.mode = 'refuse'
    r.relay.state.refuseStatus = 503
    r.relay.state.refuseBody = { code: 'high_congestion', not_sent: true }
    r.chain.balance = async () => 10n ** 20n
    await r.buy()
    const failed = await r.until('failed')
    expect(failed.view).toMatchObject({ step: 'failed', retry: true, message: 'Fee-free checkout is unavailable right now. Nothing was bought. Try again later.' })
    expect(failed.view).not.toHaveProperty('switchTo')
    expect(r.shop.log.find((q) => q.name === 'cancelCreditAuthorizations')?.body).toEqual({ salts: [`0x${'a1'.repeat(32)}`] })
    expect([r.wallet.sent.length, asked(r, 'eth_sendTransaction'), asked(r, 'wallet_switchEthereumChain')]).toEqual([0, false, false])
    // Trying again reads the terms anew, and buys once the relay carries it.
    r.relay.state.mode = 'ok'
    failed.handlers.onRetry?.()
    ;(await r.until('confirm')).handlers.onConfirm?.()
    await r.until('success')
    expect(r.wallet.sent).toHaveLength(0)
  })

  it('tells an email account that the purchase didn’t go out, with no word of a fee or a wallet', async () => {
    const r = rails({ trusted: DEDICATED, kind: 'managed' })
    r.relay.state.mode = 'refuse'
    r.relay.state.refuseStatus = 503
    r.relay.state.refuseBody = { code: 'high_congestion', not_sent: true }
    await r.buy()
    const { message } = (await r.until('failed')).view as { message: string }
    expect(message).not.toMatch(/fee|wallet|network/i)
    expect(r.wallet.sent).toHaveLength(0)
  })

  it.each(['web3', 'managed'] as const)('tells a %s account nothing of the relay’s own funds, and gives its Credits back', async (kind) => {
    const r = rails({ trusted: DEDICATED, kind })
    r.relay.state.mode = 'refuse'
    r.relay.state.refuseBody = { error: 'invalid_transaction', message: 'Error simulating transaction: insufficient funds for gas' }
    await r.buy()
    const { message } = (await r.until('failed')).view as { message: string }
    expect(message).not.toMatch(/network fee|POL|enough|funds|wallet/i)
    expect([r.wallet.sent.length, asked(r, 'eth_sendTransaction'), asked(r, 'wallet_switchEthereumChain')]).toEqual([0, false, false])
    expect(r.shop.log.filter((q) => q.name === 'cancelCreditAuthorizations')).toHaveLength(1)
  })

  it.each(['web3', 'managed'] as const)('sends nothing from a %s wallet while the relay is off', async (kind) => {
    const r = rails({ trusted: DEDICATED, kind, gasless: false })
    await r.buy()
    expect((await r.until('failed')).view).toMatchObject({ step: 'failed', retry: true })
    expect([r.relay.posts.length, r.wallet.sent.length]).toEqual([0, 0])
  })

  it('says the account’s spent fee-free quota, and when it frees up, to a managed wallet', async () => {
    const r = rails({ trusted: DEDICATED, kind: 'managed' })
    r.relay.state.mode = 'refuse'
    r.relay.state.refuseStatus = 429
    r.relay.state.refuseBody = { error: 'quota_reached', message: 'Max amount of transactions reached for address. Quota: 30', quota: 30 }
    await r.buy()
    const failed = await r.until('failed')
    expect(failed.view).toMatchObject({
      step: 'failed',
      retry: true,
      message: "You've used all 30 fee-free transactions this account gets in 24 hours. Try again later."
    })
    expect(failed.view).not.toHaveProperty('switchTo')
  })

  it('gives a web3 wallet the relay’s own reason', async () => {
    const r = rails({ trusted: DEDICATED, kind: 'web3', walletChain: 1 })
    r.relay.state.mode = 'refuse'
    r.relay.state.refuseStatus = 429
    r.relay.state.refuseBody = { error: 'relay_budget_spent', message: 'The relay budget for today is spent' }
    await r.buy()
    const failed = await r.until('failed')
    expect(failed.view).toMatchObject({ step: 'failed', message: 'The shared fee-free limit for this operation has been reached. Try again later. Nothing was bought.' })
    expect(failed.view).not.toHaveProperty('switchTo')
    expect(r.wallet.sent).toHaveLength(0)
  })

  it('relays nothing when the hand-off isn’t kept: the signed purchase never leaves the browser', async () => {
    // Everything is kept until the record says the purchase was handed off.
    const r = rails({ trusted: DEDICATED, kind: 'managed', storage: memoryStorage((key, value) => key.includes(':record:') && value.includes('"status":"submitted"')) })
    await r.buy()
    await r.until('failed')
    expect(r.wallet.requests.some((q) => q.method === 'eth_signTypedData_v4')).toBe(true)
    expect(r.relay.posts).toHaveLength(0)
  })

  it('refuses to sign once the wallet moved to another account mid-purchase', async () => {
    const r = rails({ trusted: DEDICATED, kind: 'web3' })
    const send = r.wallet.request.bind(r.wallet)
    // The account changes right after the purchase reads it, before the signature is asked for.
    let reads = 0
    r.wallet.request = async (args) => {
      if (args.method === 'eth_accounts' && ++reads === 2) r.wallet.account = '0x' + '7'.repeat(40)
      return send(args)
    }
    await r.buy()
    await r.until('failed')
    expect([r.relay.posts.length, r.wallet.sent.length]).toEqual([0, 0])
  })
})
