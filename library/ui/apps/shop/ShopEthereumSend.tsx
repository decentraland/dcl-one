// A purchase an account pays on Ethereum from its own address, once confirmed: its transactions on their way, the fee
// that rose past what was confirmed before a step was sent (what the steps before it cost), a purchase that didn't go
// through (what each step cost), and one Ethereum hasn't confirmed yet (no new try from here: it can still go through). On the web modal with its title bar,
// in the Buy MANA dialog's look.
import type { ReactNode, RefObject } from 'react'
import { Button } from '../../components/Button/Button'
import { Modal } from '../../components/Modal/Modal'
import { Spinner } from '../../components/Spinner/Spinner'
import { GeneralCheck, GeneralExternalLink, GeneralTime, GeneralWarning } from '../../foundations/icons/general'
import { formatEth, formatUsdAbout, type ShopEthereumUsd } from './shopEthereumFunds'
import type { ShopEthereumStep } from './ShopEthereumReview'
import dialog from './ShopBuyManaDialog.module.css'
import styles from './ShopEthereumPay.module.css'

/**
 * A step as it stands. `waiting`: not sent yet. `sent`: on its way. `confirmed` and `failed` (it reached Ethereum and was
 * turned down) cost their fee, given in `fee` (ETH wei) when it is known.
 */
export type ShopEthereumSentStep = { step: ShopEthereumStep; state: 'waiting' | 'sent' | 'confirmed' | 'failed'; fee?: bigint }

/** A step when the fee moved: it went through (and cost its fee), or it wasn't sent. None is on its way. */
export type ShopEthereumFeeMovedStep = { step: ShopEthereumStep; state: 'confirmed' | 'waiting'; fee?: bigint }

export type ShopEthereumSendState =
  | { kind: 'sending'; steps: readonly ShopEthereumSentStep[] }
  /**
   * Before a step was sent, its fee rose past the most that was confirmed (`confirmedMax`, and `fee` now, for the steps
   * left). That step and the ones after it weren't sent; the ones before it went through and cost their fee.
   */
  | {
      kind: 'fee-moved'
      steps: readonly ShopEthereumFeeMovedStep[]
      confirmedMax: bigint
      fee: { likely: bigint; max: bigint }
      ethBalance: bigint
    }
  /**
   * `reverted`: a step reached Ethereum and was turned down; its fee is spent, the MANA isn't. `rejected`: stopped before
   * anything was sent. `dropped`: another transaction from the account took its place; nothing was charged for it.
   */
  | { kind: 'failed'; reason: 'reverted' | 'rejected' | 'dropped'; steps: readonly ShopEthereumSentStep[] }
  /** Ethereum hasn't confirmed it yet, and it can still go through. */
  | { kind: 'unconfirmed' }

export type ShopEthereumSendProps = {
  state: ShopEthereumSendState
  /** The last transaction sent, on the block explorer. */
  txUrl?: string | null
  /** `fee-moved` only: confirm the new fee. */
  onConfirmFee?: () => void
  /** ETH/USD: the new fee shows about what it is in USD. */
  usd?: ShopEthereumUsd
  onClose(): void
  returnFocusRef?: RefObject<HTMLElement | null>
}

const TITLE = {
  sending: 'Purchase in progress',
  'fee-moved': 'The network fee went up',
  failed: "The purchase didn't go through",
  unconfirmed: 'Not confirmed yet'
} as const

const DONE = { approve: 'MANA authorized', buy: 'Bought', register: 'Registered' } as const
const DOING = { approve: 'Authorizing MANA', buy: 'Buying', register: 'Registering' } as const
const TURNED_DOWN = { approve: 'Authorization turned down', buy: 'Buy turned down', register: 'Registration turned down' } as const

function stepLabel({ step, state }: ShopEthereumSentStep): string {
  if (state === 'confirmed') return DONE[step]
  if (state === 'failed') return TURNED_DOWN[step]
  if (state === 'sent') return `${DOING[step]}: waiting for the network`
  return `${DOING[step]}: not sent yet`
}

function StepIcon({ state }: { state: ShopEthereumSentStep['state'] }) {
  if (state === 'confirmed') return <GeneralCheck className={styles.stepIcon} data-state={state} size={20} aria-hidden="true" focusable="false" />
  if (state === 'failed') return <GeneralWarning className={styles.stepIcon} data-state={state} size={20} aria-hidden="true" focusable="false" />
  return <GeneralTime className={styles.stepIcon} data-state={state} size={20} aria-hidden="true" focusable="false" />
}

