// The confirmation of a purchase an account pays on Ethereum from its own address: the item, its price, the network fee
// (about, and the most it can be), each in USD beside it when a rate is given, and the transactions it sends.
// Confirming here is what sends them: nothing else is asked after it. On the web modal with its title bar, in the
// Buy MANA dialog's look.
import { useState, type ReactNode, type RefObject } from 'react'
import { Alert } from '../../components/Alert/Alert'
import { Button } from '../../components/Button/Button'
import { CheckboxLabel } from '../../components/CheckboxLabel/CheckboxLabel'
import { ShopEthereumItemArt } from './ShopEthereumItemArt'
import { ManaAmount } from '../../components/ManaAmount/ManaAmount'
import { Modal } from '../../components/Modal/Modal'
import type { RarityTagRarity } from '../../components/RarityTag/RarityTag'
import { formatMana, type ManaWei } from '../../../shop/model/money'
import { ethFigureWei, formatEth, formatUsdAbout, type ShopEthereumUsd } from './shopEthereumFunds'
import { ShopManaText } from './ShopManaText'
import dialog from './ShopBuyManaDialog.module.css'
import styles from './ShopEthereumPay.module.css'

/**
 * A transaction a purchase sends: allowing the contract to take the MANA, then the purchase or the registration. `cancel`:
 * an offer of the account's is cancelled. `record` and `take-record`: a NAME's ENS record handed over with it, or taken over
 * from whoever controls it.
 */
export type ShopEthereumStep = 'approve' | 'buy' | 'register' | 'cancel' | 'transfer' | 'record' | 'unlist' | 'allow' | 'allow-rentals' | 'accept' | 'take-back' | 'rent' | 'take-record'

/** What is being bought, as the confirmation and the purchase complete show it. */
export type ShopEthereumItem = {
  name: string
  /** What it is, as the line under the name says: "LAND", "Wearable", "NAME". */
  kind: string
  /** Missing or failing, the picture shows the shared image icon; a NAME's is its card's art. */
  image?: string | null
  /** A wearable's or emote's rarity: the picture's glow. None is the base gray. */
  rarity?: RarityTagRarity
}

/**
 * Why a purchase can't be confirmed: `history`, this browser can't read or keep what the account sent, so nothing can be
 * sent from it; `changed`, the listing isn't the one that was opened; `reported`, the token was reported as stolen.
 */
export type ShopEthereumBlock = 'history' | 'changed' | 'reported'

export type ShopEthereumReviewProps = {
  item: ShopEthereumItem
  /** Who takes the MANA once it is allowed, as the approve step names it: "the Marketplace". */
  spender: string
  /** MANA wei. */
  price: bigint
  /** MANA wei the page showed. When it isn't `price`, the new price has to be accepted before confirming. */
  quoted?: bigint
  /**
   * MANA wei the approve step lets `spender` spend, when it differs from `price`: the most a price set in USD may come to.
   * Missing or null, the approve step authorizes the price.
   */
  approve?: bigint | null
  /** ETH wei, every step together. */
  fee: { likely: bigint; max: bigint }
  steps: readonly ShopEthereumStep[]
  /** MANA/USD and ETH/USD: the price and the fee show about what they are in USD. */
  usd?: ShopEthereumUsd
  /** MANA wei of the account's open offers that this purchase leaves without their authorization; none when it leaves it. */
  openOffers?: bigint
  /** It can't be confirmed: the review says why and what to do, with no button to confirm. */
  blocked?: ShopEthereumBlock | null
  /** A rent (`rent`): its price is for `rentDays` days, and confirming rents it. A purchase when missing. */
  purpose?: 'purchase' | 'rent'
  rentDays?: number
  /** What the page adds under the item before the price: a rent's operator, with what its address reads as. */
  details?: ReactNode
  onConfirm(): void
  onClose(): void
  /** While the confirmation is being sent: the button shows it, and nothing can be confirmed twice. */
  busy?: boolean
  returnFocusRef?: RefObject<HTMLElement | null>
}

