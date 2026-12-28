// Buy MANA by card, as the design system's Web file draws it (Flow B · Generic purchase, 3846:36735): the introduction
// (buy-mana/introduction, 3846:36792), Transak's checkout in a frame (not designed by us; Transak asks for the amount),
// the purchase processing (buy-mana/processing, 3846:36954) and "You're all set!" (buy-mana/success-generic,
// 3846:37525), each on the web modal with its title bar. The ends without MANA (failed, cancelled, refunded) and the
// stopped follow are not designed: they take the same modal, the ends with the error illustration and the stopped
// follow with the pending one, since its MANA may still arrive. The caller owns the widget URL, the order and its
// follow; the dialog only shows them. The old Marketplace's buy-MANA-with-fiat flow
// (decentraland-dapps BuyManaWithFiatModal, then Transak's widget) is its model. Buy ETH has no frames of its own: it is
// the same dialog with its own words, mark and amount.

import type { ReactNode, Ref, RefObject } from 'react'

import { Alert } from '../../components/Alert/Alert'
import { Button } from '../../components/Button/Button'
import { Modal } from '../../components/Modal/Modal'
import { Spinner } from '../../components/Spinner/Spinner'
import { Tag } from '../../components/Tag/Tag'
import { GeneralEthereum, GeneralMana, GeneralWallet } from '../../foundations/icons/general'
import { GeneralClock } from '../../foundations/icon-additions'
import { transakManaFigure, transakWei, type TransakCurrency } from '../../../shop/checkout/lib/transak'
import illustrationError from './assets/modal/illustration-error-cross.png'
import illustrationPending from './assets/modal/illustration-pending.png'
import illustrationSuccess from './assets/modal/illustration-success.png'
import { formatEth } from './shopEthereumFunds'
import { ShopManaMark } from './ShopManaMark'
import styles from './ShopBuyManaDialog.module.css'

export type ShopBuyManaNetwork = 'ethereum' | 'polygon'
/**
 * How the order is going. `untracked`: the dialog stopped checking (the order can't be read, or it took too long); what
 * was bought may still arrive. `unconfirmed`: the order is complete, but what it bought isn't what was asked for, or the
 * node doesn't say.
 */
export type ShopBuyManaOutcome = 'pending' | 'completed' | 'failed' | 'cancelled' | 'refunded' | 'untracked' | 'unconfirmed'

export type ShopBuyManaStep =
  | {
      /** The introduction: what is sold and what for, how buying it by card works, and Continue to Transak. */
      kind: 'intro'
      onContinue: () => void
      /** Transak's page is being prepared: Continue waits. */
      busy?: boolean
      /** Why Transak could not open. */
      error?: string | null
    }
  | {
      kind: 'widget'
      /** Transak's page, or null while the dialog waits on Transak (opening it, or reading an order after a close). */
      url: string | null
      /** What the dialog waits on while `url` is null: "Opening Transak" by default, "Checking your order" after a close. */
      waiting?: string
      /** The widget's frame, whose window the caller hears from. */
      frameRef?: Ref<HTMLIFrameElement>
    }
  | {
      kind: 'status'
      outcome: ShopBuyManaOutcome
      /** The network the MANA lands on: its mark sits by the amount. ETH is sold on Ethereum alone. */
      network: ShopBuyManaNetwork
      /** How much the order buys, once the node's order read says it. */
      amount?: number
      /** The delivery's transaction on the network's explorer, once there is one. */
      txHref?: string | null
      /** Transak's own words on a failed order. */
      reason?: string | null
      /** Another try, after an order that ended without MANA. */
      onRetry?: () => void
      /** Where the received MANA shows, after it arrived. Without it, "You're all set!" offers only the way on. */
      onViewBalance?: () => void
    }

export type ShopBuyManaDialogProps = {
  /** What is sold. ETH is for the network fee of a purchase on Ethereum, which the dialog goes back to. */
  currency?: TransakCurrency
  step: ShopBuyManaStep
  onClose: () => void
  /** Where focus goes when the dialog closes, instead of the control that opened it. */
  returnFocusRef?: RefObject<HTMLElement | null>
  /** Where focus goes when that control left the page while the dialog was open. */
  returnFocusFallbackRef?: RefObject<HTMLElement | null>
}

const COPY = {
  MANA: {
    buy: 'Buy MANA',
    lead: "MANA is Decentraland's cryptocurrency, used to purchase LAND, NAMEs and other items in the Shop.",
    onItsWay: 'Your MANA is on its way!',
    note: "We'll notify you as soon as your MANA is available.",
    back: 'Continue exploring',
    done: 'Continue shopping'
  },
  ETH: {
    buy: 'Buy ETH',
    lead: "ETH is Ethereum's currency. Your account pays the network fee of a purchase on Ethereum with it. What you don't use stays in your account.",
    onItsWay: 'Your ETH is on its way!',
    note: 'You can close this. View status, beside the network fee of your purchase, opens it again.',
    back: 'Back to your purchase',
    done: 'Back to your purchase'
  }
} as const

