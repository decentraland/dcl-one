// A contract as the Shop names it wherever a step involves one: its name in bold, underlined and linked to its address
// on the network's explorer, in a new tab so the dialog stays open. Its name alone, in bold, when there is no link.
import { GeneralExternalLink } from '../../foundations/icons/general'
import styles from './ShopContractLink.module.css'

export type ShopContractLinkProps = {
  /** What the Shop calls it ("Decentraland Marketplace"), or its address when it has no name here. */
  name: string
  /** Its address on the network's explorer; left out when the network has none. */
  href?: string | null
  testId?: string
}

export function ShopContractLink({ name, href, testId }: ShopContractLinkProps) {
  if (!href) {
    return (
      <span className={styles.contract} data-testid={testId}>
        {name}
      </span>
    )
  }
  // By character, not by code unit, which would cut an emoji in two.
  const last = Array.from(name).at(-1) ?? ''
  return (
    <a className={`${styles.contract} ${styles.linked}`} href={href} target="_blank" rel="noopener noreferrer" aria-label={`${name} (opens in a new tab)`} data-testid={testId}>
      {name.slice(0, name.length - last.length)}
      <span className={styles.end}>
        {last}
        <GeneralExternalLink size={14} aria-hidden="true" focusable="false" />
      </span>
    </a>
  )
}
