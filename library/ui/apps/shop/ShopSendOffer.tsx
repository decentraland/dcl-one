// An offer on an item or a token, as the design system's Web file draws it (Offers · DCL-ONE): the web modal with its title
// bar and the buyer's MANA balance, a line saying what to set, the item as a cart-item, the amount and the expiration date
// side by side (stacked on a phone), what the offer may take, and Send offer. A wallet that hasn't authorized its MANA then
// completes the offer in two steps, Authorize and Sign, each its own press; then "Offer sent!" with the success
// illustration, My offers and Continue shopping, one under the other on a phone. Not in the design: a notice above the
// item (the network, an earlier offer), the steps of an offer sent in one press, what the wallet waits for while a step is
// under way, and a message in place of the fields when the buyer can't offer. The caller owns the offer, the balance and
// the write; this only draws them.

import { useEffect, useId, useRef, useState, type MouseEventHandler, type ReactNode } from 'react'

import { Alert } from '../../components/Alert/Alert'
import { Button } from '../../components/Button/Button'
import { CartItem } from '../../components/CartItem/CartItem'
import { InputWebCreatorTools } from '../../components/InputWebCreatorTools/InputWebCreatorTools'
import { ItemThumb } from '../../components/ItemThumb/ItemThumb'
import { Modal } from '../../components/Modal/Modal'
import { ProfilePic } from '../../components/ProfilePic/ProfilePic'
import type { RarityTagRarity } from '../../components/RarityTag/RarityTag'
import { Spinner } from '../../components/Spinner/Spinner'
import { GeneralCheck, GeneralTime } from '../../foundations/icons/general'
import { ShopAuthorizeSteps } from './ShopAuthorizeSteps'
import { ShopContractLink } from './ShopContractLink'
import { ShopEthereumFundsCheck, type ShopEthereumFundsCheckProps } from './ShopEthereumFundsCheck'
import illustrationSuccess from './assets/modal/illustration-success.png'
import { ShopManaMark } from './ShopManaMark'
import { ShopManaText } from './ShopManaText'
import styles from './ShopSendOffer.module.css'

export type ShopSendOfferNetwork = 'polygon' | 'ethereum'

export type ShopSendOfferItem = {
  name: string
  image?: string | null
  rarity?: RarityTagRarity
  /** The item's creator, beside a 20px picture. */
  creator?: { name: string; picture?: string }
  /** In the creator's place, for what has none: what it is, such as "Estate · 3 parcels". */
  detail?: string
  /** What the offer is for, when the name doesn't say it whole, such as "all 3 parcels of Sunset Estate". */
  whole?: string
  /** The item's price when it has one, such as a Credits or MANA amount; none for a token that isn't for sale. */
  price?: ReactNode
  /** A MANA price in dollars, after it, such as "≈ $3.79". */
  priceInUsd?: string
}

/**
 * The approval that goes out with the offer, when the wallet's allowance is short: one for all the account's open offers.
 * Amounts are whole MANA to show, such as "180".
 */
export type ShopSendOfferApproval = {
  /** The most the contract may take once it is approved. */
  total: string
  /** Of that, this offer's and the other open offers'; left out when this is the only one. */
  parts?: { offer: string; others: string }
  /** The contract that takes it, by name, with a link to its address. */
  contract: { name: string; href?: string }
  /** The network it is on, such as "Polygon". */
  chain: string
}

/**
 * What an email account needs to send the offer on Ethereum from its own address: its MANA, and ETH for the approval's
 * network fee. `covered`: the MANA is already authorized, so nothing is paid.
 */
export type ShopSendOfferEthereum = { kind: 'covered' } | ({ kind: 'pays' } & Omit<ShopEthereumFundsCheckProps, 'feeOnly'>)

/** One of the steps an offer takes: `current` is the one under way, or waiting for the buyer in their wallet. */
export type ShopSendOfferSendStep = {
  id: string
  label: ReactNode
  /** Under the label, such as the contract an approval is for. */
  detail?: ReactNode
  state: 'waiting' | 'current' | 'done'
}

