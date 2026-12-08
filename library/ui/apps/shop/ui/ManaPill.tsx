// ManaPill: the Shop header's MANA balance, beside the Credits' pill: its network's MANA mark (Polygon's, where the in-world Shop pays in MANA; Ethereum's for a NAME paid in Ethereum MANA) and the MANA the buyer holds, to two decimals, never rounded up.

import { ShopManaMark } from '@dcl/one-ui'
import { formatMana, type ManaWei } from '@shop/model/money'
import styles from './CreditsPill.module.css'

export function ManaPill({ mana, network = 'polygon', className }: { mana: ManaWei; network?: 'ethereum' | 'polygon'; className?: string }): React.JSX.Element {
  const amount = formatMana(mana, { group: true, decimals: 2 })
  return (
    <span className={`${styles.pill} ${className ?? ''}`.trim()} role="status" aria-label={`${network === 'ethereum' ? 'Ethereum MANA' : 'MANA'} balance: ${amount}`}>
      <ShopManaMark size={24} network={network} />
      <span className={styles.amount}>{amount}</span>
    </span>
  )
}
