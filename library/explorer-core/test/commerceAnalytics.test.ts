import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { listenForShellCommerce, shellCommerceMessage, trackShop } from '../features/shop/commerceAnalytics'
import { commerceWire } from '../features/shop/commerceContract.generated'
import { pending, sessionId } from '../lib/analytics'

vi.mock('../lib/shell', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/shell')>(),
  inShell: true
}))

const ACCOUNT = '0x' + 'aa'.repeat(20)
const post = (data: unknown, origin = location.origin) => {
  window.dispatchEvent(new MessageEvent('message', { source: window.parent, origin, data }))
}

describe('hosted commerce analytics', () => {
  it('uses the engine contract without projection drift', () => {
    const source = resolve(__dirname, '../../../rendering/bevy-explorer/source/crates/analytics/src/commerce_wire.json')
    expect(commerceWire).toEqual(JSON.parse(readFileSync(source, 'utf8')))
  })

  it('projects private fields out before the shell sends the message', () => {
    expect(shellCommerceMessage(ACCOUNT, 'Shop Completed Purchase', {
      items_count: 2, payment_type: 'mana', wallet: ACCOUNT, email: 'private@example.invalid',
      order_id: 123, transaction_hash: 'private', partial: ACCOUNT
    }).properties).toEqual({ items_count: 2, payment_type: 'mana' })
  })

  it('does not queue unrecognized names, malformed receipts, or private input from the shell', () => {
    const from = pending().length
    const dispose = listenForShellCommerce(ACCOUNT)
    const message = shellCommerceMessage(ACCOUNT, 'Shop Started Purchase', {})
    try {
      post({ ...message, event: 'Shop--Started_PURCHASE ' })
      post({ ...message, event: 'Unknown purchase type' })
      post({ ...message, properties: [ACCOUNT] })
      expect(pending().slice(from)).toEqual([])
      post({ ...message, properties: { payment_type: 'mana', email: 'private@example.invalid' } })
      expect(pending().slice(from)).toMatchObject([{
        event: 'Shop Started Purchase',
        properties: { payment_type: 'mana', platform: 'explorer', session_id: sessionId() }
      }])
      expect(pending().at(-1)?.properties).not.toHaveProperty('email')
    } finally {
      dispose?.()
    }
  })

  it('uses the receipt contract for the HUD-only fallback', () => {
    trackShop('credits_buy_fallback_web', { source: 'shop', reason: 'checkout_unavailable', wallet: ACCOUNT })
    expect(pending().at(-1)?.properties).toEqual({
      source: 'shop', reason: 'checkout_unavailable', platform: 'explorer', session_id: sessionId()
    })
  })

  it('queues only the current account’s consent-routed aggregate fields', () => {
    const first = pending().length
    const dispose = listenForShellCommerce(ACCOUNT)
    try {
      const completion = shellCommerceMessage(ACCOUNT, 'Shop Completed Purchase', {
        items_count: 2,
        payment_type: 'credits',
        partial: false,
        no_crypto_step: ACCOUNT,
        items: ['private purchase'],
        transaction_hash: 'example transaction',
        order_id: 'example order',
        wallet: ACCOUNT,
        platform: 'override'
      })
      post(completion, 'https://other.invalid')
      post({ ...completion, account: 'different-account' })
      post({ ...completion, event: 'Custom Payment Payload' })
      post(completion)
      expect(pending().slice(first)).toMatchObject([
        { event: 'Shop Completed Purchase' }
      ])
      expect(pending().at(-1)?.properties).toEqual({
        items_count: 2, payment_type: 'credits', partial: false, platform: 'explorer', session_id: sessionId()
      })

      post(shellCommerceMessage(ACCOUNT, 'Shop Completed Buy Credits', {
        credits: 40, pack_usd: 'masked_123', provider: 'pi_example_id', order_id: 'example order'
      }))
      expect(pending().at(-1)?.properties).toEqual({ credits: 40, platform: 'explorer', session_id: sessionId() })

      post(shellCommerceMessage(ACCOUNT, 'Shop Buy Credits Pending', {
        step: 'poll_timeout', pack_usd: 5.99, provider: 'pi_example_id'
      }))
      expect(pending().at(-1)?.properties).toEqual({ step: 'poll_timeout', pack_usd: 5.99, platform: 'explorer', session_id: sessionId() })

      post(shellCommerceMessage(ACCOUNT, 'credits_purchase_retry_clicked', {
        checkout_source: 'cart', order_id: 'example order', wallet: ACCOUNT
      }))
      expect(pending().at(-1)?.properties).toEqual({ checkout_source: 'cart', platform: 'explorer', session_id: sessionId() })
    } finally {
      dispose?.()
    }
  })

  it('leaves the direct HUD fallback event outside the shell protocol', () => {
    const from = pending().length
    const dispose = listenForShellCommerce(ACCOUNT)
    try {
      const message = shellCommerceMessage(ACCOUNT, 'credits_topup_opened', { source: 'shop', reason: 'checkout_unavailable' })
      post({ ...message, event: 'credits_buy_fallback_web' })
      expect(pending().slice(from)).toEqual([])
    } finally {
      dispose?.()
    }
  })
})
