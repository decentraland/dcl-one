// A card or panel price, as the Shop's card rule (library/shop discovery/cardPrice) decided it: credits with
// their mark (or, `coin="full"`, the design's full-colour Credits coin) and, on a sale, the price before it struck
// through after them; MANA with the MANA mark of its network (Polygon unless `network` says Ethereum, as a NAME's
// resale does); or the reason there is no price.

import { ShopManaMark } from '@dcl/one-ui'
import { formatCredits, formatCreditsFull } from '@shop/checkout/lib/currency'
import { CreditMark } from '@shop-host'
import type { CardPrice } from '@shop/discovery/cardPrice'
import { formatMana, formatManaCardPrice } from '@shop/model/money'
import creditsCoin from '../assets/modal/credits-coin.svg'
import styles from './PriceTag.module.css'

export function PriceTag({
  price,
  size = 16,
  coin = 'mark',
  network = 'polygon',
}: {
  price: CardPrice
  size?: number
  coin?: 'mark' | 'full'
  network?: 'ethereum' | 'polygon'
}): React.JSX.Element {
  const manaMark = <ShopManaMark size={size} network={network} className={styles.mark} />
  switch (price.kind) {
    case 'credits':
      return (
        <span title={`${formatCreditsFull(price.credits)} Credits`}>
          {coin === 'full' ? <img src={creditsCoin} alt="" width={size} height={size} /> : <CreditMark size={size} />}
          {formatCredits(price.credits)}
          {price.compareAt != null && (
            <s className={styles.was} title={`Was ${formatCreditsFull(price.compareAt)} Credits`}>
              <span className={styles.hidden}> Was </span>
              {formatCredits(price.compareAt)}
            </s>
          )}
        </span>
      )
    case 'mana': {
      // Two decimals at most, rounded up, and an amount under 0.01 by its first two digits, so 1.239 reads 1.24 and
      // 0.001 MANA is not free; the exact amount stays in the title.
      return (
        <span className={styles.amount} title={`${formatMana(price.mana, { group: true })} MANA`}>
          {manaMark}
          {formatManaCardPrice(price.mana)}
        </span>
      )
    }
    case 'manaAtCheckout':
      return (
        <span>
          {manaMark}
          MANA
        </span>
      )
    case 'creditsUnavailable':
      return <span>Price unavailable</span>
    case 'soldOut':
      return <span>Sold out</span>
    case 'notForSale':
      return <span>Not for sale</span>
  }
}

/** Whether the buyer can buy this primary sale here, with credits (the in-world Shop's rail). */
export const buyableInWorld = (price: CardPrice): boolean => price.kind === 'credits'
