import { ShopConfetti } from '@dcl/one-ui'
import styles from './Confetti.module.css'

/** The Shop's purchase burst, over the whole window. */
export function Confetti() {
  return <ShopConfetti className={styles.layer} />
}
