// Buy MANA by card: Transak's widget, then how the order ended, with a network step only when the caller doesn't know
// the network. Transak's own first screen asks for the amount. Built from the design system's Modal and RadioLabel (no
// Figma frame yet); the caller owns the widget URL, the order and the polling. The old Marketplace's buy-MANA-with-fiat
// flow (decentraland-dapps BuyManaWithFiatModal, then Transak's widget) is its model.

import { useId, type Ref } from 'react'

import { Button } from '../../components/Button/Button'
import { Modal } from '../../components/Modal/Modal'
import { RadioLabel } from '../../components/RadioLabel/RadioLabel'
import { Spinner } from '../../components/Spinner/Spinner'
import { ShopManaMark } from './ShopManaMark'
import styles from './ShopBuyManaDialog.module.css'

export type ShopBuyManaNetwork = 'ethereum' | 'polygon'
/**
 * How the order is going. `untracked`: the dialog stopped checking (the order can't be read, or it took too long); the
 * MANA may still arrive.
 */
export type ShopBuyManaOutcome = 'pending' | 'completed' | 'failed' | 'cancelled' | 'refunded' | 'untracked'

export type ShopBuyManaStep =
  | {
      kind: 'choose'
      network: ShopBuyManaNetwork
      onNetwork: (network: ShopBuyManaNetwork) => void
      onContinue: () => void
      /** The widget is being prepared: Continue waits. */
      busy?: boolean
      /** Why the widget could not open. */
      error?: string | null
    }
  | {
      kind: 'widget'
      /** Transak's page, or null while the dialog waits on Transak (opening it, or reading an order after a close). */
      url: string | null
      /** The widget's frame, whose window the caller hears from. */
      frameRef?: Ref<HTMLIFrameElement>
    }
  | {
      kind: 'status'
      outcome: ShopBuyManaOutcome
      network: ShopBuyManaNetwork
      /** The MANA the order buys, when the widget said. */
      manaAmount?: number
      /** The delivery's transaction on the network's explorer. */
      txHref?: string | null
      /** Transak's own words on a failed order. */
      reason?: string | null
      /** Another try, after an order that ended without MANA. */
      onRetry?: () => void
    }

export type ShopBuyManaDialogProps = {
  step: ShopBuyManaStep
  onClose: () => void
}

const NETWORKS: readonly { network: ShopBuyManaNetwork; label: string; note: string }[] = [
  { network: 'ethereum', label: 'Ethereum MANA', note: 'What LAND and NAMEs are priced in.' },
  { network: 'polygon', label: 'Polygon MANA', note: 'What wearables and emotes are priced in.' }
]

const NETWORK_NAME: Record<ShopBuyManaNetwork, string> = { ethereum: 'Ethereum', polygon: 'Polygon' }

function manaFigure(amount: number | undefined): string {
  return amount === undefined ? 'Your MANA' : `${amount.toLocaleString('en-US', { maximumFractionDigits: 2 })} MANA`
}

const UNTRACKED_TITLE = 'We stopped checking this order'

const ENDED: Record<Exclude<ShopBuyManaOutcome, 'pending' | 'completed' | 'untracked'>, { title: string; text: string }> = {
  failed: { title: "The payment didn't go through", text: "Transak couldn't complete this purchase. No MANA was sent." },
  cancelled: { title: 'The purchase was cancelled', text: 'No MANA was sent.' },
  refunded: { title: 'The payment was refunded', text: 'Transak refunded this purchase. No MANA was sent.' }
}

function Choose({ step }: { step: Extract<ShopBuyManaStep, { kind: 'choose' }> }) {
  const name = useId()
  return (
    <form
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault()
        if (!step.busy) step.onContinue()
      }}
    >
      <fieldset className={styles.fieldset}>
        <legend className={styles.legend}>Network</legend>
        <div className={styles.networks}>
          {NETWORKS.map(({ network, label, note }) => (
            <div key={network} className={styles.option}>
              <RadioLabel
                className={styles.optionRadio}
                name={name}
                value={network}
                checked={step.network === network}
                onChange={() => step.onNetwork(network)}
                label={
                  <span className={styles.optionText}>
                    <span className={styles.optionHead}>
                      <ShopManaMark network={network} size={24} />
                      <span className={styles.optionLabel}>{label}</span>
                    </span>
                    <small className={styles.optionNote}>{note}</small>
                  </span>
                }
              />
            </div>
          ))}
        </div>
      </fieldset>
      {step.error ? (
        <p className={styles.error} role="alert">
          {step.error}
        </p>
      ) : null}
      <Button type="submit" size="lg" className={styles.continue} loading={step.busy}>
        Continue
      </Button>
      <p className={styles.footnote}>Transak processes the card payment; its fees and limits apply.</p>
    </form>
  )
}

