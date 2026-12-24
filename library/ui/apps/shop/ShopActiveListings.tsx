import { useId, type ReactNode } from 'react'
import { Radio } from '../../components/Radio/Radio'
import styles from './ShopActiveListings.module.css'

type Listing = { id: string; source: string; price: ReactNode; expiry: string | null }

export type ShopActiveListingsProps = {
  listings: readonly Listing[]
  selected?: string
  onSelect?: (id: string) => void
}

export function ShopActiveListings({ listings, selected, onSelect }: ShopActiveListingsProps) {
  const name = useId()
  return (
    <fieldset className={styles.group}>
      <legend className={styles.heading}>{onSelect ? 'Choose a listing to remove' : 'Active listings'}</legend>
      <div className={styles.list}>
        {listings.map(({ id, source, price, expiry }, index) => {
          const caption = name + index
          const label = (
            <span className={styles.details} id={caption}>
              <span className={styles.source}>{source}</span>
              <span className={styles.price}>{price}</span>
              {expiry ? <span className={styles.expiry}>{expiry}</span> : null}
            </span>
          )
          return onSelect ? (
            <label key={id} className={styles.choice}>
              <Radio name={name} value={id} checked={id === selected} aria-labelledby={caption} onChange={() => onSelect(id)} />
              {label}
            </label>
          ) : (
            <div className={styles.row} key={id}>{label}</div>
          )
        })}
      </div>
    </fieldset>
  )
}
