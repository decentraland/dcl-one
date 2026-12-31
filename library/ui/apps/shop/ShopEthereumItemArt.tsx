// The picture of what an Ethereum purchase buys. A NAME has none in the catalogue: its card's art stands for it, as in the
// other purchases of a NAME.
import { ItemThumb } from '../../components/ItemThumb/ItemThumb'
import { ShopNameCardArt } from './names/ShopNameCardArt'
import type { ShopEthereumItem } from './ShopEthereumReview'
import styles from './ShopEthereumItemArt.module.css'

/** `size`: 137, a cart-item's, or 72, where the NAME's art is the same drawing made smaller. */
export function ShopEthereumItemArt({ item, size }: { item: ShopEthereumItem; size: 72 | 137 }) {
  if (item.kind !== 'NAME') return <ItemThumb image={item.image} rarity={item.rarity} size={size} />
  const art = <ShopNameCardArt name={item.name.replace(/\.dcl\.eth$/, '')} size="regular" />
  if (size === 137) return art
  return (
    <span className={styles.small}>
      <span className={styles.drawn}>{art}</span>
    </span>
  )
}