/** An offer on its way. */
export type ShopSendOfferSending = {
  /** What happens now, or what the buyer has to do for it, such as "Sign the offer in your wallet." */
  lead: string
  /** Every step of it, in order; left out when it has only the one the lead says. */
  steps?: readonly ShopSendOfferSendStep[]
}

export type ShopSendOfferStep =
  | {
      /** The price and the expiration date, then Send offer. */
      kind: 'form'
      /** The MANA the offer is made in, which the price field's mark shows. */
      network: ShopSendOfferNetwork
      price: string
      onPrice: (value: string) => void
      priceError?: string
      /** What the typed MANA is worth, at the end of the field, such as "≈ $47.30"; left out while it can't be told. */
      priceInUsd?: string
      /** `YYYY-MM-DD`, as a date field takes it. */
      expiresAt: string
      /** The first day the expiration may be, `YYYY-MM-DD`. */
      minExpiresAt: string
      /** The last day it may be, `YYYY-MM-DD`; left out when there is none. */
      maxExpiresAt?: string
      onExpiresAt: (value: string) => void
      expiresAtError?: string
      /** Under the fields: how long the offer lasts and what ending it sooner takes. */
      expiryNote?: string
      /** An email account's offer on Ethereum: what it needs, under the fields. */
      ethereum?: ShopSendOfferEthereum
      /** The write's failure, or what the form still waits for, under the fields. */
      status?: ReactNode
      /** Sending it failed, which `status` says. */
      failed?: boolean
      /** The offer is being sent: this takes the fields' place, and the dialog can't be closed. */
      sending?: ShopSendOfferSending
      /** The MANA offered, whole, such as "2,500", which a line over the button says; left out while there is none. */
      amount?: string
      /**
       * What sending the offer also lets a contract take, over the button; left out when nothing new is approved, or when
       * the buyer authorizes it in a step of its own (`complete`).
       */
      approval?: ShopSendOfferApproval
      /** The account's open offers, with this one, add up to more MANA than it has. It can still send it. */
      beyondBalance?: { total: string; balance: string; getManaHref: string }
      canSend: boolean
      onSend: () => void
    }
  | ({
      /** The offer's MANA isn't authorized yet: Authorize, then Sign, each its own press. */
      kind: 'complete'
      /** The network the offer is made on, whose mark its MANA takes. */
      network: 'ethereum' | 'polygon'
      /** Where the account changes what its MANA is authorized for. */
      settingsHref: string
      /** The step is under way: what the wallet waits for, or what is being done. The dialog can't be closed meanwhile. */
      busy?: string
      /** What is being done is only a read, with nothing at the wallet: the dialog can still be closed. */
      reading?: boolean
      /** The step's failure, over its button. */
      status?: ReactNode
      onNext: () => void
    } & (
      | {
          at: 'authorize'
          /** What Authorize lets the contract take. */
          approval: ShopSendOfferApproval
          /** Authorizing has a network fee, as it has on Ethereum. */
          networkFee?: boolean
        }
      | {
          at: 'sign'
          /** The offer's MANA, whole, such as "2,500". */
          amount: string
        }
    ))
  | {
      /** Why this buyer can't offer, or what they need first, in place of the fields. */
      kind: 'message'
      message: ReactNode
      /** What gets them there, such as connecting a wallet; left out when nothing here does. */
      action?: { label: string; onClick: () => void }
    }
  | {
      /** The offer is out. My offers is a link; Continue shopping closes. */
      kind: 'sent'
      myOffers: { href: string; onClick?: MouseEventHandler<HTMLAnchorElement> }
      onContinue: () => void
    }

export type ShopSendOfferProps = {
  item: ShopSendOfferItem
  step: ShopSendOfferStep
  /** The amount after "MANA balance:" under the title, such as a MANA amount; left out while it can't be told. */
  balance?: ReactNode
  /** Above the item, such as the network the offer is on or an earlier offer on it. */
  notice?: ReactNode
  onClose: () => void
}

