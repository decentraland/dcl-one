// Cancelling an offer on Ethereum from an email account: it is a transaction, so it costs a network fee, and letting the
// offer expire costs nothing. The offer as it stands, the fee with the ETH there is, and the two ways on.
import type { ReactNode, RefObject } from 'react'
import { Alert } from '../../components/Alert/Alert'
import { Button } from '../../components/Button/Button'
import { CartItem } from '../../components/CartItem/CartItem'
import { ItemThumb } from '../../components/ItemThumb/ItemThumb'
import { Modal } from '../../components/Modal/Modal'
import { ShopEthereumFundsCheck, type ShopEthereumFundsCheckProps } from './ShopEthereumFundsCheck'
import { shopEthereumChecks } from './shopEthereumFunds'
import type { ShopEthereumItem } from './ShopEthereumReview'
import illustrationSuccess from './assets/modal/illustration-success.png'
import dialog from './ShopBuyManaDialog.module.css'

export type ShopCancelOfferProps = Omit<ShopEthereumFundsCheckProps, 'feeOnly' | 'onBuyMana'> & {
  item: ShopEthereumItem
  /** What was offered, such as a MANA amount. */
  offered: ReactNode
  /** What `offered` means, when it isn't plain MANA, such as a price set in dollars. */
  offeredNote?: ReactNode
  /** The day it expires by itself, such as "December 23". */
  expires: string
  onConfirm(): void
  onClose(): void
  /** While the confirmation is being sent: the button shows it, and nothing is confirmed twice. */
  busy?: boolean
  returnFocusRef?: RefObject<HTMLElement | null>
}

/** The end of it: the chain says that nobody can accept the offer any more. */
export function ShopOfferCancelled({ onClose, returnFocusRef }: Pick<ShopCancelOfferProps, 'onClose' | 'returnFocusRef'>) {
  return (
    <Modal layout="titled" title="Offer cancelled" onClose={onClose} returnFocusRef={returnFocusRef}>
      <div className={dialog.column} data-testid="offer-cancelled">
        <div className={dialog.group}>
          <img className={dialog.illustration} src={illustrationSuccess} alt="" width={60} height={60} />
          <p className={dialog.lead} role="status">
            Nobody can accept it any more. It can still show in the Shop for a few minutes.
          </p>
        </div>
        <div className={dialog.action}>
          <Button size="lg" className={dialog.wide} onClick={onClose}>
            Done
          </Button>
        </div>
      </div>
    </Modal>
  )
}

/** The last look at an offer before it is cancelled. */
export function ShopCancelOffer({ item, offered, offeredNote, expires, funds, onConfirm, onClose, busy, returnFocusRef, ...check }: ShopCancelOfferProps) {
  const ready = funds !== 'checking' && shopEthereumChecks(funds).eth.state === 'ready'
  return (
    <Modal layout="titled" title="Cancel your offer" onClose={onClose} returnFocusRef={returnFocusRef}>
      <div className={dialog.column} data-testid="cancel-offer">
        <CartItem
          art={<ItemThumb image={item.image} rarity={item.rarity} size={137} />}
          title={item.name}
          creator={{ name: item.kind }}
          price={offered}
        />
        {offeredNote ? <p className={dialog.lead}>{offeredNote}</p> : null}
        <p className={dialog.lead}>Cancelling is a transaction on Ethereum, so it costs a network fee in ETH.</p>
        <ShopEthereumFundsCheck feeOnly funds={funds} {...check} />
        <Alert tone="info">If you do nothing, the offer ends by itself on {expires}, at no cost.</Alert>
        <div className={dialog.action}>
          {/* Guarded, not disabled: it can turn so while it has the keyboard focus, which would fall out of the dialog. */}
          <Button size="lg" className={dialog.wide} onClick={onConfirm} loading={busy} aria-disabled={!ready || undefined}>
            Cancel the offer
          </Button>
          <Button size="lg" variant="secondary" className={dialog.wide} onClick={onClose}>
            Keep it
          </Button>
        </div>
      </div>
    </Modal>
  )
}