function Status({ step, onClose }: { step: Extract<ShopBuyManaStep, { kind: 'status' }>; onClose: () => void }) {
  const network = NETWORK_NAME[step.network]
  if (step.outcome === 'pending' || step.outcome === 'completed') {
    const done = step.outcome === 'completed'
    return (
      <div className={styles.status} role="status">
        {done ? null : <Spinner variant="light" size={40} label="Waiting for the MANA" />}
        <p className={styles.statusText}>
          {done
            ? `${manaFigure(step.manaAmount)} is in your wallet on ${network}.`
            : `Transak is sending ${manaFigure(step.manaAmount).replace('Your MANA', 'your MANA')} to your wallet on ${network}. It can take a few minutes, and you can close this window.`}
        </p>
        {done && step.txHref ? (
          <a className={styles.tx} href={step.txHref} target="_blank" rel="noreferrer">
            View transaction
          </a>
        ) : null}
        <Button size="lg" className={styles.continue} onClick={onClose}>
          {done ? 'Done' : 'Close'}
        </Button>
      </div>
    )
  }
  if (step.outcome === 'untracked') {
    return (
      <div className={styles.status} role="status">
        <p className={styles.statusText}>
          {`If Transak took your payment, ${manaFigure(step.manaAmount).replace('Your MANA', 'your MANA')} still arrives in your wallet on ${network}, and your balance will show it.`}
        </p>
        <Button size="lg" className={styles.continue} onClick={onClose}>
          Close
        </Button>
      </div>
    )
  }
  const ended = ENDED[step.outcome]
  return (
    <div className={styles.status} role="status">
      <p className={styles.statusText}>{ended.text}</p>
      {step.reason ? <p className={styles.reason}>{step.reason}</p> : null}
      <div className={styles.actions}>
        {step.onRetry ? (
          <Button size="lg" onClick={step.onRetry}>
            Try again
          </Button>
        ) : null}
        <Button size="lg" variant="secondary" onClick={onClose}>
          Close
        </Button>
      </div>
    </div>
  )
}

function titleOf(step: ShopBuyManaStep): string {
  if (step.kind !== 'status') return 'Buy MANA'
  if (step.outcome === 'pending') return 'Your MANA is on its way'
  if (step.outcome === 'completed') return 'Your MANA arrived'
  if (step.outcome === 'untracked') return UNTRACKED_TITLE
  return ENDED[step.outcome].title
}

/**
 * The Buy MANA dialog. `choose` picks the network (Ethereum or Polygon MANA), for a caller that doesn't know it;
 * `widget` shows Transak's checkout in a frame, which asks for the amount; `status` says how the order is going or how
 * it ended. A click outside the frame doesn't close the dialog while the buyer is in Transak's checkout.
 */
export function ShopBuyManaDialog({ step, onClose }: ShopBuyManaDialogProps) {
  return (
    <Modal
      className={styles.dialog}
      title={titleOf(step)}
      description={step.kind === 'choose' ? 'Pay by card. Transak sends the MANA straight to your wallet.' : undefined}
      closeOnBackdrop={step.kind !== 'widget'}
      onClose={onClose}
    >
      {step.kind === 'choose' ? (
        <Choose step={step} />
      ) : step.kind === 'widget' ? (
        <div className={styles.widget}>
          <Spinner
            variant="light"
            size={40}
            label={step.url ? 'Loading Transak' : 'Waiting for Transak'}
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
        <Status step={step} onClose={onClose} />
      )}
    </Modal>
  )
}
