// What may happen to the buyer's wallet while a purchase runs, and the check that a purchase whose approval it gave ends
// there. The Shop server, the chain, the relay and the wallet are the checkout's fakes.
import { expect, vi } from 'vitest'
import type { createFakeChain, createFakeLocks, createFakeRelay, createFakeShop } from '@dcl/one-ui/apps/shop/checkout/fakes'
import { createFakeWallet } from '@dcl/one-ui/apps/shop/checkout/fakes'
import type { ManaEvidence } from '@dcl/one-ui/apps/shop/checkout/chain/manaEvidence'
import type { ShopOperationEvent } from '@dcl/one-ui/apps/shop/shopProtocol'
import { BOOK } from '@shop/payment/fixtures'
import type { ShellPurchaseHandlers } from '../shell/shop/purchase'

const BUYER = BOOK.buyer.toLowerCase()

/** The fakes a purchase runs against, as each test file makes them. */
interface World {
  chain: ReturnType<typeof createFakeChain>
  relay: ReturnType<typeof createFakeRelay>
  shop: ReturnType<typeof createFakeShop>
  wallet: ReturnType<typeof createFakeWallet>
  evidence: ManaEvidence
}
interface Page {
  events: ShopOperationEvent[]
  locks: ReturnType<typeof createFakeLocks>
  until(step: 'authorize'): Promise<{ handlers: ShellPurchaseHandlers }>
}

export const isPrompt = ({ method }: { method: string }) => /^eth_sign|^eth_send/.test(method)
/** What may happen to the buyer's wallet while a step is up, with the same account on it afterwards: every wallet there was. */
export const WALLET_CHANGES: [string, (w: World) => World['wallet'][]][] = [
  [
    'another wallet with the same account',
    (w) => {
      const before = w.wallet
      w.wallet = createFakeWallet({ account: BUYER })
      return [before, w.wallet]
    }
  ],
  [
    'an account that goes and comes back',
    (w) => {
      w.wallet.emit('accountsChanged', [BOOK.creator])
      w.wallet.emit('accountsChanged', [BUYER])
      return [w.wallet]
    }
  ],
  [
    'a wallet that disconnects',
    (w) => {
      w.wallet.emit('disconnect')
      return [w.wallet]
    }
  ]
]

/**
 * Changes the buyer's wallet right after the `at`th answer the purchase waits on from here: the chain's, the
 * wallet's, the relay's, the server's or a lock's. `asked` is what it asked or sent, in order, with the change among it.
 */
function changeAfter(w: World, p: Page, at: number, change: (w: World) => World['wallet'][]) {
  const asked: string[] = []
  let answers = 0
  const told = () => {
    if (++answers !== at) return
    asked.push('changed')
    // The wallet that came is watched too.
    for (const wallet of change(w)) if (!watched.has(wallet)) watch(wallet)
  }
  const after = <A extends unknown[], R>(fn: (...args: A) => Promise<R>, name: (...args: A) => string | null = () => null) =>
    async (...args: A): Promise<R> => {
      const what = name(...args)
      if (what) asked.push(what)
      try {
        return await fn(...args)
      } finally {
        told()
      }
    }
  const watched = new Set<World['wallet']>()
  const watch = (wallet: World['wallet']) => {
    watched.add(wallet)
    wallet.request = after(wallet.request.bind(wallet) as (args: { method: string }) => Promise<unknown>, (args) => (isPrompt(args) ? 'prompt' : null)) as typeof wallet.request
  }
  watch(w.wallet)
  const each = (target: object, names: string[]) => {
    const on = target as Record<string, ((...args: unknown[]) => Promise<unknown>) | undefined>
    for (const name of names) if (on[name]) on[name] = after(on[name].bind(target))
  }
  each(w.chain, ['call', 'callAt', 'code', 'receipt', 'finalizedTime'])
  each(w.evidence, ['finalized', 'nonceAt', 'executions', 'transaction', 'receipt', 'finalizedTime'])
  // Asked of the server or sent to the relay: the change lands while the request is out.
  const out = (list: unknown[], name: (request: unknown) => string) => {
    const push = list.push.bind(list)
    list.push = (...requests) => {
      asked.push(...requests.map(name))
      queueMicrotask(told)
      return push(...requests)
    }
  }
  out(w.shop.log, (request) => (request as { name: string }).name)
  out(w.relay.posts, (body) => `post:${(body as { transactionData: { params: string[] } }).transactionData.params[0]!.toLowerCase()}`)
  const request = p.locks.request.bind(p.locks) as (...args: unknown[]) => Promise<unknown>
  p.locks.request = ((...args: unknown[]) => {
    const run = args.at(-1) as (lock: unknown) => unknown
    return request(...args.slice(0, -1), (lock: unknown) => {
      queueMicrotask(told)
      return run(lock)
    })
  }) as typeof p.locks.request
  return asked
}

/**
 * AUTHORIZE on a new page, over and over, with the wallet changed one answer later each time, until the change comes only
 * once the sale (to `sale`) went: that one is bought. Every earlier one ends cancelled with nothing held, and after the
 * change nothing is asked of a wallet, sent or reserved. Answers how many those were.
 */
export async function heldThroughout(start: () => Promise<{ w: World; p: Page }>, sale: string, change: (w: World) => World['wallet'][]) {
  let cancelled = 0
  for (let at = 1; ; at++) {
    const { w, p } = await start()
    const step = await p.until('authorize')
    const asked = changeAfter(w, p, at, change)
    step.handlers.onAuthorize?.()
    await vi.waitFor(() => expect(['cancelled', 'succeeded', 'failed']).toContain(p.events.at(-1)?.state), { timeout: 3000 })
    const changed = asked.indexOf('changed')
    const went = asked.indexOf(`post:${sale}`)
    const sold = went >= 0 && (changed < 0 || went < changed)
    expect({ at, asked, state: p.events.at(-1)?.state }).toMatchObject({ state: sold ? 'succeeded' : 'cancelled' })
    if (sold) return cancelled
    cancelled++
    await vi.waitFor(() => expect([...p.locks.held]).toEqual([]))
    expect({ at, after: asked.slice(changed + 1).filter((what) => what === 'prompt' || what.startsWith('post:') || what === 'authorizeCreditBatch') }).toEqual({ at, after: [] })
  }
}
