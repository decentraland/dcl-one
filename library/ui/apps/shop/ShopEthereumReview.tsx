// The confirmation of a purchase an account pays on Ethereum from its own address: the item, its price, the network fee
// (about, and the most it can be), each in USD beside it when a rate is given, the balances after it, and the
// transactions it sends. Confirming here is what sends
// them: there is no wallet pop-up after it. On the web modal with its title bar, in the Buy MANA dialog's look.
import type { RefObject } from 'react'
import { Button } from '../../components/Button/Button'
import { Modal } from '../../components/Modal/Modal'
import { formatMana, formatManaPrice, type ManaWei } from '../../../shop/model/money'
import { ShopManaMark } from './ShopManaMark'
import { formatEth, formatUsdAbout, type ShopEthereumUsd } from './shopEthereumFunds'
import dialog from './ShopBuyManaDialog.module.css'
import styles from './ShopEthereumPay.module.css'

/** A transaction a purchase sends: allowing the contract to take the MANA, then the purchase or the registration. */
export type ShopEthereumStep = 'approve' | 'buy' | 'register'

export type ShopEthereumReviewProps = {
  item: { name: string; /** What it is, as the line under the name says: "LAND", "Wearable", "NAME". */ kind: string; image?: string | null }
  /** Who takes the MANA once it is allowed, as the approve step names it: "the Marketplace". */
  spender: string
  /** MANA wei. */
  price: bigint
  /** ETH wei, every step together. */
  fee: { likely: bigint; max: bigint }
  /** The account's MANA and ETH on Ethereum now, in wei. */
  balance: { mana: bigint; eth: bigint }
  steps: readonly ShopEthereumStep[]
  /** MANA/USD and ETH/USD: the price and the fee show about what they are in USD. */
  usd?: ShopEthereumUsd
  onConfirm(): void
  onClose(): void
  /** While the confirmation is being sent: the button shows it, and nothing can be confirmed twice. */
  busy?: boolean
  returnFocusRef?: RefObject<HTMLElement | null>
}

const STEP_NAME = { approve: 'Authorize MANA', buy: 'Buy', register: 'Register' } as const

function cut(wei: bigint): string {
  return formatMana((wei > 0n ? wei : 0n) as ManaWei, { group: true, decimals: 2 })
}

function stepText(step: ShopEthereumStep, { spender, price, kind: shown }: { spender: string; price: string; kind: string }): string {
  // "LAND" and "NAME" keep their capitals in a sentence; "Wearable" doesn't.
  const kind = shown === shown.toUpperCase() ? shown : shown.toLowerCase()
  if (step === 'approve') return `Authorize MANA: lets ${spender} take the ${price} MANA (once).`
  if (step === 'register') return `Register: the ${kind} comes to your account.`
  return `Buy: the ${kind} comes to your account.`
}

/** The last look at a purchase on Ethereum before it is sent. */
export function ShopEthereumReview({ item, spender, price, fee, balance, steps, usd, onConfirm, onClose, busy, returnFocusRef }: ShopEthereumReviewProps) {
  const shownPrice = formatManaPrice(price as ManaWei)
  const priceUsd = formatUsdAbout(price, usd?.mana)
  const feeUsd = formatUsdAbout(fee.likely, usd?.eth)
  const final = steps.includes('register') ? 'register' : 'buy'
  const approves = steps.includes('approve')
  const action = approves ? `Authorize and ${final}` : final === 'register' ? 'Register' : 'Buy'
  const several = steps.length > 1
  return (
    <Modal layout="titled" title="Confirm your purchase" onClose={onClose} returnFocusRef={returnFocusRef}>
      <div className={dialog.column} data-testid="ethereum-review">
        <div className={styles.item}>
          {item.image ? <img className={styles.itemPicture} src={item.image} alt="" /> : <span className={styles.itemPicture} />}
          <span className={styles.itemText}>
            <p className={styles.itemName}>{item.name}</p>
            <span className={styles.itemKind}>{item.kind} · sold on Ethereum</span>
          </span>
        </div>
        <div className={dialog.box}>
          <div className={dialog.row}>
            <span className={dialog.rowLabel}>Price</span>
            <span className={dialog.figure}>
              <ShopManaMark network="ethereum" size={16} /> {shownPrice}
              {priceUsd ? <span className={styles.usd}>{priceUsd}</span> : null}
            </span>
          </div>
          <div className={dialog.row}>
            <span className={dialog.rowLabel}>Network fee</span>
            <span className={styles.value}>
              <span className={dialog.figure}>
                about {formatEth(fee.likely, 'up')} ETH
                {feeUsd ? <span className={styles.usd}>{feeUsd}</span> : null}
              </span>
              <span className={styles.valueNote}>
                up to {formatEth(fee.max, 'up')}
                {several ? ` · ${steps.map((step) => STEP_NAME[step]).join(' + ')}` : null}
              </span>
            </span>
          </div>
          <div className={dialog.row}>
            <span className={dialog.rowLabel}>After this purchase</span>
            <span className={dialog.figure}>
              <ShopManaMark network="ethereum" size={16} /> {cut(balance.mana - price)} · about{' '}
              {formatEth(balance.eth > fee.likely ? balance.eth - fee.likely : 0n, 'down')} ETH
            </span>
          </div>
        </div>
        {several ? (
          <ol className={styles.steps}>
            {steps.map((step) => (
              <li key={step}>{stepText(step, { spender, price: shownPrice, kind: item.kind })}</li>
            ))}
          </ol>
        ) : null}
        <div className={dialog.action}>
          <Button size="lg" className={dialog.wide} onClick={onConfirm} loading={busy} disabled={busy}>
            {action}
          </Button>
          <p className={dialog.footnote}>
            No wallet pop-up: confirming here sends {steps.length === 2 ? 'both' : several ? 'them' : 'it'} from your email account.
          </p>
        </div>
      </div>
    </Modal>
  )
}
