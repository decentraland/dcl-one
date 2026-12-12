// What an account needs to pay on Ethereum from its own address, as the checks dialog shows it: MANA on Ethereum for
// the price, and ETH for the network fee of every transaction the purchase sends. Each is ready, short, or not checked
// (a failed read is never shown as ready). Amounts are wei. A shown balance is cut, so it never reads above what the
// account holds; a shown price or fee is rounded up, so it never reads below what it can cost.
import { formatMana, formatManaPrice, formatUsd, manaUsdCentsCeil, type ManaUsdRate, type ManaWei } from '../../../shop/model/money'

export type ShopEthereumFunds = {
  /** The MANA the purchase takes, and the account's MANA on Ethereum: null when it couldn't be read. */
  mana: { needed: bigint; balance: bigint | null }
  /**
   * The network fee of every step together, about (`likelyFee`) and at most (`maxFee`), and the account's ETH: null
   * when it couldn't be read. Null as a whole when the fee couldn't be worked out.
   */
  eth: { likelyFee: bigint; maxFee: bigint; balance: bigint | null } | null
}

export type ShopEthereumCheckState = 'ready' | 'short' | 'unknown'

export type ShopEthereumCheck = { state: ShopEthereumCheckState; detail: string }

export type ShopEthereumCheckRows = { mana: ShopEthereumCheck; eth: ShopEthereumCheck; ready: boolean }

const WEI_PER_ETH = 10n ** 18n
/** Four decimals: 0.0001 ETH. */
const ETH_STEP = 10n ** 14n
const WEI_PER_CENT_MANA = 10n ** 16n

/**
 * ETH at four decimals, grouped, trailing zeros dropped ("0.0012", "1,250.5"). `down` for a balance, `up` for a fee. A
 * balance under 0.0001 is not zero, so it reads "< 0.0001".
 */
export function formatEth(wei: bigint, round: 'down' | 'up'): string {
  if (wei <= 0n) return '0'
  const steps = round === 'up' ? (wei + ETH_STEP - 1n) / ETH_STEP : wei / ETH_STEP
  if (steps === 0n) return '< 0.0001'
  const shown = steps * ETH_STEP
  const whole = (shown / WEI_PER_ETH).toLocaleString('en-US')
  const fraction = (shown % WEI_PER_ETH).toString().padStart(18, '0').slice(0, 4).replace(/0+$/, '')
  return fraction ? `${whole}.${fraction}` : whole
}

/**
 * USD per whole MANA or ETH (both have 18 decimals), scaled by 10^decimals: a price feed's answer, as the marketplace
 * contracts' MANA/USD and ETH/USD aggregators give it.
 */
export type ShopUsdRate = ManaUsdRate

/** The rates a purchase on Ethereum shows its amounts in USD with. Without one, its amounts show no USD. */
export type ShopEthereumUsd = { mana?: ShopUsdRate | null; eth?: ShopUsdRate | null }

/**
 * An amount in USD beside its MANA or ETH figure ("≈ $36.00"), rounded up to the cent like a price. Null without a
 * rate, for nothing, or when it can't be priced: no USD figure is shown that wasn't worked out from a rate.
 */
export function formatUsdAbout(wei: bigint, rate: ShopUsdRate | null | undefined): string | null {
  if (!rate || wei <= 0n) return null
  const cents = manaUsdCentsCeil(wei as ManaWei, rate)
  return cents === null ? null : `≈ ${formatUsd(cents)}`
}

/** A MANA balance cut to two decimals; under a hundredth it reads "< 0.01". */
function manaBalance(wei: bigint): string {
  if (wei > 0n && wei < WEI_PER_CENT_MANA) return '< 0.01'
  return formatMana(wei as ManaWei, { group: true, decimals: 2 })
}

function manaCheck({ needed, balance }: ShopEthereumFunds['mana']): ShopEthereumCheck {
  if (balance === null) return { state: 'unknown', detail: "We couldn't check your MANA on Ethereum" }
  return {
    state: balance >= needed ? 'ready' : 'short',
    detail: `${formatManaPrice(needed as ManaWei)} needed · you have ${manaBalance(balance)}`
  }
}

function ethCheck(eth: ShopEthereumFunds['eth']): ShopEthereumCheck {
  if (eth === null) return { state: 'unknown', detail: "We couldn't work out the network fee" }
  if (eth.balance === null) return { state: 'unknown', detail: "We couldn't check your ETH balance" }
  const fee = `About ${formatEth(eth.likelyFee, 'up')} ETH (up to ${formatEth(eth.maxFee, 'up')})`
  return {
    // A node takes a transaction only when the balance covers its most, so that is the figure checked.
    state: eth.balance >= eth.maxFee ? 'ready' : 'short',
    detail: `${fee} · you have ${formatEth(eth.balance, 'down')}`
  }
}

/** The two rows of the checks dialog, and whether the purchase can go on. */
export function shopEthereumChecks(funds: ShopEthereumFunds): ShopEthereumCheckRows {
  const mana = manaCheck(funds.mana)
  const eth = ethCheck(funds.eth)
  return { mana, eth, ready: mana.state === 'ready' && eth.state === 'ready' }
}
