// from: shop@2d3bf62:app/src/components/Price/Price.tsx, app/src/components/CurrencyIcon/CurrencyIcon.tsx, app/src/lib/currency.ts (formatCredits)

import { ShopCredits } from '../../foundations/icons/shop'
import { GeneralWarning } from '../../foundations/icons/general'
import { formatCredits } from '../../../shop/checkout/lib/currency'
import { formatMana, type ManaWei } from '../../../shop/model/money'
import { t } from '../../../shop/discovery/intl'
import { ShopManaMark } from './ShopManaMark'
import creditsCoin from '../../assets/credits-coin.svg'
import styles from './ShopCataloguePrice.module.css'

// Existing cart, outfit and checkout styles still target the shared price hooks on these elements (`shop-price` on
// every root, `shop-price__*` inside it).
/**
 * A credit amount: the coin, the compact figure, and "N Credits" for screen readers. `className` adds the
 * caller's styles to the wrapper; `coinClassName` sizes the coin from CSS instead of the default 15px. `colour` draws
 * the full-colour coin the cards use (shop/credits-coin) instead of the mark in the text colour.
 */
export function ShopCatalogueCreditsAmount({
  credits,
  testId,
  strike = false,
  className,
  coinClassName,
  colour = false
}: {
  credits: number
  testId?: string
  strike?: boolean
  className?: string
  coinClassName?: string
  colour?: boolean
}) {
  return (
    <span
      className={`${styles.credits} shop-price__credits${strike ? ` ${styles.was}` : ''}${className ? ` ${className}` : ''}`}
      data-testid={testId || undefined}
      title={t('assetCard.credits', { count: credits })}
    >
      {strike ? null : colour ? (
        <img
          src={creditsCoin}
          alt=""
          aria-hidden="true"
          width={coinClassName ? undefined : 15}
          height={coinClassName ? undefined : 15}
          className={`${styles.mark} ${styles.coin} shop-price__mark ${coinClassName ?? ''}`.trim()}
        />
      ) : (
        <ShopCredits
          aria-hidden="true"
          size={coinClassName ? undefined : 15}
          className={`${styles.mark} shop-price__mark ${coinClassName ?? ''}`.trim()}
        />
      )}
      <span aria-hidden>{formatCredits(credits)}</span>
      <span className={`${styles.unit} shop-sr`}>{t('assetCard.credits', { count: credits })}</span>
    </span>
  )
}

export function ShopCatalogueManaAmount({
  wei,
  network = 'polygon',
  testId
}: {
  wei: ManaWei
  network?: 'polygon' | 'ethereum'
  testId?: string
}) {
  const amount = formatMana(wei, { group: true })
  return (
    <span
      className={`${styles.mana} shop-price__mana`}
      data-testid={testId || undefined}
      title={`${amount} MANA`}
    >
      <ShopManaMark size={14} network={network} className={`${styles.mark} shop-price__mark`} />
      <span>{amount}</span>
      <span className={`${styles.unit} shop-sr`}> MANA</span>
    </span>
  )
}

/** A card's price. A Credits price shows only the Credits, never the MANA a web3 buyer could pay instead. */
export function ShopCataloguePrice({
  price,
  network
}: {
  price:
    | { kind: 'credits'; credits: number; compareAt: number | null; mana: ManaWei | null }
    | { kind: 'mana'; mana: ManaWei }
    | { kind: 'creditsUnavailable' | 'manaAtCheckout' | 'soldOut' | 'notForSale' }
  network?: 'polygon' | 'ethereum'
}) {
  switch (price.kind) {
    case 'credits':
      return (
        <span
          className={`${styles.price} shop-price`}
          data-kind="credits"
          data-sale={price.compareAt ? '' : undefined}
          data-testid="card-price"
        >
          <ShopCatalogueCreditsAmount credits={price.credits} testId="card-price-now" />
          {price.compareAt ? (
            <ShopCatalogueCreditsAmount credits={price.compareAt} strike testId="card-price-was" />
          ) : null}
        </span>
      )
    case 'creditsUnavailable':
      return (
        <span
          className={`${styles.price} shop-price`}
          data-kind="credits-unavailable"
          data-testid="card-price-unavailable"
        >
          <GeneralWarning aria-hidden="true" size={14} />
          <span>{t('assetCard.creditsUnavailable')}</span>
        </span>
      )
    case 'mana':
      return (
        <span className={`${styles.price} shop-price`} data-kind="mana" data-testid="card-price">
          <ShopCatalogueManaAmount wei={price.mana} network={network} />
        </span>
      )
    case 'manaAtCheckout':
      return (
        <span
          className={`${styles.price} shop-price`}
          data-kind="mana-at-checkout"
          data-testid="card-price"
          title={t('assetCard.manaPriceOnPage')}
        >
          <ShopManaMark size={14} network={network} className={`${styles.mark} shop-price__mark`} />
          <span>{t('assetCard.manaOnly')}</span>
        </span>
      )
    case 'soldOut':
      return (
        <span
          className={`${styles.price} shop-price`}
          data-kind="sold-out"
          data-testid="card-sold-out"
        >
          {t('assetCard.soldOut')}
        </span>
      )
    case 'notForSale':
      return (
        <span
          className={`${styles.price} shop-price`}
          data-kind="not-for-sale"
          data-testid="card-nfs"
        >
          {t('assetCard.notForSale')}
        </span>
      )
  }
}
