import { describe, expect, it } from 'vitest'
import { formatEth, formatEthFee, formatUsdAbout, shopEthereumChecks, youHave, type ShopEthereumFunds } from './shopEthereumFunds'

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

  it('should carry a fee rounded up into the whole', () => {
    expect(formatEth(milli(0.99995), 'up')).toBe('1')
    expect(formatEth(ETH - 1n, 'up')).toBe('1')
    expect(formatEth(ETH - 1n, 'down')).toBe('0.9999')
  })

  it('should show more decimals when asked', () => {
    expect(formatEth(milli(0.00101), 'up', 5)).toBe('0.00101')
    expect(formatEth(milli(0.001059), 'down', 5)).toBe('0.00105')
    expect(formatEth(1n, 'down', 5)).toBe('< 0.00001')
  })
})

describe('formatEthFee', () => {
  describe('when it replaces a most already confirmed', () => {
    it('should take the decimals that tell the two apart, for both', () => {
      // 0.00101 then 0.00104: both read "0.0011" at four decimals.
      const shown = formatEthFee({ likely: milli(0.001), max: milli(0.00104) }, milli(0.021), milli(0.00101))
      expect(shown).toEqual({ likely: '0.001', max: '0.00104', held: '0.021', decimals: 5, likelyWei: milli(0.001), maxWei: milli(0.00104) })
      expect(formatEth(milli(0.00101), 'up', shown.decimals)).toBe('0.00101')
    })

    it('should keep a covering balance reading as covering, and the about figure at or below the most', () => {
      const shown = formatEthFee({ likely: milli(0.00103), max: milli(0.00104) }, milli(0.001045), milli(0.00101))
      expect(shown.max).toBe('0.00104')
      expect(Number(shown.held)).toBeGreaterThanOrEqual(Number(shown.max))
      expect(Number(shown.likely)).toBeLessThanOrEqual(Number(shown.max))
    })

    it('should keep four decimals when they already tell the two apart', () => {
      expect(formatEthFee({ likely: milli(0.0016), max: milli(0.0051) }, milli(0.021), milli(0.0038)).decimals).toBe(4)
    })
  })

  it('should keep four decimals when they already read right', () => {
    expect(formatEthFee({ likely: milli(0.0012), max: milli(0.0038) }, milli(0.021))).toEqual({
      likely: '0.0012',
      max: '0.0038',
      held: '0.021',
      decimals: 4,
      likelyWei: milli(0.0012),
      maxWei: milli(0.0038)
    })
  })

  it('should add decimals until a balance that covers the most reads as covering it', () => {
    expect(formatEthFee({ likely: milli(0.0009), max: milli(0.00101) }, milli(0.00105))).toEqual({
      likely: '0.0009',
      max: '0.00101',
      held: '0.00105',
      decimals: 5,
      likelyWei: milli(0.0009),
      maxWei: milli(0.00101)
    })
    // Covering by one wei: every decimal it takes.
    expect(formatEthFee({ likely: 1n, max: ETH / 3n }, ETH / 3n)).toMatchObject({ max: '0.333333333333333333', held: '0.333333333333333333' })
  })

  it('should give the amounts its figures read, rounded up as they are', () => {
    // 0.00201 reads 0.0021 at four decimals; 0.0038001 reads 0.0039.
    expect(formatEthFee({ likely: milli(0.00201), max: 3_800_100_000_000_000n }, milli(0.021))).toMatchObject({ likely: '0.0021', likelyWei: milli(0.0021), max: '0.0039', maxWei: milli(0.0039) })
  })

  it('should not read the about figure above the most', () => {
    expect(formatEthFee({ likely: milli(0.00101), max: milli(0.00101) }, milli(0.00105))).toMatchObject({ likely: '0.00101', max: '0.00101' })
  })

  it('should keep four decimals for a balance below the most, which reads below it there', () => {
    expect(formatEthFee({ likely: milli(0.0009), max: milli(0.00101) }, milli(0.00100))).toMatchObject({ max: '0.0011', held: '0.001', decimals: 4 })
  })
})

