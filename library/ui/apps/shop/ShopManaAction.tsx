// What a button that signs or pays an amount of MANA says: the action, the network's MANA mark and the amount, such as
// "Offer ◈ 50 MANA". Goes inside a `Button`. An amount that doesn't fit there (`fitsManaAction`) is spelled out over the
// buttons instead, and the button says the action alone.

import { ManaAmount } from '../../components/ManaAmount/ManaAmount'
import styles from './ShopManaAction.module.css'

/** The longest amount that fits beside an action, at a dialog's narrowest. */
const LONGEST = 8

/** Whether `amount`, as it is shown ("1,234.5"), fits on the button. */
export const fitsManaAction = (amount: string): boolean => amount.length <= LONGEST

export type ShopManaActionProps = {
  /** The words before the amount: "Offer", "Sell for". */
  action: string
  /** The whole MANA to show, such as "2,500". */
  amount: string
  network: 'polygon' | 'ethereum'
}

export function ShopManaAction({ action, amount, network }: ShopManaActionProps) {
  return (
    <span className={styles.root}>
      {action}{' '}
      <ManaAmount amount={amount} network={network} iconSize={18} unit="visible" tip={false} unitClassName={styles.unit} />
    </span>
  )
}
