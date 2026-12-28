// What an account needs before it pays on Ethereum from its own address: MANA on Ethereum for the price and ETH for the
// network fee, each ready, short (with the button that gets more) or not checked (with Try again). Continue only when
// both are ready, and never for a token reported as stolen. On the web modal with its title bar, in the Buy MANA dialog's look (ShopBuyManaDialog).
import type { RefObject } from 'react'
import { Alert } from '../../components/Alert/Alert'
import { Button } from '../../components/Button/Button'
import { Modal } from '../../components/Modal/Modal'
import { ShopEthereumFundsCheck, type ShopEthereumFundsCheckProps } from './ShopEthereumFundsCheck'
import { BLOCKED } from './ShopEthereumReview'
import { shopEthereumChecks } from './shopEthereumFunds'
import { ShopManaText } from './ShopManaText'
import dialog from './ShopBuyManaDialog.module.css'

export type ShopEthereumChecksProps = Omit<ShopEthereumFundsCheckProps, 'feeOnly'> & {
  /** What is bought, as the lead names it: "This item", "This LAND", "This NAME". */
  subject: string
  /** The token was reported as stolen: it says so and offers no way on, nor to get more. An order already on its way still opens. */
  reported?: boolean
  onContinue(): void
  onClose(): void
  returnFocusRef?: RefObject<HTMLElement | null>
}

/** The checks before a purchase on Ethereum, and the way on once both are ready. */
export function ShopEthereumChecks({ subject, reported = false, funds, onContinue, onBuyMana, onBuyEth, onItsWay, address, onRetry, onClose, returnFocusRef }: ShopEthereumChecksProps) {
  const checks = funds === 'checking' ? null : shopEthereumChecks(funds)
  return (
    <Modal layout="titled" title="Buy on Ethereum" onClose={onClose} returnFocusRef={returnFocusRef}>
      <div className={dialog.column} data-testid="ethereum-checks">
        <p className={dialog.lead}>
          {subject} is sold on Ethereum. Your email account pays it directly: the price in <ShopManaText network="ethereum" /> on Ethereum, plus a network fee
          in ETH.
        </p>
        <ShopEthereumFundsCheck
          funds={funds}
          onBuyMana={reported && !onItsWay?.mana ? undefined : onBuyMana}
          onBuyEth={reported && !onItsWay?.eth ? undefined : onBuyEth}
          onItsWay={onItsWay}
          address={reported ? undefined : address}
          onRetry={onRetry}
        />
        {reported ? (
          <Alert tone="warning" role="alert" title={BLOCKED.reported.title} data-blocked="reported">
            {BLOCKED.reported.text}
          </Alert>
        ) : null}
        <div className={dialog.action}>
          {reported ? (
            // "Done", not "Close": the title bar's close already has that name.
            <Button size="lg" variant="secondary" className={dialog.wide} onClick={onClose}>
              Done
            </Button>
          ) : (
            <>
              <Button size="lg" className={dialog.wide} disabled={!checks?.ready} onClick={onContinue}>
                Continue
              </Button>
              <p className={dialog.footnote}>
                The network fee goes to Ethereum, not to Decentraland. You need the most it could be; you usually pay about
                the first figure.
              </p>
            </>
          )}
        </div>
      </div>
    </Modal>
  )
}
