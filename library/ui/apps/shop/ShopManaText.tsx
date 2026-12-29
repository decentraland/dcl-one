import { ShopManaMark } from './ShopManaMark'
import styles from './ShopManaText.module.css'

type ManaNetwork = 'ethereum' | 'polygon'

type ShopManaTextProps = {
  /** Where it is paid. A line about both networks takes `ethereum`. */
  network: ManaNetwork
  /** The amount to show before the name, such as "1,250.5". */
  amount?: string
  /** `hidden` when the sentence already named MANA for an amount before this one. */
  unit?: 'shown' | 'hidden'
  /** `false` for a line about both networks: its mark names neither on hover. */
  tip?: boolean
}

/**
 * MANA inside a sentence: its network's mark, then the amount when there is one, then "MANA".
 * For a line that says which currency is paid or received (its first mention) and for an amount in a sentence. Buttons,
 * titles, errors, waits and column names write the word alone.
 */
export function ShopManaText({ network, amount, unit = 'shown', tip }: ShopManaTextProps) {
  return (
    <span className={styles.root}>
      <ShopManaMark network={network} className={styles.mark} tip={tip} />
      {[amount, unit === 'shown' ? 'MANA' : undefined].filter(Boolean).join(' ')}
    </span>
  )
}

/** A line written as plain text, with the mark before the first "MANA" it names; one that names none stays as it is. */
export function ShopManaLine({ network, children }: { network: ManaNetwork; children: string }) {
  const at = children.search(/\bMANA\b/)
  if (at < 0) return children
  return (
    <>
      {children.slice(0, at)}
      <ShopManaText network={network} />
      {children.slice(at + 'MANA'.length)}
    </>
  )
}