export const BLOCKED: Record<ShopEthereumBlock, { title: string; text: string }> = {
  history: {
    title: "This browser can't keep your purchases",
    text: 'Nothing can be sent without keeping track of it. Allow site data for this page, free up storage, or use another browser.'
  },
  changed: { title: 'This listing changed', text: 'Close this and review it again.' },
  reported: { title: 'This item was reported as stolen', text: "It can't be bought, sold or rented here." }
}

const STEP_NAME = { approve: 'Authorize MANA', buy: 'Buy', register: 'Register', cancel: 'Cancel offer', transfer: 'Transfer', record: 'Hand over its ENS record', unlist: 'Remove listing', allow: 'Authorize the marketplace', 'allow-rentals': 'Authorize the Rentals contract', accept: 'Accept offer', 'take-back': 'Claim back', rent: 'Rent', 'take-record': 'Take over its ENS record' } as const

function stepText(
  step: ShopEthereumStep,
  { spender, price, cap, kind: shown, days }: { spender: string; price: string; cap: string | null; kind: string; days?: number }
): ReactNode {
  // "LAND" and "NAME" keep their capitals in a sentence; "Wearable" doesn't.
  const kind = shown === shown.toUpperCase() ? shown : shown.toLowerCase()
  if (step === 'approve')
    // What the authorization allows, never that it is used once: a cap above the price can leave MANA authorized.
    return (
      <>
        Authorize MANA: lets {spender} spend {cap === null ? 'the' : 'up to'} <ShopManaText network="ethereum" amount={cap ?? price} />.
      </>
    )
  if (step === 'register') return `Register: the ${kind} comes to your account.`
  if (step === 'cancel') return "Cancel offer: it can't be accepted any more."
  if (step === 'transfer') return `Transfer: the ${kind} goes to the other account, for good.`
  // Who may deploy to it is the operator's, which may be another wallet: the step says only what the account gets.
  if (step === 'rent')
    return (
      <>
        Rent: pays the <ShopManaText network="ethereum" amount={price} /> and starts your {days === undefined ? 'rental' : `${days}-day rental`}.
      </>
    )
  if (step === 'record') return `Hand over its ENS record: the other account decides where the ${kind} points.`
  if (step === 'take-record') return `Take over its ENS record: you decide where the ${kind} points.`
  return `Buy: the ${kind} comes to your account.`
}