type Ended = Exclude<ShopBuyManaOutcome, 'pending' | 'completed'>

function endedOf(outcome: Ended, currency: TransakCurrency): { title: string; text: string } {
  switch (outcome) {
    case 'failed':
      return { title: "The payment didn't go through", text: `Transak couldn't complete this purchase. No ${currency} was sent.` }
    case 'cancelled':
      return { title: 'The purchase was cancelled', text: `No ${currency} was sent.` }
    case 'refunded':
      return { title: 'The payment was refunded', text: `Transak refunded this purchase. No ${currency} was sent.` }
    case 'untracked':
      return {
        title: 'We stopped checking this order',
        text: `If Transak took your payment, your ${currency} still arrives in your account, and your balance will show it.`
      }
    case 'unconfirmed':
      return { title: 'This purchase is complete', text: "We couldn't confirm what it bought. Check your account's balance." }
  }
}

function titleOf(step: ShopBuyManaStep, currency: TransakCurrency): string {
  if (step.kind !== 'status') return COPY[currency].buy
  if (step.outcome === 'pending') return COPY[currency].onItsWay
  if (step.outcome === 'completed') return "You're all set!"
  return endedOf(step.outcome, currency).title
}

/** An order's amount as it reads: MANA to the cent, ETH to six decimals; both cut, never rounded up. Null without one. */
function figureOf(currency: TransakCurrency, amount: number | undefined): string | null {
  if (amount === undefined) return null
  if (currency === 'MANA') return transakManaFigure(amount)
  const wei = transakWei(amount)
  return wei === null ? null : formatEth(wei, 'down', 6)
}

/** The amount with its mark: `md` in the processing summary, `lg` and signed in "You're all set!". */
function Figure({ currency, network, amount, size }: { currency: TransakCurrency; network: ShopBuyManaNetwork; amount?: number; size: 'md' | 'lg' }) {
  const figure = figureOf(currency, amount)
  if (figure === null) return null
  const px = size === 'lg' ? 20 : 16
  return (
    <span className={styles.figure} data-size={size}>
      {currency === 'ETH' ? <GeneralEthereum size={px} role="img" aria-label="ETH" focusable="false" /> : <ShopManaMark network={network} size={px} />}
      {size === 'lg' ? `+${figure}` : figure}
    </span>
  )
}

function Intro({ step, currency }: { step: Extract<ShopBuyManaStep, { kind: 'intro' }>; currency: TransakCurrency }) {
  const Mark = currency === 'ETH' ? GeneralEthereum : GeneralMana
  return (
    <div className={styles.column}>
      <p className={styles.lead}>{COPY[currency].lead}</p>
      <ul className={styles.box}>
        <li className={styles.benefit}>
          <GeneralWallet size={20} aria-hidden="true" focusable="false" />
          Buy with a credit or debit card
        </li>
        <li className={styles.benefit}>
          <Mark size={20} aria-hidden="true" focusable="false" />
          {currency} is added directly to your account
        </li>
        <li className={styles.benefit}>
          <GeneralClock size={20} aria-hidden="true" focusable="false" />
          Your purchase may take a few minutes
        </li>
      </ul>
      {step.error ? (
        <Alert tone="error">{step.error}</Alert>
      ) : null}
      <div className={styles.action}>
        <Button size="lg" className={styles.wide} loading={step.busy} onClick={() => (step.busy ? undefined : step.onContinue())}>
          Continue to Transak
        </Button>
        <p className={styles.footnote}>Payments are securely processed by Transak.</p>
      </div>
    </div>
  )
}

