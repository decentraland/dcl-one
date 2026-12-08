// A card or panel price, as the Shop's card rule decides it (library/shop discovery/cardPrice): Credits with their mark (or the full-colour coin for 'full'), and on a sale the price before it struck through; MANA with its network's mark (Polygon unless `network` says Ethereum); or the reason there is no price.

import { ShopManaMark } from '@dcl/one-ui'
import { formatCredits, formatCreditsFull } from '@shop/checkout/lib/currency'
import { CreditMark } from '@shop-host'
import type { CardPrice } from '@shop/discovery/cardPrice'
import { formatMana } from '@shop/model/money'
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
  const manaMark = <ShopManaMark size={size} network={network} />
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
    case 'mana':
      return (
        <span title={`${formatMana(price.mana, { group: true })} MANA`}>
          {manaMark}
          {formatMana(price.mana, { group: true, decimals: 2 })}
        </span>
      )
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

export const buyableInWorld = (price: CardPrice): boolean => price.kind === 'credits'
