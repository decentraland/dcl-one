import { payInstead } from '@shop/checkout/lib/relay-refusal'
import { describe, expect, it } from 'vitest'

describe('when the relay turns a call down', () => {
  it.each([
    ['high_congestion', 'high-fees'],
    ['sale_price_too_low', 'too-low'],
    ['relay_call_too_large', 'too-large'],
    ['quota_reached', 'unavailable'],
    ['relay_budget_spent', 'unavailable'],
    [undefined, 'unavailable'],
  ])('should offer to pay for it after %s, as %s', (code, why) => {
    expect(payInstead({ notSent: true, code })).toBe(why)
  })

  it('should offer to pay when only the signed nonce went stale', () => {
    expect(payInstead({ notSent: true, code: 'invalid_transaction', reason: 'stale_meta_transaction_nonce' })).toBe('unavailable')
  })

  it.each([
    ['it may have been sent', { notSent: false, code: 'high_congestion' }],
    ['the relay only asked to wait', { notSent: true, code: 'rate_limited' }],
    ['the call itself would fail', { notSent: true, code: 'invalid_transaction' }],
  ])('should never offer to pay when %s', (_why, refusal) => {
    expect(payInstead(refusal)).toBeNull()
  })
})
