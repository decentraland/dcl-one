import { describe, expect, it } from 'vitest'
import { formatEth, formatUsdAbout, shopEthereumChecks, type ShopEthereumFunds } from './shopEthereumFunds'

const MANA = 10n ** 18n
const ETH = 10n ** 18n
const milli = (n: number) => (BigInt(Math.round(n * 1e6)) * ETH) / 1_000_000n

describe('formatEth', () => {
  it('should cut a balance and round a fee up, at four decimals', () => {
    expect(formatEth(milli(0.02109), 'down')).toBe('0.021')
    expect(formatEth(milli(0.00111), 'up')).toBe('0.0012')
    expect(formatEth(milli(0.0012), 'up')).toBe('0.0012')
    expect(formatEth(1n, 'up')).toBe('0.0001')
  })

  it('should never read a small balance as zero', () => {
    expect(formatEth(1n, 'down')).toBe('< 0.0001')
    expect(formatEth(0n, 'down')).toBe('0')
  })

  it('should group whole ETH', () => {
    expect(formatEth(1250n * ETH + ETH / 2n, 'down')).toBe('1,250.5')
    expect(formatEth(3n * ETH, 'down')).toBe('3')
  })
})

describe('formatUsdAbout', () => {
  // $0.30 a MANA and $3,400.12345678 an ETH, at a price feed's eight decimals.
  const mana = { rate: 30_000_000n, decimals: 8 }
  const eth = { rate: 340_012_345_678n, decimals: 8 }

  it('should show an amount in USD, rounded up to the cent', () => {
    expect(formatUsdAbout(120n * MANA, mana)).toBe('≈ $36.00')
    expect(formatUsdAbout((16n * ETH) / 10_000n, eth)).toBe('≈ $5.45')
    expect(formatUsdAbout(4000n * MANA, mana)).toBe('≈ $1,200.00')
  })

  it('should show no USD without a rate or an amount', () => {
    expect(formatUsdAbout(120n * MANA, null)).toBeNull()
    expect(formatUsdAbout(120n * MANA, undefined)).toBeNull()
    expect(formatUsdAbout(0n, mana)).toBeNull()
  })
})

describe('shopEthereumChecks', () => {
  const funds = (over: Partial<ShopEthereumFunds> = {}): ShopEthereumFunds => ({
    mana: { needed: 120n * MANA, balance: 150n * MANA },
    eth: { likelyFee: milli(0.0012), maxFee: milli(0.0038), balance: milli(0.021) },
    ...over
  })

  it('should be ready when the account holds the price and the most the fee can be', () => {
    expect(shopEthereumChecks(funds())).toEqual({
      mana: { state: 'ready', detail: '120 needed · you have 150' },
      eth: { state: 'ready', detail: 'About 0.0012 ETH (up to 0.0038) · you have 0.021' },
      ready: true
    })
  })

  it('should be short on ETH below the most the fee can be, even above its likely figure', () => {
    const checks = shopEthereumChecks(funds({ eth: { likelyFee: milli(0.0012), maxFee: milli(0.0038), balance: milli(0.002) } }))
    expect(checks.eth).toEqual({ state: 'short', detail: 'About 0.0012 ETH (up to 0.0038) · you have 0.002' })
    expect(checks.ready).toBe(false)
  })

  it('should be ready with exactly the price and exactly the most the fee can be', () => {
    const checks = shopEthereumChecks(
      funds({ mana: { needed: 120n * MANA, balance: 120n * MANA }, eth: { likelyFee: 1n, maxFee: 5n, balance: 5n } })
    )
    expect(checks.ready).toBe(true)
  })

  it('should be short on MANA one wei below the price', () => {
    const checks = shopEthereumChecks(funds({ mana: { needed: 120n * MANA, balance: 120n * MANA - 1n } }))
    expect(checks.mana).toEqual({ state: 'short', detail: '120 needed · you have 119.99' })
    expect(checks.ready).toBe(false)
  })

  it('should show a failed read as not checked, never as ready', () => {
    const checks = shopEthereumChecks(
      funds({ mana: { needed: 120n * MANA, balance: null }, eth: { likelyFee: 1n, maxFee: 2n, balance: null } })
    )
    expect(checks.mana).toEqual({ state: 'unknown', detail: "We couldn't check your MANA on Ethereum" })
    expect(checks.eth).toEqual({ state: 'unknown', detail: "We couldn't check your ETH balance" })
    expect(checks.ready).toBe(false)
  })

  it("should show a fee it couldn't work out as not checked", () => {
    const checks = shopEthereumChecks(funds({ eth: null }))
    expect(checks.eth).toEqual({ state: 'unknown', detail: "We couldn't work out the network fee" })
    expect(checks.ready).toBe(false)
  })

  it('should round a price up and cut a balance', () => {
    const checks = shopEthereumChecks(funds({ mana: { needed: 120n * MANA + 1n, balance: MANA / 1000n } }))
    expect(checks.mana.detail).toBe('120.01 needed · you have < 0.01')
  })
})
