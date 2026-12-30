import { payInstead } from '@shop/checkout/lib/relay-refusal'
import { switchChain } from '@shop/checkout/chain/wallet-network'
import { describe, expect, it, vi } from 'vitest'

describe('when the relay turns a call down', () => {
  it.each([
    ['high_congestion', 'high-fees'],
    ['sale_price_too_low', 'too-low'],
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

describe('when the wallet is asked to switch networks', () => {
  const walletOn = (from: number, onSwitch: () => number | Promise<never>) => {
    let chain = from
    const request = vi.fn(async ({ method }: { method: string }) => {
      if (method === 'eth_chainId') return `0x${chain.toString(16)}`
      chain = await onSwitch()
      return null
    })
    return { request }
  }
  const asked = (wallet: { request: ReturnType<typeof vi.fn> }) => wallet.request.mock.calls.filter(([call]) => call.method !== 'eth_chainId').length

  it('should say it is done once the wallet is there', async () => {
    expect(await switchChain(walletOn(1, () => 137), 137)).toBe('done')
  })

  it('should ask nothing of a wallet that is there already', async () => {
    const wallet = walletOn(137, () => 137)
    expect(await switchChain(wallet, 137)).toBe('done')
    expect(asked(wallet)).toBe(0)
  })

  it('should tell a user who declined from a wallet that cannot switch', async () => {
    const throwing = (code: number) => () => Promise.reject(Object.assign(new Error('no'), { code }))
    expect(await switchChain(walletOn(1, throwing(4001)), 137)).toBe('refused')
    expect(await switchChain(walletOn(1, throwing(4200)), 137)).toBe('unavailable')
  })

  it('should ask nothing of a wallet that never says which network it is on', async () => {
    const request = vi.fn(() => new Promise<never>(() => {}))
    expect(await switchChain({ request }, 137, 5)).toBe('unavailable')
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('should not take the answer of a wallet that stayed where it was', async () => {
    expect(await switchChain(walletOn(1, () => 1), 137)).toBe('unavailable')
  })
})
