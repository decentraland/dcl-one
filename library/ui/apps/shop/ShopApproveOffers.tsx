// Authorizing again the MANA of an email account's open offers on Ethereum, after something else used it up: what the
// offers add up to, who may take it, the network fee with the ETH there is, and the way on. No offer is made or signed.
import type { RefObject } from 'react'
import { Alert } from '../../components/Alert/Alert'
import { Button } from '../../components/Button/Button'
import { Modal } from '../../components/Modal/Modal'
import { ShopEthereumFundsCheck, type ShopEthereumFundsCheckProps } from './ShopEthereumFundsCheck'
import { shopEthereumChecks } from './shopEthereumFunds'
import { ShopManaText } from './ShopManaText'
import dialog from './ShopBuyManaDialog.module.css'
import styles from './ShopEthereumPay.module.css'

export type ShopApproveOffersProps = Omit<ShopEthereumFundsCheckProps, 'feeOnly' | 'onBuyMana'> & {
  /** What the open offers add up to, in MANA to show, such as "180". */
  total: string
  /** The contract that takes it when an offer is accepted, by name, with a link to its address. */
  contract: { name: string; href?: string }
  onConfirm(): void
  onClose(): void
  /** While the confirmation is being sent: the button shows it, and nothing is confirmed twice. */
  busy?: boolean
  returnFocusRef?: RefObject<HTMLElement | null>
}

export type ShopOffersUnauthorizedProps = {
  /** What the open offers add up to, in MANA to show, such as "180". */
  total: string
  /** The authorization is on its way: the button shows where it stands. */
  sent?: boolean
  onOpen(): void
}

/** Over the account's offers, while the marketplace may take less than they add up to. */
export function ShopOffersUnauthorized({ total, sent = false, onOpen }: ShopOffersUnauthorizedProps) {
  return (
    <Alert
      tone="warning"
      title="Some of your offers can't be accepted"
      control={
        <Button size="sm" variant="secondary" onClick={onOpen}>
          {sent ? 'View status' : 'Authorize again'}
        </Button>
      }
    >
      Your open offers on Ethereum add up to <ShopManaText network="ethereum" amount={total} />, more than you have authorized now.
    </Alert>
  )
}

/** The last look at the authorization before it is sent. */
export function ShopApproveOffers({ total, contract, funds, onConfirm, onClose, busy, returnFocusRef, ...check }: ShopApproveOffersProps) {
  const ready = funds !== 'checking' && shopEthereumChecks(funds).eth.state === 'ready'
  return (
    <Modal layout="titled" title="Authorize your offers again" onClose={onClose} returnFocusRef={returnFocusRef}>
      <div className={dialog.column} data-testid="approve-offers">
        <p className={dialog.lead}>
          Your open offers on Ethereum add up to <ShopManaText network="ethereum" amount={total} />, more than{' '}
          {contract.href ? (
            <a className={styles.inlineLink} href={contract.href} target="_blank" rel="noopener noreferrer" aria-label={`${contract.name} (opens in a new tab)`}>
              {contract.name}
            </a>
          ) : (
            contract.name
          )}{' '}
          may take now. Authorize it to take up to <ShopManaText network="ethereum" amount={total} />, so that sellers can accept them all. It costs a network fee in ETH.
        </p>
        <ShopEthereumFundsCheck feeOnly funds={funds} {...check} />
        <Alert tone="info">Your MANA stays in your account until a seller accepts an offer.</Alert>
        <div className={dialog.action}>
          {/* Guarded, not disabled: it can turn so while it has the keyboard focus, which would fall out of the dialog. */}
          <Button size="lg" className={dialog.wide} onClick={onConfirm} loading={busy} aria-disabled={!ready || undefined}>
            Authorize
          </Button>
          <Button size="lg" variant="secondary" className={dialog.wide} onClick={onClose}>
            Not now
          </Button>
        </div>
      </div>
    </Modal>
  )
}
