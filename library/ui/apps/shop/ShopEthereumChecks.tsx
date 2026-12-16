// What an account needs before it pays on Ethereum from its own address: MANA on Ethereum for the price and ETH for the
// network fee, each ready, short (with the button that gets more) or not checked (with Try again). Continue only when
// both are ready. On the web modal with its title bar, in the Buy MANA dialog's look (ShopBuyManaDialog).
import { useLayoutEffect, useRef, type FocusEvent, type MutableRefObject, type ReactNode, type RefObject } from 'react'
import { Alert } from '../../components/Alert/Alert'
import { Button } from '../../components/Button/Button'
import { CopyFeedback } from '../../components/CopyFeedback/CopyFeedback'
import { Modal } from '../../components/Modal/Modal'
import { Spinner } from '../../components/Spinner/Spinner'
import { GeneralCheck, GeneralEthereum, GeneralWarning } from '../../foundations/icons/general'
import { ShopManaMark } from './ShopManaMark'
import { shopEthereumChecks, type ShopEthereumCheck, type ShopEthereumFunds } from './shopEthereumFunds'
import dialog from './ShopBuyManaDialog.module.css'
import styles from './ShopEthereumPay.module.css'

export type ShopEthereumChecksProps = {
  /** What is bought, as the lead names it: "This item", "This LAND", "This NAME". */
  subject: string
  /** The balances and the fee, or `checking` while they are read. */
  funds: ShopEthereumFunds | 'checking'
  onContinue(): void
  /** Get MANA on Ethereum (Buy MANA). Without it a short MANA row offers nothing, and `address` says where to send some. */
  onBuyMana?: () => void
  /** Get ETH on Ethereum (Buy ETH). Without it a short ETH row offers nothing, and `address` says where to send some. */
  onBuyEth?: () => void
  /** What was already bought by card and is on its way: that row's button says View status, not Buy. */
  onItsWay?: { mana?: boolean; eth?: boolean }
  /** The account's address on Ethereum: where to send what is short, for who has it elsewhere or when nothing here sells it. */
  address?: string
  /** Read the balances and the fee again. */
  onRetry(): void
  onClose(): void
  returnFocusRef?: RefObject<HTMLElement | null>
}

type RowProps = {
  icon: ReactNode
  label: string
  check: ShopEthereumCheck | null
  buy?: { label: string; onClick: () => void }
  onRetry(): void
  /**
   * The row whose button (Try again, Buy MANA, Buy ETH) last took the keyboard focus, one for the dialog: focusing a
   * row's button makes that row the owner. Moving the focus to an element clears it; the button going away, or the
   * window losing the focus, doesn't, as those leave the focus nowhere instead of somewhere.
   */
  focusOwner: MutableRefObject<string | null>
}

function CheckRow({ icon, label, check, buy, onRetry, focusOwner }: RowProps) {
  const text = useRef<HTMLSpanElement>(null)
  const acts = check !== null && (check.state === 'unknown' || (check.state === 'short' && buy !== undefined))
  useLayoutEffect(() => {
    if (acts || focusOwner.current !== label) return
    focusOwner.current = null
    // Only focus that fell out with the button: a balance read again while the focus is elsewhere, such as in the Buy
    // MANA dialog, leaves it there.
    const active = document.activeElement
    if (active === null || active === document.body) text.current?.focus()
  }, [acts, focusOwner, label])
  let status: ReactNode = null
  // The row's text already says it is checking (it is announced): the spinner only shows it.
  if (check === null) status = <Spinner variant="thick" size={20} aria-hidden />
  else if (check.state === 'ready')
    status = (
      <span className={styles.ready}>
        <GeneralCheck size={16} aria-hidden="true" focusable="false" /> Ready
      </span>
    )
  else if (check.state === 'short' && buy)
    status = (
      <Button size="sm" variant="secondary" onClick={buy.onClick}>
        {buy.label}
      </Button>
    )
  else if (check.state === 'unknown')
    status = (
      <Button size="sm" variant="secondary" onClick={onRetry}>
        Try again
      </Button>
    )
  const state = check?.state ?? 'checking'
  return (
    <li className={styles.check} data-check={state}>
      <span className={styles.checkInfo}>
        {icon}
        {/* Read out whole when the detail changes, so the result names its row: "MANA on Ethereum, 120 needed · you have 50". */}
        {/* Where the focus goes when the row's button goes away while focused (Try again, or a row turning Ready). */}
        <span ref={text} className={styles.checkText} aria-live="polite" aria-atomic="true" tabIndex={-1}>
          <span className={styles.checkLabel}>{label}</span>
          <span className={styles.checkDetail} data-state={state}>
            {state === 'short' || state === 'unknown' ? <GeneralWarning size={14} aria-hidden="true" focusable="false" /> : null}
            {check?.detail ?? 'Checking…'}
          </span>
        </span>
      </span>
      {status ? (
        <span
          className={styles.checkStatus}
          onFocus={() => {
            focusOwner.current = label
          }}
          onBlur={(event: FocusEvent) => {
            if (event.relatedTarget !== null && focusOwner.current === label) focusOwner.current = null
          }}
        >
          {status}
        </span>
      ) : null}
    </li>
  )
}

