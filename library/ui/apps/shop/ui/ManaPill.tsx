// ManaPill — the Shop header's MANA balance, beside the Credits': its network's MANA mark (Polygon's, where the in-world
// Shop pays in MANA; Ethereum's, where a NAME is paid with Ethereum MANA) and the MANA the buyer
// holds there, to two decimals and never rounded up. The same pill as the Credits' (its stylesheet). `short`, where the
// header has the least room, draws a long amount as the Credits' is ("12.34K"), the whole of it on hover and for a reader.

import { ShopManaMark } from '@dcl/one-ui'
import { formatMana, formatManaShort, type ManaWei } from '@shop/model/money'
import styles from './CreditsPill.module.css'

export function ManaPill({ mana, network = 'polygon', short = false, className }: { mana: ManaWei; network?: 'ethereum' | 'polygon'; short?: boolean; className?: string }): React.JSX.Element {
  const amount = formatMana(mana, { group: true, decimals: 2 })
  const shown = short ? formatManaShort(mana) : amount
  return (
    <span className={`${styles.pill} ${className ?? ''}`.trim()} role="status" aria-label={`${network === 'ethereum' ? 'Ethereum MANA' : 'MANA'} balance: ${amount}`} title={shown === amount ? undefined : `${amount} MANA`}>
      <ShopManaMark size={24} network={network} />
      <span className={styles.amount}>{shown}</span>
    </span>
  )
}
