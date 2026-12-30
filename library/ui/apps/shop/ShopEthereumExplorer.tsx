// A transaction on the block explorer, as the screens of a purchase on Ethereum link it.
import { GeneralExternalLink } from '../../foundations/icons/general'
import styles from './ShopEthereumPay.module.css'

export function ShopEthereumExplorer({ txUrl }: { txUrl?: string | null }) {
  if (!txUrl) return null
  return (
    <a className={styles.link} href={txUrl} target="_blank" rel="noopener noreferrer">
      View on Etherscan <GeneralExternalLink size={16} aria-hidden="true" focusable="false" />
    </a>
  )
}
