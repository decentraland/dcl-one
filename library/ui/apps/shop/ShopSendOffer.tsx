// An offer on an item or a token, as the design system's Web file draws it (Send Offer (DCL-ONE), 3628:11047): the web
// modal with its title bar and the buyer's MANA balance, a line saying what to set, the item as a cart-item, and the
// price and the expiration date side by side (stacked on a phone); then "Offer sent!" with the success illustration, My
// offers and Continue shopping, one under the other on a phone. Two differences from the design: Cancel beside Send
// offer, as the Shop's other dialogs have it, and the amount on Send offer, since an email account signs without being
// asked again; and what the page
// it replaces also showed, a notice above the item (the network, an earlier offer), the steps of an offer being sent, and
// a message in place of the fields when the buyer can't offer. The caller owns the offer, the balance and the write; this only
// draws them.

import { useEffect, useId, useRef, type MouseEventHandler, type ReactNode } from 'react'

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
import { ShopContractLink } from './ShopContractLink'
import { ShopEthereumFundsCheck, type ShopEthereumFundsCheckProps } from './ShopEthereumFundsCheck'
import illustrationSuccess from './assets/modal/illustration-success.png'
import { fitsManaAction, ShopManaAction } from './ShopManaAction'
import { ShopManaMark } from './ShopManaMark'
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
      onExpiresAt: (value: string) => void
      expiresAtError?: string
      /** Under the fields: how long the offer lasts and what ending it sooner takes. */
      expiryNote?: string
      /** An email account's offer on Ethereum: what it needs, under the fields. */
      ethereum?: ShopSendOfferEthereum
      /** The write's failure, or what the form still waits for, under the fields. */
      status?: ReactNode
      /** The offer is being sent: this takes the fields' place, and the dialog can't be closed. */
      sending?: ShopSendOfferSending
      /**
       * The MANA that Send offer sends, whole, such as "2,500"; left out while there is none. The button says it, or a line
       * over the buttons when it is too long to fit there.
       */
      amount?: string
      /** What sending the offer also lets a contract take, over the buttons; left out when nothing new is approved. */
      approval?: ShopSendOfferApproval
      /** The account's open offers, with this one, add up to more MANA than it has. It can still send it. */
      beyondBalance?: { total: string; balance: string; getManaHref: string }
      canSend: boolean
      onSend: () => void
    }
  | {
      /** Why this buyer can't offer, or what they need first, in place of the fields. */
      kind: 'message'
      message: ReactNode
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
  /** The amount after "My MANA Balance:" under the title, such as a MANA amount; left out while it can't be told. */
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

/** The offer dialog: `form` while the buyer sets it, `message` when they can't, `sent` once it is out. */
export function ShopSendOffer({ item, step, balance, notice, onClose }: ShopSendOfferProps) {
  const formId = useId()
  const amountId = useId()
  const termsId = useId()
  const isSending = step.kind === 'form' && !!step.sending
  const wasSending = useRef(false)
  const outcome = useRef<HTMLElement | null>(null)
  const setOutcome = (element: HTMLElement | null) => {
    outcome.current = element
  }
  // What was sent took the focus with it: unless the caller put it back, the form or the sent offer
  // takes it.
  useEffect(() => {
    if (wasSending.current && !isSending && document.activeElement === document.body) outcome.current?.focus()
    wasSending.current = isSending
  }, [isSending])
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
          <p className={styles.text}>Your offer has been sent successfully! You can find your bid in your offers.</p>
        </div>
      </Modal>
    )
  const sending = step.kind === 'form' ? step.sending : undefined
  const dialog = {
    layout: 'titled',
    title: sending ? 'Sending your offer' : 'Make an offer',
    subtitle: balance != null ? <>My MANA Balance: {balance}</> : undefined,
    dismissible: !sending,
    closeButton: !sending,
    closeOnBackdrop: false,
    onClose
  } as const
  // An amount too long for the button is never left out: an email account signs it without being asked again.
  const spelledOut = step.kind === 'form' && step.amount && !fitsManaAction(step.amount) ? { amount: step.amount, network: step.network } : null
  const terms = step.kind === 'form' && (step.approval || step.beyondBalance) ? { approval: step.approval, beyond: step.beyondBalance } : null
  const mark = step.kind === 'form' ? <ShopManaMark network={step.network} size={16} tip={false} /> : null
  const body = (
    <div className={styles.body}>
      {sending ? null : <p className={styles.lead}>Set a price and expiration date for your bid on {item.name}.</p>}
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
          item.price && item.priceInUsd ? (
            <span className={styles.price}>
              {item.price} <span className={styles.usd}>{item.priceInUsd}</span>
            </span>
          ) : (
            (item.price ?? null)
          )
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
          <div className={styles.fields}>
            <InputWebCreatorTools
              label="Price"
              inputMode="decimal"
              value={step.price}
              placeholder="0"
              leadingIcon={<ShopManaMark network={step.network} size={16} tip={false} />}
              error={step.priceError}
              suffix={step.priceInUsd}
              onChange={(event) => step.onPrice(event.target.value)}
            />
            <InputWebCreatorTools
              label="Expiration Date"
              type="date"
              value={step.expiresAt}
              min={step.minExpiresAt}
              error={step.expiresAtError}
              onChange={(event) => step.onExpiresAt(event.target.value)}
            />
          </div>
          {step.expiryNote ? <p className={styles.note}>{step.expiryNote}</p> : null}
          {step.ethereum?.kind === 'covered' ? (
            <p className={styles.note}>Your MANA is already authorized, so sending this offer costs no network fee.</p>
          ) : step.ethereum ? (
            <ShopEthereumFundsCheck {...step.ethereum} />
          ) : null}
          {spelledOut ? (
            <p id={amountId} className={styles.amount}>
              You&apos;re offering <ShopManaMark network={spelledOut.network} size={16} tip={false} /> <strong>{spelledOut.amount} MANA</strong>
            </p>
          ) : null}
          {terms ? (
            <div id={termsId} className={styles.terms}>
              {terms.approval ? (
                <p className={styles.approval}>
                  Sending it also lets{' '}
                  <ShopContractLink name={terms.approval.contract.name} href={terms.approval.contract.href} /> take up to{' '}
                  <strong>
                    {mark} {terms.approval.total} MANA
                  </strong>{' '}
                  on {terms.approval.chain}
                  {terms.approval.parts ? (
                    <>
                      : {terms.approval.parts.offer} for this offer and {terms.approval.parts.others} for your other open offers. It&apos;s one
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
                  action={
                    <a href={terms.beyond.getManaHref} target="_blank" rel="noopener noreferrer" aria-label="Get MANA (opens in a new tab)">
                      Get MANA
                    </a>
                  }
                >
                  Your open offers add up to {terms.beyond.total} MANA and you have {terms.beyond.balance}. If one is accepted, you may need to add
                  MANA for the others.
                </Alert>
              ) : null}
            </div>
          ) : null}
          {step.status}
        </form>
      ) : (
        step.message
      )}
    </div>
  )
  if (step.kind === 'message') return <Modal {...dialog}>{body}</Modal>
  return (
    <Modal
      {...dialog}
      actionsLayout="stack-on-phone"
      actions={[
        sending ? null : (
          <Button key="cancel" size="lg" viewport="responsive" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
        ),
        <Button
          key="send"
          size="lg"
          viewport="responsive"
          type="submit"
          form={formId}
          disabled={!step.canSend || !!sending}
          aria-describedby={sending ? undefined : [spelledOut && amountId, terms && termsId].filter(Boolean).join(' ') || undefined}
        >
          {sending ? (
            'Sending…'
          ) : step.amount && !spelledOut ? (
            <ShopManaAction action="Offer" amount={step.amount} network={step.network} />
          ) : (
            'Send offer'
          )}
        </Button>
      ]}
    >
      {body}
    </Modal>
  )
}