function statusBody(step: Extract<ShopBuyManaStep, { kind: 'status' }>, currency: TransakCurrency) {
  if (step.outcome === 'pending') {
    return (
      <>
        <div className={styles.group} role="status">
          <Spinner variant="light" size={64} label={`Waiting for the ${currency}`} />
          <p className={styles.text}>
            Your purchase is being processed. It may take a few minutes for {currency} to appear in your account.
          </p>
        </div>
        <dl className={styles.box}>
          <div className={styles.row}>
            <dt className={styles.rowLabel}>Purchase status</dt>
            <dd className={styles.rowValue}>
              <Tag variant="label">Processing</Tag>
            </dd>
          </div>
          {figureOf(currency, step.amount) !== null ? (
            <div className={styles.row}>
              <dt className={styles.rowLabel}>Amount</dt>
              <dd className={styles.rowValue}>
                <Figure currency={currency} network={step.network} amount={step.amount} size="md" />
              </dd>
            </div>
          ) : null}
        </dl>
        <p className={styles.note}>{COPY[currency].note}</p>
      </>
    )
  }
  if (step.outcome === 'completed') {
    return (
      <div className={styles.group} role="status">
        <img className={styles.illustration} src={illustrationSuccess} alt="" width={60} height={60} />
        <Figure currency={currency} network={step.network} amount={step.amount} size="lg" />
        <p className={styles.text}>Your {currency} has been added to your account and is ready to use.</p>
      </div>
    )
  }
  const ended = endedOf(step.outcome, currency)
  return (
    <div className={styles.group} role="status">
      {step.outcome === 'untracked' || step.outcome === 'unconfirmed' ? (
        <img className={styles.illustration} src={illustrationPending} alt="" width={60} height={60} />
      ) : (
        <img className={styles.illustration} src={illustrationError} alt="" width={60} height={60} />
      )}
      <p className={styles.text}>{ended.text}</p>
      {step.reason ? <p className={styles.reason}>{step.reason}</p> : null}
    </div>
  )
}

/**
 * The dialog's one button, or its two, which stack on a phone: "View transaction details" doesn't fit beside another.
 * The main one keeps its key and its place when an order on its way ends, and so the keyboard focus.
 */
function statusActions(step: Extract<ShopBuyManaStep, { kind: 'status' }>, currency: TransakCurrency, onClose: () => void) {
  const pair = (secondary: ReactNode, main: ReactNode) => ({ actions: [secondary, main], actionsLayout: 'stack-on-phone' }) as const
  if (step.outcome === 'pending') {
    return pair(
      step.txHref ? (
        <Button key="transaction" size="lg" variant="secondary" href={step.txHref} target="_blank" rel="noreferrer">
          View transaction details
        </Button>
      ) : (
        <Button key="transaction" size="lg" variant="secondary" disabled>
          View transaction details
        </Button>
      ),
      <Button key="main" size="lg" onClick={onClose}>
        {COPY[currency].back}
      </Button>
    )
  }
  if (step.outcome === 'completed') {
    const done = (
      <Button key="main" size="lg" onClick={onClose}>
        {COPY[currency].done}
      </Button>
    )
    return pair(
      step.onViewBalance ? (
        <Button key="balance" size="lg" variant="secondary" onClick={step.onViewBalance}>
          View balance
        </Button>
      ) : null,
      done
    )
  }
  // "Done", not "Close": the title bar's close already has that name, and two controls named alike can't be told apart.
  return step.onRetry
    ? pair(
        <Button key="done" size="lg" variant="secondary" onClick={onClose}>
          Done
        </Button>,
        <Button key="main" size="lg" onClick={step.onRetry}>
          Try again
        </Button>
      )
    : pair(
        null,
        <Button key="main" size="lg" onClick={onClose}>
          Done
        </Button>
      )
}

/**
 * The Buy MANA dialog, or Buy ETH with that `currency`. `intro` explains buying by card and leads to Transak; `widget`
 * shows Transak's checkout in a frame, which asks for the amount; `status` says how the order is going or how it ended. A
 * press beside the checkout doesn't close the dialog while the buyer is in it.
 */
export function ShopBuyManaDialog({ currency = 'MANA', step, onClose, returnFocusRef, returnFocusFallbackRef }: ShopBuyManaDialogProps) {
  return (
    <Modal
      layout="titled"
      title={titleOf(step, currency)}
      closeOnBackdrop={step.kind !== 'widget'}
      onClose={onClose}
      returnFocusRef={returnFocusRef}
      returnFocusFallbackRef={returnFocusFallbackRef}
      {...(step.kind === 'status' ? statusActions(step, currency, onClose) : { actions: undefined })}
    >
      {step.kind === 'intro' ? (
        <Intro step={step} currency={currency} />
      ) : step.kind === 'widget' ? (
        <div className={styles.widget}>
          <Spinner
            variant="light"
            size={40}
            label={step.url ? 'Loading Transak' : (step.waiting ?? 'Opening Transak')}
            className={styles.widgetSpinner}
          />
          {step.url ? (
            <iframe
              ref={step.frameRef}
              className={styles.frame}
              src={step.url}
              title="Transak checkout"
              allow="camera;microphone;payment"
            />
          ) : null}
        </div>
      ) : (
        <div className={styles.column}>{statusBody(step, currency)}</div>
      )}
    </Modal>
  )
}
