// A card or panel price, as the Shop's card rule (library/shop discovery/cardPrice) decided it: credits with
// their mark (or, `coin="full"`, the design's full-colour Credits coin) and, on a sale, the price before it struck
// through after them; MANA with the MANA mark of its network (Polygon unless `network` says Ethereum, as a NAME's
// resale does, in Decentraland's red); or the reason there is no price.

import { formatCredits, formatCreditsFull } from '@shop/checkout/lib/currency'
import { CreditMark } from '@shop-host'
import type { CardPrice } from '@shop/discovery/cardPrice'
import { formatMana } from '@shop/model/money'
import { GeneralMana, GeneralPolygonMana } from '@dcl/one-ui'
import creditsCoin from '../assets/modal/credits-coin.svg'
import styles from './PriceTag.module.css'

/**
 * A MANA amount's mark in the in-world Shop: the design system's MANA glyph for its network (as ShopManaMark draws it
 * for the web Shop), drawn in the text's colour, Ethereum MANA's in Decentraland's red, as the Marketplace does.
 * `data-network` names it.
 */
export function NetworkManaMark({ size = 16, network = 'polygon' }: { size?: number; network?: 'ethereum' | 'polygon' }): React.JSX.Element {
  const Glyph = network === 'ethereum' ? GeneralMana : GeneralPolygonMana
  return <Glyph size={size} className={network === 'ethereum' ? styles.ethereumMana : undefined} data-network={network} aria-hidden="true" />
}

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
          <NetworkManaMark size={size} network={network} />
          {formatMana(price.mana, { group: true, decimals: 2 })}
        </span>
      )
    case 'manaAtCheckout':
      return (
        <span>
          <NetworkManaMark size={size} network={network} />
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