describe('formatUsdAbout', () => {
  // $0.30 a MANA and $3,400.12345678 an ETH, at a price feed's eight decimals.
  const mana = { rate: 30_000_000n, decimals: 8 }
  const eth = { rate: 340_012_345_678n, decimals: 8 }

  it('should show an amount in USD, rounded up to the cent', () => {
    expect(formatUsdAbout(120n * MANA, mana)).toBe('≈\u00a0$36.00')
    expect(formatUsdAbout((16n * ETH) / 10_000n, eth)).toBe('≈\u00a0$5.45')
    expect(formatUsdAbout(4000n * MANA, mana)).toBe('≈\u00a0$1,200.00')
  })

  it('should show no USD without a rate or an amount', () => {
    expect(formatUsdAbout(120n * MANA, null)).toBeNull()
    expect(formatUsdAbout(120n * MANA, undefined)).toBeNull()
    expect(formatUsdAbout(0n, mana)).toBeNull()
  })

  it('should show no USD for a rate of zero or below, never "$0.00"', () => {
    expect(formatUsdAbout(ETH, { rate: 0n, decimals: 8 })).toBeNull()
    expect(formatUsdAbout(ETH, { rate: -1n, decimals: 8 })).toBeNull()
  })

  it('should round a single wei up to a cent', () => {
    expect(formatUsdAbout(1n, eth)).toBe('≈\u00a0$0.01')
  })
})