const STEP_SAYS = { waiting: 'Not started', current: 'In progress', done: 'Done' } as const

/** The offer on its way. It takes the focus from the field or button the offer was sent with, which are off meanwhile. */
function Sending({ lead, steps }: ShopSendOfferSending) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => ref.current?.focus(), [])
  return (
    <div ref={ref} className={styles.sending} tabIndex={-1} role="group" aria-label="Sending your offer">
      <div className={styles.now}>
        <Spinner variant="thick" size={40} aria-hidden />
        <p className={styles.nowLead} role="status">
          {lead}
        </p>
        <p className={styles.note}>Keep this open until your offer is sent.</p>
      </div>
      {steps?.length ? (
        <ol className={styles.steps}>
          {steps.map(({ id, label, detail, state }) => (
            <li key={id} className={styles.step} data-step={id} data-state={state} aria-current={state === 'current' ? 'step' : undefined}>
              <span className={styles.stepMark} role="img" aria-label={STEP_SAYS[state]}>
                {state === 'done' ? (
                  <GeneralCheck size={20} aria-hidden="true" focusable="false" />
                ) : state === 'current' ? (
                  <Spinner variant="light" size={20} aria-hidden />
                ) : (
                  <GeneralTime size={20} aria-hidden="true" focusable="false" />
                )}
              </span>
              <span className={styles.stepText}>
                <span className={styles.stepLabel}>{label}</span>
                {detail ? <span className={styles.stepDetail}>{detail}</span> : null}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  )
}

/** Where an offer whose MANA isn't authorized yet is, and what its step does. */
function CompleteOffer({ item, step }: { item: ShopSendOfferItem; step: Extract<ShopSendOfferStep, { kind: 'complete' }> }) {
  const shared = { label: "Your offer's steps", action: 'Sign', settingsHref: step.settingsHref, busy: step.busy, status: step.status }
  return step.at === 'authorize' ? (
    <ShopAuthorizeSteps {...shared} at="authorize" permission={{ ...step.approval, of: 'mana', network: step.network, for: 'offer', networkFee: step.networkFee }} />
  ) : (
    <ShopAuthorizeSteps
      {...shared}
      at="action"
      title="Sign your offer"
      lead={
        <>
          MANA authorized. Sign to place your offer of <ShopManaText network={step.network} amount={step.amount} /> for {item.name}.
        </>
      }
      unless="sign this offer"
    />
  )
}

/**
 * The offer dialog: `form` while the buyer sets it, `complete` while they authorize and sign it, `message` when they can't
 * offer, `sent` once it is out.
 */
export function ShopSendOffer({ item, step, balance, notice, onClose }: ShopSendOfferProps) {
  const formId = useId()
  const takesId = useId()
  const termsId = useId()
  // What holds the focus of its own: an offer on its way, or one of its two steps.
  const held = step.kind === 'complete' || (step.kind === 'form' && !!step.sending)
  const wasHeld = useRef(false)
  const outcome = useRef<HTMLElement | null>(null)
  const setOutcome = (element: HTMLElement | null) => {
    outcome.current = element
  }
  // What was sent took the focus with it: unless the caller put it back, the form or the sent offer
  // takes it.
  useEffect(() => {
    if (wasHeld.current && !held && document.activeElement === document.body) outcome.current?.focus()
    wasHeld.current = held
  }, [held])
  // While the balance is checked for the amount just typed the warning leaves: what it said last still stands, not said again.
  const checking = step.kind === 'form' && step.ethereum?.kind === 'pays' && step.ethereum.funds === 'checking'
  const [warned, setWarned] = useState(false)
  const beyond = (step.kind === 'form' && !!step.beyondBalance) || (checking && warned)
  if (beyond !== warned) setWarned(beyond)
  // On a phone, what to do with the form leaves its place to why it wasn't sent. It doesn't come back: the fields under it
  // would move while they are typed in.
  const [tried, setTried] = useState(false)
  if (step.kind === 'form' && step.failed && !tried) setTried(true)
  if (step.kind === 'sent')
    return (
      <Modal
        layout="titled"
        title="Offer sent!"
        onClose={onClose}
        actionsLayout="stack-on-phone"
        actions={[
          <Button key="offers" size="lg" viewport="responsive" variant="secondary" href={step.myOffers.href} onClick={step.myOffers.onClick}>
            My offers
          </Button>,
          <Button key="continue" size="lg" viewport="responsive" onClick={step.onContinue}>
            Continue shopping
          </Button>
        ]}
      >
        <div ref={setOutcome} tabIndex={-1} className={styles.sent} role="status">
          <img className={styles.illustration} src={illustrationSuccess} alt="" width={64} height={64} />
          <p className={styles.text}>You can track your offer in My offers.</p>
        </div>
      </Modal>
    )
  const subtitle =
    balance != null ? (
      <>
        MANA balance: <span className={styles.balance}>{balance}</span>
      </>
    ) : undefined
  if (step.kind === 'complete') {
    const waiting = step.busy !== undefined
    const closes = !waiting || step.reading === true
    return (
      <Modal
        layout="titled"
        title="Complete your offer"
        subtitle={subtitle}
        dismissible={closes}
        closeButton={closes}
        closeOnBackdrop={false}
        onClose={onClose}
        actions={
          <Button key="next" size="xl" viewport="responsive" className={styles.next} loading={waiting} onClick={step.onNext}>
            {step.at === 'authorize' ? 'Authorize' : 'Sign offer'}
          </Button>
        }
      >
        <CompleteOffer item={item} step={step} />
      </Modal>
    )
  }
  const sending = step.kind === 'form' ? step.sending : undefined
  const dialog = {
    layout: 'titled',
    title: sending ? 'Sending your offer' : 'Make an offer',
    subtitle,
    dismissible: !sending,
    closeButton: !sending,
    closeOnBackdrop: false,
    onClose
  } as const
  // An email account signs without being asked again, so the whole amount is always over the button.
  const takes = step.kind === 'form' && step.amount && !step.priceError ? { amount: step.amount, network: step.network } : null
  const terms = step.kind === 'form' && (step.approval || step.beyondBalance) ? { approval: step.approval, beyond: step.beyondBalance, network: step.network } : null
  const body = (
    <div className={styles.body}>
      {sending || step.kind === 'message' ? null : <p className={tried ? `${styles.lead} ${styles.tried}` : styles.lead}>Set your offer amount and expiration date for {item.whole ?? item.name}.</p>}
      {notice}
      <CartItem
        art={<ItemThumb image={item.image} rarity={item.rarity} size={137} />}
        title={item.name}
        creator={
          item.creator
            ? {
                name: item.creator.name,
                avatar: <ProfilePic name={item.creator.name} src={item.creator.picture} alt="" size={20} />
              }
            : item.detail
              ? { name: item.detail }
              : undefined
        }
        price={
          item.price ? (
            <span className={styles.price}>
              {item.price}
              {item.priceInUsd ? (
                <>
                  {' '}
                  <span className={styles.usd}>{item.priceInUsd}</span>
                </>
              ) : null}
            </span>
          ) : null
        }
      />
      {sending ? <Sending {...sending} /> : null}
      {step.kind === 'form' ? (
        // Kept, out of view, while the offer is sent: what it was sent with can take the focus back if it comes to that.
        <form
          ref={setOutcome}
          tabIndex={-1}
          id={formId}
          hidden={!!sending}
          className={styles.form}
          aria-label={`Offer on ${item.name}`}
          onSubmit={(event) => {
            event.preventDefault()
            if (step.canSend && !sending) step.onSend()
          }}
        >
          <div className={styles.group}>
            <div className={styles.fields}>
              <InputWebCreatorTools
                label="Offer amount"
                inputMode="decimal"
                value={step.price}
                placeholder="0"
                leadingIcon={<ShopManaMark network={step.network} size={20} className={styles.mark} tip={false} />}
                error={step.priceError}
                suffix={step.priceInUsd}
                onChange={(event) => step.onPrice(event.target.value)}
              />
              <InputWebCreatorTools
                label="Expiration date"
                type="date"
                value={step.expiresAt}
                min={step.minExpiresAt}
                max={step.maxExpiresAt}
                error={step.expiresAtError}
                onChange={(event) => step.onExpiresAt(event.target.value)}
              />
            </div>
            {step.expiryNote ? <p className={styles.note}>{step.expiryNote}</p> : null}
          </div>
          {step.ethereum?.kind === 'covered' ? (
            <p className={styles.note}>Your MANA is already authorized, so sending this offer costs no network fee.</p>
          ) : step.ethereum ? (
            <ShopEthereumFundsCheck {...step.ethereum} />
          ) : null}
          <div className={styles.group}>
            {takes ? (
              // It has the amount being typed, and the button reads it out: announced by itself, it would speak at every key.
              <Alert id={takesId} tone="info" role="note">
                Up to <ShopManaText network={takes.network} amount={takes.amount} />
                {takes.network === 'ethereum' ? ' on Ethereum' : null} will leave your account only if the seller accepts your offer.
              </Alert>
            ) : null}
            {terms ? (
              <div id={termsId} className={styles.terms}>
                {terms.approval ? (
                  <p className={styles.approval}>
                    Sending it also lets{' '}
                    <ShopContractLink name={terms.approval.contract.name} href={terms.approval.contract.href} /> take up to{' '}
                    <strong>
                      <ShopManaText network={terms.network} amount={terms.approval.total} />
                    </strong>{' '}
                    on {terms.approval.chain}
                    {terms.approval.parts ? (
                      <>
                        : <ShopManaText network={terms.network} amount={terms.approval.parts.offer} unit="hidden" /> for this offer and{' '}
                        <ShopManaText network={terms.network} amount={terms.approval.parts.others} unit="hidden" /> for your other open offers. It&apos;s one
                        approval for all of them, and it
                      </>
                    ) : (
                      '. The approval'
                    )}{' '}
                    stays even if this offer isn&apos;t sent.
                  </p>
                ) : null}
                {terms.beyond ? (
                  <Alert
                    tone="warning"
                    role="note"
                    action={
                      <a href={terms.beyond.getManaHref} target="_blank" rel="noopener noreferrer" aria-label="Get MANA (opens in a new tab)">
                        Get MANA
                      </a>
                    }
                  >
                    Your open offers add up to <ShopManaText network={terms.network} amount={terms.beyond.total} /> and you have{' '}
                    <ShopManaText network={terms.network} amount={terms.beyond.balance} unit="hidden" />. If one is accepted, you may need to add
                    MANA for the others.
                  </Alert>
                ) : null}
              </div>
            ) : null}
            {step.status}
          </div>
          {/* The warning's appearance, read out once: its figures change with every key, and Send offer reads those. It stays
              out of the group, which takes no room while it is empty. */}
          <span className={styles.srOnly} role="status">
            {beyond ? 'With this offer, your open offers add up to more than your MANA.' : null}
          </span>
        </form>
      ) : (
        step.message
      )}
    </div>
  )
  if (step.kind === 'message')
    return (
      <Modal
        {...dialog}
        actions={
          step.action ? (
            <Button key="action" size="xl" viewport="responsive" onClick={step.action.onClick}>
              {step.action.label}
            </Button>
          ) : undefined
        }
      >
        {body}
      </Modal>
    )
  return (
    <Modal
      {...dialog}
      actions={
        <Button
          key="send"
          size="xl"
          viewport="responsive"
          className={styles.next}
          type="submit"
          form={formId}
          disabled={!step.canSend || !!sending}
          aria-describedby={sending ? undefined : [takes && takesId, terms && termsId].filter(Boolean).join(' ') || undefined}
        >
          {sending ? 'Sending…' : 'Send offer'}
        </Button>
      }
    >
      {body}
    </Modal>
  )
}