function Steps({ steps }: { steps: readonly ShopEthereumSentStep[] }) {
  return (
    <ul className={dialog.box}>
      {steps.map((sent) => (
        <li key={sent.step} className={`${dialog.benefit} ${styles.check}`} data-step={sent.step} data-state={sent.state}>
          <span className={styles.checkInfo}>
            <StepIcon state={sent.state} />
            {stepLabel(sent)}
          </span>
          {sent.fee !== undefined && (sent.state === 'confirmed' || sent.state === 'failed') ? (
            <span className={styles.stepCost}>
              {sent.state === 'confirmed' ? 'fee paid' : 'fee spent'} · {formatEth(sent.fee, 'up')} ETH
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  )
}

function Explorer({ txUrl }: { txUrl?: string | null }) {
  if (!txUrl) return null
  return (
    <a className={styles.link} href={txUrl} target="_blank" rel="noopener noreferrer">
      View on Etherscan <GeneralExternalLink size={16} aria-hidden="true" focusable="false" />
    </a>
  )
}

function failedLead(reason: 'reverted' | 'rejected' | 'dropped'): string {
  if (reason === 'reverted') return "The network turned the purchase down (someone may have bought it first). Your MANA wasn't spent."
  if (reason === 'dropped') return 'Another transaction from your account took its place. Nothing was charged for it.'
  return 'It was stopped before anything was sent. Nothing was charged.'
}

function Body({ state, txUrl, onConfirmFee, usd, onClose }: Omit<ShopEthereumSendProps, 'returnFocusRef'>): ReactNode {
  const close = (
    <Button size="lg" variant="secondary" className={dialog.wide} onClick={onClose}>
      Close
    </Button>
  )
  if (state.kind === 'sending') {
    const allSent = state.steps.every((step) => step.state !== 'waiting')
    return (
      <>
        <div className={dialog.group}>
          <Spinner variant="thick" size={40} label="Sending to Ethereum" />
          <p className={dialog.lead}>
            {allSent
              ? "Sent to Ethereum. It can take a few minutes; closing this doesn't stop it."
              : 'Sending to Ethereum. It can take a few minutes; keep this open until the purchase is sent.'}
          </p>
        </div>
        <Steps steps={state.steps} />
        <div className={dialog.action}>
          <Explorer txUrl={txUrl} />
        </div>
      </>
    )
  }
  if (state.kind === 'fee-moved') {
    const done = state.steps.some((step) => step.state === 'confirmed')
    const approved = state.steps.some((step) => step.step === 'approve' && step.state === 'confirmed')
    const feeUsd = formatUsdAbout(state.fee.likely, usd?.eth)
    return (
      <>
        <p className={dialog.lead}>
          {done
            ? 'Ethereum got busier before we sent the rest of your purchase, and its fee rose past what you confirmed. Nothing else was sent.'
            : 'Ethereum got busier before we sent your purchase, and the fee rose past what you confirmed. Nothing was sent and nothing was charged.'}
        </p>
        {done ? <Steps steps={state.steps} /> : null}
        <div className={dialog.box}>
          <div className={dialog.row}>
            <span className={dialog.rowLabel}>You confirmed</span>
            <span className={`${dialog.figure} ${styles.struck}`}>up to {formatEth(state.confirmedMax, 'up')} ETH</span>
          </div>
          <div className={dialog.row}>
            <span className={dialog.rowLabel}>Network fee now</span>
            <span className={styles.value}>
              <span className={dialog.figure}>
                about {formatEth(state.fee.likely, 'up')} ETH
                {feeUsd ? <span className={styles.usd}>{feeUsd}</span> : null}
              </span>
              <span className={styles.valueNote}>
                up to {formatEth(state.fee.max, 'up')} · you have {formatEth(state.ethBalance, 'down')}
              </span>
            </span>
          </div>
        </div>
        <div className={dialog.action}>
          <Button size="lg" className={dialog.wide} onClick={onConfirmFee} disabled={!onConfirmFee || state.ethBalance < state.fee.max}>
            Confirm the new fee
          </Button>
          {state.ethBalance < state.fee.max ? <p className={dialog.footnote}>You need more ETH for the new fee.</p> : null}
          <Button size="lg" variant="secondary" className={dialog.wide} onClick={onClose}>
            Cancel
          </Button>
          {approved ? <p className={dialog.footnote}>If you cancel, the approval stays: a new try skips it.</p> : null}
        </div>
      </>
    )
  }
  if (state.kind === 'failed') {
    const charged = state.steps.some((step) => step.state === 'confirmed' || step.state === 'failed')
    const approved = state.steps.some((step) => step.step === 'approve' && step.state === 'confirmed')
    return (
      <>
        <p className={dialog.lead}>{failedLead(state.reason)}</p>
        {state.steps.length > 0 ? <Steps steps={state.steps} /> : null}
        <div className={dialog.action}>
          {charged ? (
            <p className={dialog.footnote}>
              On Ethereum the fee is paid even when a step fails.{approved ? ' The approval stays: a new try skips it.' : null}
            </p>
          ) : null}
          <Explorer txUrl={txUrl} />
          {close}
        </div>
      </>
    )
  }
  return (
    <>
      <div className={dialog.group}>
        <GeneralTime size={40} aria-hidden="true" focusable="false" />
        <p className={dialog.lead}>
          Ethereum hasn&apos;t confirmed your purchase yet. It can still go through: check Etherscan before trying again.
        </p>
      </div>
      <div className={dialog.action}>
        <Explorer txUrl={txUrl} />
        {close}
      </div>
    </>
  )
}

/** Where a purchase on Ethereum stands once it was confirmed. */
export function ShopEthereumSend({ state, txUrl, onConfirmFee, usd, onClose, returnFocusRef }: ShopEthereumSendProps) {
  return (
    <Modal layout="titled" title={TITLE[state.kind]} onClose={onClose} returnFocusRef={returnFocusRef}>
      <div className={dialog.column} data-testid="ethereum-send" data-state={state.kind}>
        <Body state={state} txUrl={txUrl} onConfirmFee={onConfirmFee} usd={usd} onClose={onClose} />
      </div>
    </Modal>
  )
}