describe('youHave', () => {
  it('should keep what the account has whole, a row breaking only before the dot or before "you"', () => {
    expect(youHave('0.05').split(' ')).toEqual(['', '·', 'you\u00a0have\u00a00.05'])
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
      mana: { state: 'ready', detail: '120 needed · you\u00a0have\u00a0150' },
      eth: { state: 'ready', detail: 'About 0.0012 ETH\nUp to 0.0038 ETH · you\u00a0have\u00a00.021' },
      ready: true
    })
  })

  it('should be short on ETH below the most the fee can be, even above its likely figure', () => {
    const checks = shopEthereumChecks(funds({ eth: { likelyFee: milli(0.0012), maxFee: milli(0.0038), balance: milli(0.002) } }))
    expect(checks.eth).toEqual({ state: 'short', detail: 'About 0.0012 ETH\nUp to 0.0038 ETH · you\u00a0have\u00a00.002' })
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
    expect(checks.mana).toEqual({ state: 'short', detail: '120 needed · you\u00a0have\u00a0119.99' })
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

  it('should read a ready row as ready where the figures would round past each other', () => {
    const checks = shopEthereumChecks(
      funds({
        mana: { needed: milli(1.001), balance: milli(1.005) },
        eth: { likelyFee: milli(0.0009), maxFee: milli(0.00101), balance: milli(0.00105) }
      })
    )
    expect(checks.mana).toEqual({ state: 'ready', detail: '1.001 needed · you\u00a0have\u00a01.005' })
    expect(checks.eth).toEqual({ state: 'ready', detail: 'About 0.0009 ETH\nUp to 0.00101 ETH · you\u00a0have\u00a00.00105' })
    expect(checks.ready).toBe(true)
  })

  it('should keep a short row short at its usual decimals', () => {
    const checks = shopEthereumChecks(funds({ mana: { needed: milli(1.005), balance: milli(1.001) } }))
    expect(checks.mana).toEqual({ state: 'short', detail: '1.01 needed · you\u00a0have\u00a01' })
  })

  it('should be not ready with one row ready and the other not checked', () => {
    const manaUnknown = shopEthereumChecks(funds({ mana: { needed: 120n * MANA, balance: null } }))
    expect([manaUnknown.mana.state, manaUnknown.eth.state, manaUnknown.ready]).toEqual(['unknown', 'ready', false])
    const feeUnknown = shopEthereumChecks(funds({ eth: null }))
    expect([feeUnknown.mana.state, feeUnknown.eth.state, feeUnknown.ready]).toEqual(['ready', 'unknown', false])
  })

  it('should round a price up and cut a balance', () => {
    const checks = shopEthereumChecks(funds({ mana: { needed: 120n * MANA + 1n, balance: MANA / 1000n } }))
    expect(checks.mana.detail).toBe('120.01 needed · you\u00a0have\u00a0< 0.01')
  })

  describe('when ETH/USD is known', () => {
    const ethUsd = { rate: 340_012_345_678n, decimals: 8 }

    it('should show the likely fee in USD too, rounded up to the cent, right after it, and the most on a line of its own', () => {
      expect(shopEthereumChecks(funds(), { ethUsd }).eth).toEqual({ state: 'ready', detail: 'About 0.0012 ETH (≈\u00a0$4.09)\nUp to 0.0038 ETH · you\u00a0have\u00a00.021' })
      const short = shopEthereumChecks(funds({ eth: { likelyFee: milli(0.0012), maxFee: milli(0.0038), balance: milli(0.002) } }), { ethUsd })
      expect(short.eth).toEqual({ state: 'short', detail: 'About 0.0012 ETH (≈\u00a0$4.09)\nUp to 0.0038 ETH · you\u00a0have\u00a00.002' })
    })

    // The figure beside the dollars reads rounded up: the dollars are worked out from it as it reads, never from the fee
    // before rounding, which can read cents apart ("0.0021" beside the dollars of 0.00201).
    const ETH_FIGURE = /^About ([\d,.]+) ETH(?: \((≈\s\$[\d,.]+)\))?/
    const figureWei = (figure: string) => {
      const [whole, fraction = ''] = figure.replace(/,/g, '').split('.')
      return BigInt(whole!) * ETH + BigInt(fraction.padEnd(18, '0'))
    }
    it.each([
      ['an email account', false],
      ["a wallet's", true]
    ])('should convert exactly the ETH figure the dollars sit beside, for %s fee', (_who, walletFee) => {
      const rates = [ethUsd, { rate: 199_999_999_999n, decimals: 8 }, { rate: 1_234_56n, decimals: 2 }]
      const fees = [milli(0.00201), milli(0.0012), 1_234_567_890_123n, milli(0.000099), milli(1.23456)]
      const balances = [milli(0.0004), milli(0.0021), milli(0.002011), milli(5)]
      let compared = 0
      for (const rate of rates)
        for (const likelyFee of fees)
          for (const balance of balances) {
            const detail = shopEthereumChecks(funds({ eth: { likelyFee, maxFee: likelyFee * 3n, balance } }), { walletFee, ethUsd: rate }).eth.detail
            const [, figure, usd] = ETH_FIGURE.exec(detail) ?? []
            expect(figure, detail).toBeDefined()
            expect(usd, detail).toBe(formatUsdAbout(figureWei(figure!), rate))
            compared++
          }
      expect(compared).toBe(rates.length * fees.length * balances.length)
    })

    it("should show it beside a wallet's likely fee", () => {
      const checks = shopEthereumChecks(funds({ eth: { likelyFee: milli(0.0012), maxFee: milli(0.0038), balance: milli(0.0004) } }), { walletFee: true, ethUsd })
      expect(checks.eth).toEqual({ state: 'short', detail: 'About 0.0012 ETH (≈\u00a0$4.09) · you\u00a0have\u00a00.0004' })
    })

    it('should show the ETH alone without a rate, and say nothing in USD of what it could not read', () => {
      expect(shopEthereumChecks(funds(), { ethUsd: null }).eth.detail).toBe('About 0.0012 ETH\nUp to 0.0038 ETH · you\u00a0have\u00a00.021')
      expect(shopEthereumChecks(funds(), { ethUsd: { rate: 0n, decimals: 8 } }).eth.detail).toBe('About 0.0012 ETH\nUp to 0.0038 ETH · you\u00a0have\u00a00.021')
      expect(shopEthereumChecks(funds(), { walletFee: true, ethUsd: null }).eth.detail).toBe('About 0.0012 ETH · you\u00a0have\u00a00.021')
      expect(shopEthereumChecks(funds({ eth: null }), { ethUsd }).eth.detail).toBe("We couldn't work out the network fee")
      expect(shopEthereumChecks(funds({ eth: { likelyFee: milli(0.0012), maxFee: milli(0.0038), balance: null } }), { ethUsd }).eth.detail).toBe("We couldn't check your ETH balance")
    })
  })

  describe('when a connected wallet pays it in POL', () => {
    const pol = { walletFee: true, feeToken: 'POL' as const }
    const polUsd = { rate: 5_600_000n, decimals: 8 }
    const eth = { likelyFee: milli(0.3), maxFee: milli(0.3), balance: milli(2.4) }

    it('should name POL, with the dollars and the balance', () => {
      expect(shopEthereumChecks(funds({ eth }), { ...pol, ethUsd: polUsd }).eth).toEqual({ state: 'ready', detail: 'About 0.3 POL (≈\u00a0$0.02) · you\u00a0have\u00a02.4' })
      expect(shopEthereumChecks(funds({ eth: { ...eth, balance: 0n } }), pol).eth).toEqual({ state: 'short', detail: 'About 0.3 POL · you\u00a0have\u00a00' })
      expect(shopEthereumChecks(funds({ eth: { ...eth, balance: null } }), pol).eth.detail).toBe("We couldn't check your POL balance")
    })

    it('should say that it is under a cent, which only ETH rounds up', () => {
      const small = { ...eth, likelyFee: milli(0.018) }
      expect(shopEthereumChecks(funds({ eth: small }), { ...pol, ethUsd: polUsd }).eth.detail).toBe('About 0.018 POL (less than $0.01) · you\u00a0have\u00a02.4')
      expect(shopEthereumChecks(funds({ eth: small }), { walletFee: true, ethUsd: polUsd }).eth.detail).toBe('About 0.018 ETH (≈\u00a0$0.01) · you\u00a0have\u00a02.4')
    })

    it.each([
      ['just under a cent', milli(0.009), 'less than $0.01'],
      ['exactly a cent', milli(0.01), '≈\u00a0$0.01'],
      ['just over a cent', milli(0.011), '≈\u00a0$0.02']
    ])('should tell %s', (_, likelyFee, says) => {
      const oneDollar = { rate: 100_000_000n, decimals: 8 }
      expect(shopEthereumChecks(funds({ eth: { likelyFee, maxFee: likelyFee, balance: milli(2) } }), { ...pol, ethUsd: oneDollar }).eth.detail).toContain(`(${says})`)
    })
  })

  describe('when a connected wallet sends it', () => {
    const wallet = { walletFee: true }

    it('should be ready with the fee it is likely to cost, below the most, and show that fee alone', () => {
      const checks = shopEthereumChecks(funds({ eth: { likelyFee: milli(0.0012), maxFee: milli(0.0038), balance: milli(0.002) } }), wallet)
      expect(checks.eth).toEqual({ state: 'ready', detail: 'About 0.0012 ETH · you\u00a0have\u00a00.002' })
      expect(checks.ready).toBe(true)
    })

    it('should be ready with exactly the likely fee, and short one wei below it', () => {
      expect(shopEthereumChecks(funds({ eth: { likelyFee: 5n, maxFee: 9n, balance: 5n } }), wallet).eth.state).toBe('ready')
      expect(shopEthereumChecks(funds({ eth: { likelyFee: 5n, maxFee: 9n, balance: 4n } }), wallet).eth.state).toBe('short')
    })

    it('should keep a short balance reading below the fee', () => {
      const checks = shopEthereumChecks(funds({ eth: { likelyFee: milli(0.00101), maxFee: milli(0.003), balance: milli(0.00099) } }), wallet)
      expect(checks.eth).toEqual({ state: 'short', detail: 'About 0.0011 ETH · you\u00a0have\u00a00.0009' })
      expect(checks.ready).toBe(false)
    })

    it('should read a covering balance as covering where the figures would round past each other', () => {
      const checks = shopEthereumChecks(funds({ eth: { likelyFee: milli(0.00101), maxFee: milli(0.003), balance: milli(0.00105) } }), wallet)
      expect(checks.eth).toEqual({ state: 'ready', detail: 'About 0.00101 ETH · you\u00a0have\u00a00.00105' })
    })

    it('should still show what it could not read as not checked', () => {
      expect(shopEthereumChecks(funds({ eth: null }), wallet).eth.state).toBe('unknown')
      expect(shopEthereumChecks(funds({ eth: { likelyFee: 1n, maxFee: 2n, balance: null } }), wallet).eth.state).toBe('unknown')
    })
  })
})
