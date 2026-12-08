// Buy MANA by card: the network and the amount, Transak's widget, then how the order ended. Built from the design
// system's Modal and the Shop's option rows (no Figma frame yet); the caller owns the widget URL, the order and the
// polling. The old Marketplace's buy-MANA-with-fiat modal (decentraland-dapps BuyManaWithFiatModal) is its model.

import { useId, useState, type ReactNode, type Ref } from 'react'

import { Button } from '../../components/Button/Button'
import { Chip } from '../../components/Chip/Chip'
import { InputWebCreatorTools } from '../../components/InputWebCreatorTools/InputWebCreatorTools'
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
      /** The amount in USD as typed or picked. */
      amount: string
      onNetwork: (network: ShopBuyManaNetwork) => void
      onAmount: (amount: string) => void
      onContinue: () => void
      /** The widget is being prepared: Continue waits. */
      busy?: boolean
      /** Why the widget could not open. */
      error?: string | null
      /** What the amount buys, under it ("≈ 500 MANA"). */
      estimate?: ReactNode
    }
  | {
      kind: 'widget'
      url: string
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
      /** Back to the network and the amount, after an order that ended without MANA. */
      onRetry?: () => void
    }

export type ShopBuyManaDialogProps = {
  step: ShopBuyManaStep
  /** The amounts offered in one tap, in USD. */
  presets?: readonly number[]
  onClose: () => void
}

const NETWORKS: readonly { network: ShopBuyManaNetwork; label: string; note: string }[] = [
  { network: 'ethereum', label: 'Ethereum MANA', note: 'What LAND and NAMEs are priced in.' },
  { network: 'polygon', label: 'Polygon MANA', note: 'What wearables and emotes are priced in.' }
]

const NETWORK_NAME: Record<ShopBuyManaNetwork, string> = { ethereum: 'Ethereum', polygon: 'Polygon' }

/**
 * An amount in dollars as typed, around any spaces: up to 7 digits, then at most two decimals (`75`, `75.5`, `75.50`,
 * `007`), or the decimals alone (`.5`). No sign, exponent, hex or thousands separator.
 */
const DOLLARS = /^(\d{1,7}(\.\d{1,2})?|\.\d{1,2})$/
/** What a field may hold on the way to one (`75.`, `.`), which shows no error yet. */
const DOLLARS_TYPING = /^\d{0,7}(\.\d{0,2})?$/

/**
 * What the field says about its text, if anything: nothing while it can still become an amount (`75.`, `0`, `0.0`), or
 * why it can't (`1e3`; `0.00`, a finished zero).
 */
function amountError(text: string): string | undefined {
  const trimmed = text.trim()
  if (!DOLLARS_TYPING.test(trimmed)) return 'Enter an amount in dollars, like 75 or 75.50.'
  if (/\.\d{2}$/.test(trimmed) && Number(trimmed) === 0) return 'Enter an amount greater than $0.'
  return undefined
}

/**
 * A typed amount in USD, or null while it isn't one: empty, not a plain dollar amount (`1e3`, `0x64`, `-5`, `1.234`),
 * cut short (`75.`), or zero (`0`, `0.00`).
 */
export function buyManaAmount(text: string): number | null {
  const trimmed = text.trim()
  if (!DOLLARS.test(trimmed)) return null
  const value = Number(trimmed)
  return value > 0 ? value : null
}

function manaFigure(amount: number | undefined): string {
  return amount === undefined ? 'Your MANA' : `${amount.toLocaleString('en-US', { maximumFractionDigits: 2 })} MANA`
}

const UNTRACKED_TITLE = 'We stopped checking this order'

const ENDED: Record<Exclude<ShopBuyManaOutcome, 'pending' | 'completed' | 'untracked'>, { title: string; text: string }> = {
  failed: { title: "The payment didn't go through", text: "Transak couldn't complete this purchase. No MANA was sent." },
  cancelled: { title: 'The purchase was cancelled', text: 'No MANA was sent.' },
  refunded: { title: 'The payment was refunded', text: 'Transak refunded this purchase. No MANA was sent.' }
}

function Choose({ step, presets }: { step: Extract<ShopBuyManaStep, { kind: 'choose' }>; presets: readonly number[] }) {
  const name = useId()
  const amount = buyManaAmount(step.amount)
  // Where the amount came from: a preset leaves the field empty, while typed text stays in it as typed, even when it
  // passes through a preset's value on the way (typing 1000 goes through 100).
  const [typed, setTyped] = useState(() => step.amount !== '' && !presets.includes(amount ?? NaN))
  return (
    <form
      className={styles.form}
      onSubmit={(event) => {
        event.preventDefault()
        if (amount !== null && !step.busy) step.onContinue()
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
      <fieldset className={styles.fieldset}>
        <legend className={styles.legend}>Amount (USD)</legend>
        <div className={styles.amounts}>
          {presets.map((preset) => (
            <Chip
              key={preset}
              variant="dark"
              label={`$${preset}`}
              selected={!typed && amount === preset}
              onClick={() => {
                setTyped(false)
                step.onAmount(String(preset))
              }}
            />
          ))}
        </div>
        <InputWebCreatorTools
          label="Other amount in USD"
          labelHidden
          inputMode="decimal"
          autoComplete="off"
          placeholder="Other amount"
          leadingIcon={<span aria-hidden="true">$</span>}
          value={typed ? step.amount : ''}
          error={amountError(typed ? step.amount : '')}
          onChange={(event) => {
            setTyped(true)
            step.onAmount(event.target.value)
          }}
        />
        {step.estimate ? <p className={styles.estimate}>{step.estimate}</p> : null}
      </fieldset>
      {step.error ? (
        <p className={styles.error} role="alert">
          {step.error}
        </p>
      ) : null}
      <Button type="submit" size="lg" className={styles.continue} disabled={amount === null} loading={step.busy}>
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
 * The Buy MANA dialog. `choose` picks the network (Ethereum or Polygon MANA) and the amount in USD; `widget` shows
 * Transak's checkout in a frame; `status` says how the order is going or how it ended.
 */
export function ShopBuyManaDialog({ step, presets = [50, 100, 250], onClose }: ShopBuyManaDialogProps) {
  return (
    <Modal
      className={styles.dialog}
      title={titleOf(step)}
      description={step.kind === 'choose' ? 'Pay by card. Transak sends the MANA straight to your wallet.' : undefined}
      onClose={onClose}
    >
      {step.kind === 'choose' ? (
        <Choose step={step} presets={presets} />
      ) : step.kind === 'widget' ? (
        <div className={styles.widget}>
          <Spinner variant="light" size={40} label="Loading Transak" className={styles.widgetSpinner} />
          <iframe
            ref={step.frameRef}
            className={styles.frame}
            src={step.url}
            title="Transak checkout"
            allow="camera;microphone;payment"
          />
        </div>
      ) : (
        <Status step={step} onClose={onClose} />
      )}
    </Modal>
  )
}
