// InWorldManaMark — a MANA amount's mark in the in-world Shop: the design system's ShopManaMark for its network, Ethereum
// MANA's in Decentraland's red, as the Marketplace draws it. The one place the in-world Shop tints it: its prices, the
// header's MANA pill and the purchase dialog.

import { ShopManaMark } from '@dcl/one-ui'
import styles from './InWorldManaMark.module.css'

export function InWorldManaMark({ network, size }: { network: 'ethereum' | 'polygon'; size: number }): React.JSX.Element {
  return <ShopManaMark network={network} size={size} className={network === 'ethereum' ? styles.ethereum : undefined} />
}
