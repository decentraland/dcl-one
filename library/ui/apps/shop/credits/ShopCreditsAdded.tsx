import type { HTMLAttributes } from 'react'
import { ShopCreditMark } from '../ShopCreditMark'
import { ShopCreditsCardArt } from './ShopCreditsCardArt'
import styles from './ShopCreditsAdded.module.css'

/**
 * The Credits a purchase added to the account, on the page it ends on (Figma "Purchase completed"): the pack's picture,
 * then how many. `image` is the picture of the pack that grants them.
 */
export function ShopCreditsAdded({
  credits,
  image,
  className,
  ...rest
}: { credits: number; image?: string } & Omit<HTMLAttributes<HTMLDivElement>, 'children'>) {
  return (
    <div {...rest} className={[styles.root, className].filter(Boolean).join(' ')}>
      <span className={styles.art}>
        <ShopCreditsCardArt plain image={image} />
      </span>
      <ShopCreditMark size={25} className={styles.mark} />
      <p className={styles.text}>
        <strong>{credits.toLocaleString('en-US')} Credits</strong> <span>Added to your account</span>
      </p>
    </div>
  )
}