/** The last look at a purchase on Ethereum before it is sent. */
export function ShopEthereumReview({
  item,
  spender,
  price,
  quoted,
  approve,
  fee,
  steps,
  usd,
  openOffers,
  blocked,
  purpose = 'purchase',
  rentDays,
  details,
  onConfirm,
  onClose,
  busy,
  returnFocusRef
}: ShopEthereumReviewProps) {
  // The price that was accepted, not whether one was: a price that moves again has to be accepted again.
  const [accepted, setAccepted] = useState<bigint | null>(null)
  const moved = quoted !== undefined && quoted !== price
  const toAccept = moved && accepted !== price
  // Exact, as the purchase complete shows it: the amount the buyer authorizes is the amount they pay, unless the approve
  // step authorizes more (a price set in USD), which the step names.
  const shownPrice = formatMana(price as ManaWei, { group: true })
  const cap = approve != null && approve !== price ? formatMana(approve as ManaWei, { group: true }) : null
  const priceUsd = formatUsdAbout(price, usd?.mana)
  // From the figure as it reads (rounded up), so the two never read cents apart.
  const feeUsd = formatUsdAbout(ethFigureWei(fee.likely, 'up'), usd?.eth)
  const final = steps.includes('register') ? 'register' : steps.includes('rent') ? 'rent' : 'buy'
  const approves = steps.includes('approve')
  const action = approves ? `Authorize and ${final}` : final === 'register' ? 'Register' : final === 'rent' ? 'Rent' : 'Buy'
  const rent = purpose === 'rent'
  const several = steps.length > 1
  return (
    <Modal layout="titled" title={rent ? 'Confirm your rental' : 'Confirm your purchase'} onClose={onClose} returnFocusRef={returnFocusRef}>
      <div className={dialog.column} data-testid="ethereum-review">
        <div className={styles.item}>
          <ShopEthereumItemArt item={item} size={72} />
          <span className={styles.itemText}>
            <span className={styles.itemName}>{item.name}</span>
            <span className={styles.itemKind}>
              {item.kind} · {rent ? 'rented' : 'sold'} on Ethereum
            </span>
          </span>
        </div>
        {details}
        <dl className={dialog.box}>
          <div className={dialog.row}>
            <dt className={dialog.rowLabel}>{rent && rentDays !== undefined ? `Price for ${rentDays} ${rentDays === 1 ? 'day' : 'days'}` : 'Price'}</dt>
            <dd className={`${dialog.rowValue} ${dialog.figure}`}>
              <ManaAmount amount={shownPrice} network="ethereum" iconSize={16} />
              {priceUsd ? <span className={styles.usd}>{priceUsd}</span> : null}
            </dd>
          </div>
          <div className={dialog.row}>
            <dt className={dialog.rowLabel}>Network fee</dt>
            <dd className={styles.value}>
              <span className={`${dialog.figure} ${styles.wraps}`}>
                about {formatEth(fee.likely, 'up')} ETH
                {feeUsd ? <span className={styles.usd}>{feeUsd}</span> : null}
              </span>
              <span className={styles.valueNote}>
                {/* Two are named beside it; more wouldn't fit on its line, and the list under it names them. */}
                up to {formatEth(fee.max, 'up')}
                {steps.length > 2 ? ' ETH' : several ? ` · ${steps.map((step) => STEP_NAME[step]).join(' + ')}` : null}
              </span>
            </dd>
          </div>
        </dl>
        {several ? (
          <ol className={styles.steps}>
            {steps.map((step) => (
              <li key={step}>{stepText(step, { spender, price: shownPrice, cap, kind: item.kind, days: rentDays })}</li>
            ))}
          </ol>
        ) : null}
        {blocked ? (
          <Alert tone="warning" role="alert" title={BLOCKED[blocked].title} data-blocked={blocked}>
            {BLOCKED[blocked].text}
          </Alert>
        ) : moved ? (
          <Alert tone="warning" role="alert" title="The price changed">
            It was <ShopManaText network="ethereum" amount={formatMana(quoted as ManaWei, { group: true })} /> and it is now{' '}
            <ShopManaText network="ethereum" amount={shownPrice} />.
            <CheckboxLabel
              className={styles.accept}
              label="Buy at the new price"
              checked={accepted === price}
              onCheckedChange={(checked) => setAccepted(checked ? price : null)}
            />
          </Alert>
        ) : null}
        {openOffers && !blocked ? (
          <Alert tone="info">
            It uses the MANA you authorized for your open offers (<ShopManaText network="ethereum" amount={formatMana(openOffers as ManaWei, { group: true })} />). To keep them valid, authorize
            them again after you buy, in My items, under Bids.
          </Alert>
        ) : null}
        <div className={dialog.action}>
          {blocked ? (
            // "Done", not "Close": the title bar's close already has that name.
            <Button size="lg" variant="secondary" className={dialog.wide} onClick={onClose}>
              Done
            </Button>
          ) : (
            <>
              {/* Guarded, not disabled: a disabled button would drop the keyboard focus out of the dialog. */}
              <Button size="lg" className={dialog.wide} onClick={onConfirm} loading={busy} aria-disabled={toAccept || undefined}>
                {action}
              </Button>
              <p className={dialog.footnote}>
                Confirming here sends {steps.length === 2 ? 'both' : several ? 'them' : 'it'} from your email account.
              </p>
            </>
          )}
        </div>
      </div>
    </Modal>
  )
}
