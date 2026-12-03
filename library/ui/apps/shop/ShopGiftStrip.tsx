import { Button } from '../../components/Button/Button'
import styles from './ShopGiftStrip.module.css'

/** The Shop homepage's holiday wearable promotion. */
export function ShopGiftStrip() {
  return (
    <section className={styles.strip} aria-labelledby="shop-gift-heading">
      <div className={styles.banner}>
        <span className={styles.gift} aria-hidden="true">
          🎁
        </span>
        <div className={styles.copy}>
          <p className={styles.eyebrow}>HOLIDAY GIFTING</p>
          <h2 id="shop-gift-heading" className={styles.heading}>
            Send a wearable to a friend
          </h2>
          <p className={styles.description}>
            Pick any item, add a note, and it lands in their backpack instantly.
          </p>
        </div>
        <Button className={styles.action} variant="promotion" href="/shop/items?category=wearable">
          Regalar ahora →
        </Button>
      </div>
    </section>
  )
}
