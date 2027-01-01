// What an account has and needs to pay on Ethereum from its own address, as rows: its MANA there and its ETH for the
// network fee, each ready, short (with the button that gets more) or not checked (with Try again); then the account's
// address, for what can be sent to it from elsewhere. Shared by the purchase's checks and the offer's form.
import { useLayoutEffect, useRef, type FocusEvent, type MutableRefObject, type ReactNode } from 'react'
import { Alert } from '../../components/Alert/Alert'
import { Button } from '../../components/Button/Button'
import { CopyFeedback } from '../../components/CopyFeedback/CopyFeedback'
import { Spinner } from '../../components/Spinner/Spinner'
import { GeneralCheck, GeneralEthereum, GeneralPolygonMatic, GeneralWarning } from '../../foundations/icons/general'
import { ShopManaMark } from './ShopManaMark'
import { shopEthereumChecks, type ShopEthereumCheck, type ShopEthereumFunds, type ShopFeeToken, type ShopUsdRate } from './shopEthereumFunds'
import dialog from './ShopBuyManaDialog.module.css'
import styles from './ShopEthereumPay.module.css'

export type ShopEthereumFundsCheckProps = {
  /** The balances and the fee, or `checking` while they are read. */
  funds: ShopEthereumFunds | 'checking'
  /** Leaves the MANA row out: what is sent takes no MANA. */
  feeOnly?: boolean
  /** Get MANA on Ethereum (Buy MANA). Without it a short MANA row offers nothing, and `address` says where to send some. */
  onBuyMana?: () => void
  /** Get ETH on Ethereum (Buy ETH). Without it a short ETH row offers nothing, and `address` says where to send some. */
  onBuyEth?: () => void
  /** What was already bought by card and is on its way: that row's button says View status, not Buy. */
  onItsWay?: { mana?: boolean; eth?: boolean }
  /** The account's address on Ethereum: where to send what is short, for who has it elsewhere or when nothing here sells it. */
  address?: string
  /** Read the balances and the fee again. Without it, what couldn't be read offers no Try again: the caller reads again by itself. */
  onRetry?: () => void
  /** What the network fee is paid in, for `feeOnly` with `walletFee`; `ethUsd` is that token's rate. */
  feeToken?: ShopFeeToken
  /** A connected wallet sends it, and picks the most it pays: the ETH row checks and shows the likely fee alone. */
  walletFee?: boolean
  /** ETH/USD, fresh: the ETH row also shows the likely fee in USD. Without it, or null, the fee shows in ETH alone. */
  ethUsd?: ShopUsdRate | null
}

type RowProps = {
  icon: ReactNode
  label: string
  check: ShopEthereumCheck | null
  buy?: { label: string; onClick: () => void }
  onRetry?: () => void
  /**
   * The row whose button (Try again, Buy MANA, Buy ETH) last took the keyboard focus, one for the dialog: focusing a
   * row's button makes that row the owner. Moving the focus to an element clears it; the button going away, or the
   * window losing the focus, doesn't, as those leave the focus nowhere instead of somewhere.
   */
  focusOwner: MutableRefObject<string | null>
}

/** A check's detail, its line break drawn as one: a space before it keeps the two sentences apart when read out. */
function DetailLines({ text }: { text: string }) {
  const [first, second] = text.split('\n')
  if (second === undefined) return <>{text}</>
  return (
    <span>
      {first} <br />
      {second}
    </span>
  )
}

function CheckRow({ icon, label, check, buy, onRetry, focusOwner }: RowProps) {
  const text = useRef<HTMLSpanElement>(null)
  const acts = check !== null && ((check.state === 'unknown' && onRetry !== undefined) || (check.state === 'short' && buy !== undefined))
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
  else if (check.state === 'unknown' && onRetry)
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
            <DetailLines text={check?.detail ?? 'Checking…'} />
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

/** The rows, and where to send what is short. */
export function ShopEthereumFundsCheck({ funds, feeOnly = false, onBuyMana, onBuyEth, onItsWay, address, onRetry, walletFee = false, ethUsd = null, feeToken = 'ETH' }: ShopEthereumFundsCheckProps) {
  const checks = funds === 'checking' ? null : shopEthereumChecks(funds, { walletFee, ethUsd, feeToken })
  const focusOwner = useRef<string | null>(null)
  const names = (mana: boolean, eth: boolean) => [mana ? 'MANA' : null, eth ? 'ETH' : null].filter(Boolean).join(' and ')
  const short = { mana: !feeOnly && checks?.mana.state === 'short', eth: checks?.eth.state === 'short' }
  // What is short and no button here gets more of; and what is short at all, which can also be sent from elsewhere.
  const missing = names(short.mana && !onBuyMana, short.eth && !onBuyEth)
  const sendable = missing || names(short.mana && !onItsWay?.mana, short.eth && !onItsWay?.eth)
  return (
    <>
        <ul className={dialog.box}>
          {feeOnly ? null : <CheckRow
            icon={<ShopManaMark network="ethereum" size={24} tip={false} />}
            label="MANA on Ethereum"
            check={checks?.mana ?? null}
            buy={onBuyMana ? { label: onItsWay?.mana ? 'View status' : 'Buy MANA', onClick: onBuyMana } : undefined}
            onRetry={onRetry}
            focusOwner={focusOwner}
          />}
          <CheckRow
            icon={feeToken === 'POL' ? <GeneralPolygonMatic size={24} aria-hidden="true" focusable="false" /> : <GeneralEthereum size={24} aria-hidden="true" focusable="false" />}
            label={`${feeToken} for the network fee`}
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
    </>
  )
}