/** The checks before a purchase on Ethereum, and the way on once both are ready. */
export function ShopEthereumChecks({ subject, funds, onContinue, onBuyMana, onBuyEth, onItsWay, address, onRetry, onClose, returnFocusRef }: ShopEthereumChecksProps) {
  const checks = funds === 'checking' ? null : shopEthereumChecks(funds)
  const focusOwner = useRef<string | null>(null)
  const names = (mana: boolean, eth: boolean) => [mana ? 'MANA' : null, eth ? 'ETH' : null].filter(Boolean).join(' and ')
  const short = { mana: checks?.mana.state === 'short', eth: checks?.eth.state === 'short' }
  // What is short and no button here gets more of; and what is short at all, which can also be sent from elsewhere.
  const missing = names(short.mana && !onBuyMana, short.eth && !onBuyEth)
  const sendable = missing || names(short.mana && !onItsWay?.mana, short.eth && !onItsWay?.eth)
  return (
    <Modal layout="titled" title="Buy on Ethereum" onClose={onClose} returnFocusRef={returnFocusRef}>
      <div className={dialog.column} data-testid="ethereum-checks">
        <p className={dialog.lead}>
          {subject} is sold on Ethereum. Your email account pays it directly: the price in MANA on Ethereum, plus a network fee
          in ETH.
        </p>
        <ul className={dialog.box}>
          <CheckRow
            icon={<ShopManaMark network="ethereum" size={24} tip={false} />}
            label="MANA on Ethereum"
            check={checks?.mana ?? null}
            buy={onBuyMana ? { label: onItsWay?.mana ? 'View status' : 'Buy MANA', onClick: onBuyMana } : undefined}
            onRetry={onRetry}
            focusOwner={focusOwner}
          />
          <CheckRow
            icon={<GeneralEthereum size={24} aria-hidden="true" focusable="false" />}
            label="ETH for the network fee"
            check={checks?.eth ?? null}
            buy={onBuyEth ? { label: onItsWay?.eth ? 'View status' : 'Buy ETH', onClick: onBuyEth } : undefined}
            onRetry={onRetry}
            focusOwner={focusOwner}
          />
        </ul>
        {address && sendable ? (
          <Alert tone="info" title={missing ? `Add ${missing} to your account` : `Already have ${sendable}?`}>
            Send {missing || 'it'} on Ethereum to this address, then check again.
            <span className={styles.address}>{address}</span>
            <span className={styles.alertActions}>
              <CopyFeedback value={address} successAnnouncement="Address copied" errorAnnouncement="Could not copy the address">
                {(copy) => (
                  <Button size="sm" variant="secondary" onClick={copy}>
                    Copy address
                  </Button>
                )}
              </CopyFeedback>
              <Button size="sm" variant="secondary" onClick={onRetry}>
                Check again
              </Button>
            </span>
          </Alert>
        ) : null}
        <div className={dialog.action}>
          <Button size="lg" className={dialog.wide} disabled={!checks?.ready} onClick={onContinue}>
            Continue
          </Button>
          <p className={dialog.footnote}>
            The network fee goes to Ethereum, not to Decentraland. You need the most it could be; you usually pay about the
            first figure.
          </p>
        </div>
      </div>
    </Modal>
  )
}
