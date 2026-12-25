// The two money figures the Shop shows, each in its own unit and never summed across units: whole
// credits (with the mark and a screen-reader unit), and MANA to two decimals, rounded up, with its
// network (the exact amount in its title).

import { ManaAmount } from '../../components/ManaAmount/ManaAmount'
import { isPolygon } from '../../../shop/model/chain'
import { formatMana, formatManaPrice, type ManaWei } from '../../../shop/model/money'
import { creditsUnit, formatCreditsFull } from '../../../shop/checkout/lib/currency'
import { ShopCreditMark } from './ShopCreditMark'
import styles from './ShopCurrencyAmount.module.css'

export function ShopCreditsAmount({
  credits,
  size = 14,
  unit = 'visible',
  className = ''
}: {
  credits: number
  size?: number
  /** `hidden` where the mark alone says it: the unit is then for screen readers. */
  unit?: 'visible' | 'hidden'
  className?: string
}) {
  return (
    <span className={`${styles.root} ${className}`.trim()}>
      <ShopCreditMark size={size} />
      <span className={styles.value}>{formatCreditsFull(credits)}</span>
      {unit === 'hidden' ? ' ' : null}
      <span className={unit === 'visible' ? styles.unit : styles.hiddenUnit}>{creditsUnit(credits)}</span>
    </span>
  )
}

export function ShopManaAmount({
  wei,
  chainId,
  size = 14,
  unit = 'visible',
  className = ''
}: {
  wei: bigint
  chainId?: number
  size?: number
  /** `hidden` where the mark, or the words beside it, say it: the unit is then for screen readers. */
  unit?: 'visible' | 'hidden'
  className?: string
}) {
  return (
    <ManaAmount
      className={`${styles.root} ${className}`.trim()}
      amount={
        <span className={styles.value} title={`${formatMana(wei as ManaWei, { group: true })} MANA`}>
          {formatManaPrice(wei as ManaWei)}
        </span>
      }
      network={chainId !== undefined && isPolygon(chainId) ? 'polygon' : 'ethereum'}
      chainId={chainId}
      iconSize={size}
      unit={unit}
      unitClassName={unit === 'visible' ? styles.unit : undefined}
    />
  )
}
