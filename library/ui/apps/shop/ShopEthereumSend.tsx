// A purchase an account pays on Ethereum from its own address, once confirmed: its transactions on their way, the fee
// that rose past what was confirmed before a step was sent (what the steps before it cost), a purchase that didn't go
// through (what each step cost), one Ethereum hasn't confirmed yet (no new try from here: it can still go through), and
// the purchase complete. On the web modal with its title bar, in the Buy MANA dialog's look.
import type { ReactNode, RefObject } from 'react'
import { Alert } from '../../components/Alert/Alert'
import { Button } from '../../components/Button/Button'
import { CartItem } from '../../components/CartItem/CartItem'
import { ShopEthereumItemArt } from './ShopEthereumItemArt'
import { Modal } from '../../components/Modal/Modal'
import { Spinner } from '../../components/Spinner/Spinner'
import { GeneralCheck, GeneralTime, GeneralWarning } from '../../foundations/icons/general'
import type { ManaWei } from '../../../shop/model/money'
import { formatEth, formatEthFee, formatUsdAbout, youHave, type ShopEthereumUsd } from './shopEthereumFunds'
import { ShopEthereumExplorer } from './ShopEthereumExplorer'
import { BLOCKED, type ShopEthereumItem, type ShopEthereumStep } from './ShopEthereumReview'
import { ShopCatalogueManaAmount } from './ShopCataloguePrice'
import illustrationError from './assets/modal/illustration-error-cross.png'
import dialog from './ShopBuyManaDialog.module.css'
import styles from './ShopEthereumPay.module.css'

/**
 * A step as it stands. `waiting`: not sent yet. `sent`: on its way. `confirmed` and `failed` (it reached Ethereum and was
 * turned down) cost their fee, given in `fee` (ETH wei) when it is known. An `approve` that is `waiting` with a `fee` is half
 * done: what was authorized before was cleared and paid for, and the new authorization wasn't sent. `cleared` says so
 * whether or not the fee is known, and for a new authorization that was turned down too: none is in place.
 */
export type ShopEthereumSentStep = { step: ShopEthereumStep; state: 'waiting' | 'sent' | 'confirmed' | 'failed'; fee?: bigint; cleared?: true }

/** A step when the fee moved: it went through (and cost its fee), or it wasn't sent. None is on its way. */
export type ShopEthereumFeeMovedStep = { step: ShopEthereumStep; state: 'confirmed' | 'waiting'; fee?: bigint; cleared?: true }

/** A step that went through, with its fee when it is known. */
export type ShopEthereumDoneStep<S extends ShopEthereumStep = ShopEthereumStep> = { step: S; state: 'confirmed'; fee?: bigint }

/** A complete purchase's steps: the purchase or the registration, after the MANA's authorization when it took one. */
export type ShopEthereumCompleteSteps =
  | readonly [ShopEthereumDoneStep<'buy' | 'register'>]
  | readonly [ShopEthereumDoneStep<'approve'>, ShopEthereumDoneStep<'buy' | 'register'>]

/**
 * Why a purchase was stopped before it was sent, as the check before sending found it: the item was `sold`, its listing
 * ended (`listing-ended`: cancelled or expired), its seller lets no marketplace take it now (`not-selling`) or the NAME was
 * registered first (`name-taken`). For a cancel, the offer
 * was accepted first (`accepted`). For a transfer: the token isn't the account's anymore (`moved`), the contract at the
 * address can't hold it (`cannot-receive`), its earlier tries the network lost can't be outbid with the most tip a
 * transfer may offer (`too-many-tries`), the address is one of Decentraland's contracts, on any chain, which the Shop
 * never sends a token to (`decentraland-contract`), it is an Estate with no parcels (`estate-empty`) or with other ones
 * than were reviewed (`estate-changed`), a NAME whose record went to its recipient isn't theirs anymore (`record-moved`), or
 * another transaction from the account is on its way and goes first (`another-pending`).
 * For a listing taken down: someone bought it before (`bought`), or rented it (`rented`), which also keeps a LAND from being
 * claimed back.
 * For an offer the account accepts: it was taken, cancelled or ran out (`offer-ended`), or who made it can't pay it now
 * (`bidder-short`).
 * For any sale: its token was reported as stolen (`reported`).
 * For a rent: the account rents this LAND already (`already-rented`); `sold` is somebody else renting it first; an
 * Estate with more parcels than can be rented from here (`too-large`).
 */
export type ShopEthereumRefusal =
  | 'sold'
  | 'listing-ended'
  | 'not-selling'
  | 'name-taken'
  | 'accepted'
  | 'moved'
  | 'cannot-receive'
  | 'too-many-tries'
  | 'decentraland-contract'
  | 'estate-empty'
  | 'estate-changed'
  | 'record-moved'
  | 'another-pending'
  | 'bought'
  | 'rented'
  | 'offer-ended'
  | 'bidder-short'
  | 'reported'
  | 'already-rented'
  | 'too-large'
  | 'reserved'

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
      /** Confirming it takes the place of an earlier send of the item, which the network lost and which can still go through. */
      replaces?: true
    }
  /**
   * `reverted`: a step reached Ethereum and was turned down; its fee is spent, the MANA isn't. `dropped`: another
   * transaction from the account took its place; nothing was charged for it.
   */
  | { kind: 'failed'; reason: 'reverted' | 'dropped'; steps: readonly ShopEthereumSentStep[] }
  /** Stopped before it was sent: `cause` says why when the check before sending could tell, and nothing more is guessed. */
  | { kind: 'failed'; reason: 'rejected'; cause?: ShopEthereumRefusal; steps: readonly ShopEthereumSentStep[] }
  /** Ethereum hasn't confirmed it yet, and it can still go through. */
  | { kind: 'unconfirmed' }
  /**
   * Every step went through: the item, bought at `price` (MANA wei), is the account's now. The steps say what each cost.
   * Without `price` (this browser didn't keep it) the item shows none.
   */
  | { kind: 'complete'; item: ShopEthereumItem; price?: bigint; steps: ShopEthereumCompleteSteps }

/**
 * What is being sent: a purchase, the approval an offer needs, the approval of the open offers alone, the cancellation of
 * an offer, a token to another account, a listing of the account's taken down, the permission a sale needs, an offer
 * accepted, a LAND of the account's claimed back after a rental, a rental, or the ENS record of a NAME of the account's taken
 * over from whoever controls it.
 */
export type ShopEthereumPurpose = 'purchase' | 'offer' | 'approval' | 'cancel' | 'transfer' | 'unlist' | 'allow' | 'allow-rentals' | 'accept' | 'take-back' | 'rent' | 'take-record'

/**
 * Who controls the ENS record of a NAME of the account's, as it was last read: the account (`taken`), somebody else (`open`),
 * or it couldn't be read (`unread`). `reading`: not known yet.
 */
export type ShopEthereumNameRecord = 'taken' | 'open' | 'unread' | 'reading'

export type ShopEthereumSendProps = {
  state: ShopEthereumSendState
  /** A purchase when missing. */
  purpose?: ShopEthereumPurpose
  /** The last transaction sent, on the block explorer. */
  txUrl?: string | null
  /** A transfer that didn't go through: the address an earlier transfer of the account's took the token to. */
  wentTo?: string | null
  /** A transfer that stopped before it was sent: who the account's earlier ones that can still go through are for. */
  stillOut?: readonly string[]
  /** A NAME's transfer that stopped with only its record given: whether the account still has the NAME; null when that couldn't be read. */
  stillHeld?: boolean | null
  /** The same transfer: whether the other account still controls the NAME; null when that couldn't be read. */
  stillGiven?: boolean | null
  /** Whether it is such a transfer: said even when neither of the two above could be read. */
  halfway?: boolean
  /**
   * The store holds this behind another send of the account: a new try would wait for it too, so none is offered. With
   * `onCheckAgain`, over a new fee or a failure, the screen says so, links that send (`txUrl`) and reads again in place of
   * the fee or of a new try. `'earlier-transfer'`: that send is an earlier transfer of the same token to someone else,
   * which may not end by itself, and the screen says so in those words.
   */
  waits?: boolean | 'earlier-transfer'
  /** `fee-moved` only: confirm the new fee. */
  onConfirmFee?: () => void
  /**
   * While what the main button does is under way: confirming a new fee or reading it again (`fee-moved`), or reading what a
   * new try needs first (Try again, `failed` and `unconfirmed`). The button shows it and takes no second click. It keeps the
   * keyboard focus: it is guarded, not disabled.
   */
  busy?: boolean
  /** `fee-moved` only, when the ETH doesn't cover the new fee: get more (Buy ETH). Without it the warning offers nothing. */
  onBuyEth?: () => void
  /** `fee-moved` only: what else to know before confirming the new fee. */
  warning?: ReactNode
  /** ETH bought by card is on its way: that button says View status. */
  ethOnItsWay?: boolean
  /** `fee-moved` only: the listing isn't the one that was confirmed, so the new fee can't be. The screen says so. */
  changed?: boolean
  /** `fee-moved` only: the token was reported as stolen, so the new fee can't be confirmed. It is said before `changed`. */
  reported?: boolean
  /**
   * `unconfirmed` only, once Ethereum no longer knows the transaction: review the purchase again. The new one takes the
   * place of the lost one, so at most one of the two goes through.
   */
  onTryAgain?: () => void
  /**
   * `failed` only, when a new try can be sent (a transfer whose token is still the account's, to an address that takes it):
   * review it again. Without it the failed screen offers only Done.
   */
  onRetry?: () => void
  /**
   * `failed` with `onRetry`, or `unconfirmed` with `onTryAgain`: what a new try reads first, and why (an Estate's parcels that
   * couldn't be read, or changed).
   */
  retryNote?: string
  /**
   * `failed` that a new try could otherwise send, or `unconfirmed` once Ethereum no longer knows the transaction: why no new
   * try can go (an Estate with no parcels). The screen says so in the warning box and offers only
   * Done, with no `onRetry` or `onTryAgain`.
   */
  whyNoNewTry?: string
  /**
   * `unconfirmed`, while there is no `onTryAgain`: look for the transaction again, and for what is on sale. `failed`, with no
   * `onRetry`, while the store waits for another send (`waits`): read it all again. `fee-moved`, when the last read couldn't
   * tell the balance (as after Buy ETH), or behind another send (`waits`): read the balance and the fee again. Short of ETH,
   * or behind another send, it takes the new fee's place.
   */
  onCheckAgain?: () => void
  /**
   * `unconfirmed` only, once Ethereum no longer knows the transaction and there is nothing to try again with: stop showing
   * the purchase. With `onCheckAgain` too, what is on sale couldn't be read: both are offered.
   */
  onDismiss?: () => void
  /** The purchase couldn't be put away: the browser didn't keep it. */
  dismissFailed?: boolean
  /**
   * `sending` and `unconfirmed`, for a rent: what shows is a rental sent earlier, which goes on, and not the one just chosen
   * in this dialog. The screen says so, and that nothing new was sent; or, with `onTryAgain`, that trying again rents what
   * was just chosen.
   */
  earlier?: boolean
  /**
   * A used NAME that was bought (`complete`), or whose ENS record wasn't taken over (`failed`, for `take-record`): who controls
   * the record. The NAME is the account's whatever it says.
   */
  record?: ShopEthereumNameRecord
  /** `complete` with `record`: how taking it over went, when it was sent or turned down. */
  recordStep?: ShopEthereumSentStep
  /** `complete` with `record` `open`: take the record over. Tried already here (`recordStep`), its button says Try again. */
  onTakeRecord?: () => void
  /** `complete` with `record` `unread`: read it again. */
  onCheckRecord?: () => void
  /** `complete` only: open My Items. Without it the purchase complete offers only Continue shopping. */
  onMyItems?: () => void
  /** My Items shows it by now: a purchase only the index can tell of takes minutes. */
  inMyItems?: boolean
  /** `complete` only: the bought NAME's next step (its avatar's name), in place of Continue shopping. */
  onAssign?: { label: string; loading?: boolean; onClick(): void }
  /** ETH/USD: the new fee shows about what it is in USD. */
  usd?: ShopEthereumUsd
  onClose(): void
  returnFocusRef?: RefObject<HTMLElement | null>
}

const TITLE = {
  purchase: {
    sending: 'Purchase in progress',
    'fee-moved': 'The network fee went up',
    failed: "The purchase didn't go through",
    unconfirmed: 'Not confirmed yet',
    complete: 'Purchase complete!'
  },
  offer: {
    sending: 'Authorizing your MANA',
    'fee-moved': 'The network fee went up',
    failed: "Your offer wasn't sent",
    unconfirmed: 'Not confirmed yet',
    complete: 'MANA authorized'
  },
  approval: {
    sending: 'Authorizing your MANA',
    'fee-moved': 'The network fee went up',
    failed: "Your MANA wasn't authorized",
    unconfirmed: 'Not confirmed yet',
    complete: 'MANA authorized'
  },
  cancel: {
    sending: 'Cancelling your offer',
    'fee-moved': 'The network fee went up',
    failed: "Your offer wasn't cancelled",
    unconfirmed: 'Not confirmed yet',
    complete: 'Offer cancelled'
  },
  transfer: {
    sending: 'Transfer in progress',
    'fee-moved': 'The network fee went up',
    failed: "The transfer didn't go through",
    unconfirmed: 'Not confirmed yet',
    complete: 'Transfer complete!'
  },
  unlist: {
    sending: 'Removing your listing',
    'fee-moved': 'The network fee went up',
    failed: "Your listing wasn't removed",
    unconfirmed: 'Not confirmed yet',
    complete: 'Listing removed'
  },
  allow: {
    sending: 'Authorizing the marketplace',
    'fee-moved': 'The network fee went up',
    failed: "The marketplace wasn't authorized",
    unconfirmed: 'Not confirmed yet',
    complete: 'Marketplace authorized'
  },
  'allow-rentals': {
    sending: 'Authorizing the Rentals contract',
    'fee-moved': 'The network fee went up',
    failed: "The Rentals contract wasn't authorized",
    unconfirmed: 'Not confirmed yet',
    complete: 'Rentals contract authorized'
  },
  accept: {
    sending: 'Accepting the offer',
    'fee-moved': 'The network fee went up',
    failed: "The offer wasn't accepted",
    unconfirmed: 'Not confirmed yet',
    complete: 'Offer accepted!'
  },
  'take-back': {
    sending: 'Claiming your LAND back',
    'fee-moved': 'The network fee went up',
    failed: "Your LAND wasn't claimed back",
    unconfirmed: 'Not confirmed yet',
    complete: 'LAND claimed back'
  },
  rent: {
    sending: 'Rental in progress',
    'fee-moved': 'The network fee went up',
    failed: "The rental didn't go through",
    unconfirmed: 'Not confirmed yet',
    complete: 'Rental complete!'
  },
  'take-record': {
    sending: 'Taking over the ENS record',
    'fee-moved': 'The network fee went up',
    failed: "The ENS record wasn't taken over",
    unconfirmed: 'Not confirmed yet',
    complete: 'ENS record taken over'
  }
} as const

/** What is sent, inside a sentence. */
const THING = { purchase: 'your purchase', offer: 'the authorization', approval: 'the authorization', cancel: 'the cancellation', transfer: 'your transfer', unlist: 'the removal', allow: 'the authorization', 'allow-rentals': 'the authorization', accept: 'your acceptance', 'take-back': 'the claim', rent: 'your rental', 'take-record': 'the transaction' } as const

const DONE = { approve: 'MANA authorized', buy: 'Bought', register: 'Registered', cancel: 'Offer cancelled', transfer: 'Transferred', record: 'ENS record handed over', unlist: 'Listing removed', allow: 'Marketplace authorized', 'allow-rentals': 'Rentals contract authorized', accept: 'Offer accepted', 'take-back': 'Claimed back', rent: 'Rented', 'take-record': 'ENS record taken over' } as const
const DOING = { approve: 'Authorizing MANA', buy: 'Buying', register: 'Registering', cancel: 'Cancelling the offer', transfer: 'Transferring', record: 'Handing over its ENS record', unlist: 'Removing the listing', allow: 'Authorizing the marketplace', 'allow-rentals': 'Authorizing the Rentals contract', accept: 'Accepting the offer', 'take-back': 'Claiming it back', rent: 'Renting', 'take-record': 'Taking over its ENS record' } as const
const TURNED_DOWN = { approve: 'Authorization turned down', buy: 'Buy turned down', register: 'Registration turned down', cancel: 'Cancel turned down', transfer: 'Transfer turned down', record: 'ENS record turned down', unlist: 'Removal turned down', allow: 'Authorization turned down', 'allow-rentals': 'Authorization turned down', accept: 'Acceptance turned down', 'take-back': 'Claim turned down', rent: 'Rental turned down', 'take-record': 'ENS record not taken over' } as const

function stepLabel(sent: ShopEthereumSentStep): string {
  const { step, state } = sent
  const half = isHalfDone(sent)
  if (state === 'confirmed') return DONE[step]
  if (state === 'failed') return TURNED_DOWN[step]
  if (state === 'sent') return `${DOING[step]}: waiting for the network`
  return `${DOING[step]}: ${half ? "the rest wasn't sent" : 'not sent yet'}`
}

/** An authorization with the one before it cleared and paid for, and the new one not sent. */
const isHalfDone = ({ state, cleared }: ShopEthereumSentStep) => state === 'waiting' && cleared === true

/** What a half done authorization leaves the account's other offers without. */
const OFFERS_LEFT = "Until the authorization goes through, sellers can't accept the offers you have open."

/** `waits` from the send the store waits for, if any: an earlier transfer of the token is told in its own words. */
export const shopEthereumWaits = (wait: { earlierTransfer: boolean } | null): boolean | 'earlier-transfer' => (wait === null ? false : wait.earlierTransfer ? 'earlier-transfer' : true)

/** Why `what` can't be sent yet, behind another send of the account (`waits`). */
const behindAnother = (waits: boolean | 'earlier-transfer', what: string) =>
  waits === 'earlier-transfer'
    ? `An earlier transfer to someone else may still go through, so ${what} can't be sent until that's settled. If something you sent before that transfer didn't go through, try it again from the page where you sent it.`
    : `Another transaction from your account is on its way, so ${what} can't be sent yet. Check again once it ends.`

/** Whether a cleared authorization is the one open offers count on: a purchase's and a rental's are for other contracts. */
const leavesOffers = (purpose: ShopEthereumPurpose) => purpose !== 'purchase' && purpose !== 'rent'

function StepIcon({ state }: { state: ShopEthereumSentStep['state'] }) {
  if (state === 'confirmed') return <GeneralCheck className={styles.stepIcon} data-state={state} size={20} aria-hidden="true" focusable="false" />
  if (state === 'failed') return <GeneralWarning className={styles.stepIcon} data-state={state} size={20} aria-hidden="true" focusable="false" />
  return <GeneralTime className={styles.stepIcon} data-state={state} size={20} aria-hidden="true" focusable="false" />
}

function Steps({ steps }: { steps: readonly ShopEthereumSentStep[] }) {
  return (
    <ul className={dialog.box}>
      {steps.map((sent) => (
        <li key={sent.step} className={dialog.benefit} data-step={sent.step} data-state={sent.state}>
          <StepIcon state={sent.state} />
          <span className={styles.stepText}>
            <span>{stepLabel(sent)}</span>
            {sent.fee !== undefined && sent.state !== 'sent' ? (
              <span className={styles.stepCost}>
                {/* What it cost, exactly: a figure rounded up would read above what was paid. */}
                {sent.state === 'failed' ? 'fee spent' : 'fee paid'} · {formatEth(sent.fee, 'down', 18)} ETH
              </span>
            ) : null}
          </span>
        </li>
      ))}
    </ul>
  )
}

const REFUSED: Record<ShopEthereumRefusal, string> = {
  sold: 'Someone else bought it first',
  'listing-ended': 'The listing is no longer available',
  'not-selling': "The seller isn't selling this item right now",
  'name-taken': 'Someone else registered this NAME first',
  accepted: 'The seller already accepted this offer',
  moved: "This isn't in your account anymore",
  'cannot-receive': "The contract at that address can't receive this",
  'too-many-tries': 'You already tried to sell or transfer this several times and one of those tries may still go through',
  'decentraland-contract': "That address is one of Decentraland's contracts and what you send to it can be lost",
  'estate-empty': "An Estate with no parcels can't be transferred",
  'estate-changed': "This Estate's parcels changed since you reviewed it",
  'record-moved': 'Control of the NAME changed after it was handed over',
  'another-pending': 'Another transaction from your account is on its way',
  bought: 'Someone already bought it',
  rented: 'Someone rented it',
  'offer-ended': 'This offer is no longer available',
  'bidder-short': "The buyer can't pay this offer right now",
  reported: 'This item was reported as stolen',
  'already-rented': "You're already renting this LAND",
  'too-large': 'This Estate has too many parcels to rent with this account',
  reserved: 'This listing is for another account'
}

/** A rent's refusals, whole sentences, in the rent page's words where it has them; then what was or wasn't sent (`RENT_UNSENT`). */
const FOR_RENT: Partial<Record<ShopEthereumRefusal, string>> = {
  sold: 'Someone else rented it first.',
  'listing-ended': "This listing isn't valid any more, so it can't be rented.",
  'already-rented': "You're already renting this LAND.",
  'estate-empty': 'This Estate has no parcels, so there is no land to rent.',
  'estate-changed': "This Estate's parcels changed since you reviewed it.",
  'too-large': 'This Estate has too many parcels to rent with this account.',
  reserved: "This listing is for another account, so you can't rent it."
}

/**
 * A rent's dialog showing a rental sent earlier, in place of the one just chosen (`earlier`). Once that one can be replaced,
 * Try again reviews what was just chosen.
 */
const EARLIER_RENT = "This is the rental you sent earlier. What you chose now wasn't sent."
const EARLIER_RENT_REPLACEABLE = 'This is the rental you sent earlier. To rent what you chose now, try again.'

/** `charged`: the MANA approval went through, and stays. */
const RENT_UNSENT = { charged: "The rental wasn't sent, and your MANA approval stays.", free: "The rental wasn't sent.", after: 'Nothing more was sent.' } as const

/** A rent's MANA approval is for its own price: a rental of this LAND or another skips it only at that price or less. */
const RENT_APPROVAL_STAYS = "Your MANA approval stays: another rental at the same price or less won't ask for it again."

const approvedIn = (state: Extract<ShopEthereumSendState, { kind: 'failed' }>) => state.steps.some((step) => step.step === 'approve' && step.state === 'confirmed')

/**
 * A rent refused in its own words after its MANA approval went through: that message already says it stays. Not
 * once a step was turned down, which it says instead (nothing more was sent): the footnote says it then.
 */
const rentSaysApprovalStays = (state: Extract<ShopEthereumSendState, { kind: 'failed' }>, purpose: ShopEthereumPurpose) =>
  purpose === 'rent' &&
  state.reason === 'rejected' &&
  !!state.cause &&
  !!FOR_RENT[state.cause] &&
  approvedIn(state) &&
  !state.steps.some((step) => step.state === 'failed')

const TURNED_DOWN_LEAD = {
  offer: "The network turned the authorization down. Your offer wasn't sent and your MANA wasn't spent.",
  approval: "The network turned the authorization down. Your MANA wasn't spent.",
  cancel: 'The network turned the cancellation down, so your offer is still open.',
  transfer: "The network turned the transfer down, so it didn't go to that address.",
  unlist: "The network turned the removal down, so your listing wasn't removed.",
  allow: "The network turned the authorization down, so the marketplace can't move your items.",
  'allow-rentals': "The network turned the authorization down, so your LAND can't be listed for rent yet.",
  accept: "The network turned the sale down, so the item wasn't sold.",
  'take-back': "The network turned the claim down, so your LAND is still in the Rentals contract.",
  rent: "The network turned the rental down. Your MANA wasn't spent.",
  'take-record': "The ENS record wasn't taken over."
} as const

/**
 * What a transfer refused for its lost tries (`too-many-tries`) leaves open: one of them, or a new one once another
 * transaction from the account settles them. The lost tries count accepted offers of the token too, whose buyer gets it.
 */
const TRIES_LEFT =
  'If one does, it goes to the address you chose then, or to the buyer if it was a sale. If not, you can send it again once another transaction from your account goes through.'

/** The same for an offer's acceptance: the earlier tries were for this item, this offer's or another's. */
const ACCEPT_TRIES = 'You already tried to sell or transfer this item several times, and one of those tries may still go through, so nothing was sent. Nothing was charged. If none of them does, you can accept this offer once another transaction from your account goes through.'

/** The same after a step of this acceptance was turned down: that step cost its fee, and nothing went after it. */
const ACCEPT_TRIES_AFTER = "You've already tried to sell or transfer this item several times, and one of those tries may still go through, so nothing more was sent. If none does, you can accept this offer once another transaction from your account goes through."

/** Why it stopped. `charged`: a step before it went through, or reached Ethereum, and cost its fee (the steps list says which). */
function whyFailed(state: Extract<ShopEthereumSendState, { kind: 'failed' }>, charged: boolean, purpose: ShopEthereumPurpose): string {
  // A step turned down earlier went, and its fee is spent: the steps list says so, and the lead says nothing more went.
  const turnedDown = state.steps.some((step) => step.state === 'failed')
  if (purpose === 'accept' && state.reason === 'rejected' && state.cause === 'too-many-tries') return turnedDown ? ACCEPT_TRIES_AFTER : ACCEPT_TRIES
  const why = failedBecause(state, charged, purpose)
  if (state.reason !== 'rejected') return why
  if (state.cause === 'too-many-tries') return `${why} ${TRIES_LEFT}`
  if (purpose === 'rent' && state.cause && FOR_RENT[state.cause])
    return `${FOR_RENT[state.cause]} ${turnedDown ? RENT_UNSENT.after : rentSaysApprovalStays(state, purpose) ? RENT_UNSENT.charged : RENT_UNSENT.free}`
  // The page's Estate is the one that changed: a new try from it would meet the same parcels.
  return state.cause === 'estate-changed' ? `${why} Reload the page to see it as it is now.` : why
}

function failedBecause(state: Extract<ShopEthereumSendState, { kind: 'failed' }>, charged: boolean, purpose: ShopEthereumPurpose): string {
  if (purpose !== 'purchase' && state.reason === 'reverted') return TURNED_DOWN_LEAD[purpose]
  if (state.reason !== 'rejected')
    return state.reason === 'reverted'
      ? "The network turned the purchase down (someone may have bought it first). Your MANA wasn't spent."
      : // "for it": the transaction that was dropped. A step before it may have cost its fee.
        'Another transaction from your account took its place. Nothing was charged for it.'
  if (!charged) {
    // Nothing went, so the record wasn't handed over now: it was already the other account's when this was reviewed.
    if (state.cause === 'record-moved') return 'Control of the NAME changed after you reviewed this, so nothing was sent. Nothing was charged.'
    if (state.cause === 'not-selling') return `${REFUSED[state.cause]}. Nothing was charged.`
    return state.cause ? `${REFUSED[state.cause]}, so nothing was sent. Nothing was charged.` : 'It was stopped before anything was sent. Nothing was charged.'
  }
  // A step that was turned down is an earlier try's, kept as a failure is read again (after Try again, after Check again,
  // or opened again over it): nothing went after it, which is true however the screen was reached.
  if (state.steps.some((step) => step.state === 'failed'))
    return state.cause ? `${REFUSED[state.cause]}, so nothing more was sent.` : 'Nothing more was sent.'
  const rest = purpose === 'purchase' ? 'the rest of your purchase' : purpose === 'transfer' ? 'the transfer' : purpose === 'rent' ? 'the rental' : 'the rest of the authorization'
  if (state.cause) return `${REFUSED[state.cause]}, so ${rest} wasn't sent.`
  return `T${rest.slice(1)} was stopped before it was sent${purpose === 'offer' ? ', and so was your offer' : ''}.`
}

const isRecordGiven = ({ step, state }: ShopEthereumSentStep) => step === 'record' && state === 'confirmed'

/**
 * A NAME's transfer left halfway: its record went in this try, or before it, when a try takes the NAME's own step alone. Then
 * the store says so (`halfway`), and what was read of it is known, or was asked (`stillHeld` and `stillGiven` are null for
 * anything else).
 */
const leftHalfway = (steps: readonly ShopEthereumSentStep[], stillHeld: boolean | null, stillGiven: boolean | null, halfway: boolean) =>
  halfway || steps.some(isRecordGiven) || stillHeld !== null || stillGiven !== null

/**
 * What a NAME's transfer that stopped halfway leaves: its ENS record went first, and the NAME didn't. Whose the NAME is now,
 * and who controls it, are said only as they were read: either can have changed since, from another device or account.
 */
function recordLeft(stillHeld: boolean | null, stillGiven: boolean | null, handedOver: boolean, retry = true): string {
  // What a new try takes, only where one can go (`NO_NEW_TRY`): why it can't is said before this.
  const again = (takes: string) => (retry ? ` Trying again ${takes}.` : '')
  if (stillHeld === false) return "The NAME isn't in your account anymore."
  // Only a try that sent the record step handed it over: a one-step try's record may have been theirs before the review.
  if (stillGiven === false && handedOver)
    return stillHeld
      ? `The NAME is still yours, but control of it changed after it was handed over.${again('hands over control first')}`
      : "Control of the NAME changed after it was handed over. We couldn't check who has the NAME now."
  if (stillGiven === false)
    return stillHeld ? `The NAME is still yours, but control of it changed.${again('hands over control first')}` : "Control of the NAME changed. We couldn't check who has the NAME now."
  if (stillGiven === null) return stillHeld ? "The NAME is still yours. We couldn't check who controls it now." : "We couldn't check who has the NAME or who controls it now."
  if (stillHeld === null) return 'The other account already decides where the NAME points.'
  return `The NAME is still yours, but the other account already decides where it points.${again('takes one step')}`
}

/**
 * Refusals of a NAME left halfway that a new try would meet again: the lost tries in the way, an address that can't receive
 * it. The others can't leave one halfway, or say so themselves: a Decentraland contract ends at the review, an empty Estate
 * is no NAME, and one that moved has said it.
 */
const NO_NEW_TRY: ReadonlySet<ShopEthereumRefusal> = new Set<ShopEthereumRefusal>(['too-many-tries', 'cannot-receive'])

/**
 * What a NAME's transfer that stopped halfway leaves, said after why it stopped, whichever lead says that: whose the NAME is,
 * who controls it, and what a new try takes where one can go. Null for anything else, and for one that moved, which has said so.
 */
function halfwayLeft(
  state: Extract<ShopEthereumSendState, { kind: 'failed' }>,
  stillHeld: boolean | null,
  stillGiven: boolean | null,
  halfway: boolean,
  waits: boolean
): string | null {
  const refused = state.reason === 'rejected' ? state.cause : undefined
  if (refused === 'moved') return null
  // Not while the store waits for another send (`waits`), which a new try would meet too, nor where a new try can't go.
  const retry = !waits && !(refused !== undefined && NO_NEW_TRY.has(refused))
  // The record went, and isn't the recipient's anymore: a new try hands it over again. Unless it was read back with them
  // since: what a new try takes is what was read last, and the refusal's reading is the last one only when that read failed.
  if (refused === 'record-moved' && stillGiven !== true)
    return `${stillHeld ? 'The NAME is still yours.' : ''}${retry ? ' Trying again hands over control first.' : ''}`.trim() || null
  if (!leftHalfway(state.steps, stillHeld, stillGiven, halfway)) return null
  return recordLeft(stillHeld, stillGiven, state.steps.some(isRecordGiven), retry)
}

/** Why it stopped, and what that leaves a NAME (`left`, from `halfwayLeft`), or the account's other offers, with. */
function failedLead(state: Extract<ShopEthereumSendState, { kind: 'failed' }>, charged: boolean, purpose: ShopEthereumPurpose, left: string | null): string {
  const why = whyFailed(state, charged, purpose)
  // The title and the step's row already say that the record wasn't taken over.
  if (left && purpose === 'take-record' && state.reason === 'reverted') return left
  if (left) return `${why} ${left}`
  const offers = leavesOffers(purpose) && state.steps.some((step) => step.cleared)
  return offers ? `${why} ${OFFERS_LEFT}` : why
}

/** What taking a NAME's record over leaves when it doesn't go through, as it was read since. */
const RECORD_STAYS: Record<ShopEthereumNameRecord, string | null> = {
  taken: null,
  open: 'The NAME is still yours, but another account decides where it points.',
  unread: "We couldn't check who decides where it points.",
  reading: null
}

const FEE_ANYWAY = 'On Ethereum the fee is paid even when a step fails.'

const REPLACES =
  "An earlier sale or transfer of this item hasn't shown up on the network. Confirming this fee replaces it, but the earlier one could still go through instead."

/** What an earlier try that the network lost leaves open. */
const canStillGo = (stillOut: readonly string[]) => `What you sent before to ${stillOut.join(' and to ')} can still go through.`

/** A transfer that stopped with an earlier one still out: only this try is known not to have been sent. */
function notSentLead(
  { cause, steps }: { cause?: ShopEthereumRefusal; steps: readonly ShopEthereumSentStep[] },
  stillOut: readonly string[],
  left: string | null
): string {
  // A NAME's record step that went, in this try or in the lost one it was kept from, and a step that was turned down (an
  // earlier try's, kept as a failure is read again): nothing went after it, however the screen was reached (Try again, Check
  // again, or opened again). Saying the transfer wasn't sent would deny the one that can still go through. What a record
  // that went leaves is `left`.
  const nothingMore = steps.some((step) => step.state === 'failed' || isRecordGiven(step))
  const why = nothingMore
    ? cause
      ? `${REFUSED[cause]}, so nothing more was sent.`
      : 'Nothing more was sent.'
    : cause
      ? `${REFUSED[cause]}, so this try wasn't sent.`
      : 'This try was stopped before it was sent.'
  const lead = cause === 'moved' ? why : `${why} ${canStillGo(stillOut)}`
  return left ? `${lead} ${left}` : lead
}

/**
 * Where the purchase stands, first in every state and the same node in each (the spinner, an icon, an illustration or
 * the item above it, if any), so a screen reader announces the new text when the state changes: the fee went up, it
 * didn't go through, it's complete.
 */
function Status({ art, children }: { art?: ReactNode; children: ReactNode }) {
  return (
    <div className={dialog.group}>
      {art ?? null}
      <p className={dialog.lead} role="status">
        {children}
      </p>
    </div>
  )
}

/** The design system's modal illustration, as the Buy MANA dialog ends with it. */
function Illustration({ src }: { src: string }) {
  return <img className={dialog.illustration} src={src} alt="" width={60} height={60} />
}

function Body({
  state,
  txUrl,
  onConfirmFee,
  warning,
  busy,
  onBuyEth,
  ethOnItsWay,
  changed,
  reported,
  onTryAgain,
  onRetry,
  retryNote,
  whyNoNewTry,
  onCheckAgain,
  onDismiss,
  dismissFailed,
  earlier = false,
  onMyItems,
  inMyItems = false,
  record,
  recordStep,
  onCheckRecord,
  usd,
  wentTo,
  stillOut = [],
  stillHeld = null,
  stillGiven = null,
  halfway = false,
  waits = false,
  purpose = 'purchase',
  onClose
}: Omit<ShopEthereumSendProps, 'returnFocusRef'>): ReactNode {
  const thing = THING[purpose]
  // "Done", not "Close": the title bar's close already has that name, and two controls named alike can't be told apart.
  const done = (
    <Button size="lg" variant="secondary" className={dialog.wide} onClick={onClose}>
      Done
    </Button>
  )
  if (state.kind === 'sending') {
    const allSent = state.steps.every((step) => step.state !== 'waiting')
    return (
      <>
        <Status art={<Spinner variant="thick" size={40} aria-hidden />}>
          {allSent
            ? "Sent to Ethereum. It can take a few minutes; closing this doesn't stop it."
            : `Sending to Ethereum. It can take a few minutes; keep this open until ${purpose === 'purchase' ? 'the purchase' : thing} is sent.`}
        </Status>
        <Steps steps={state.steps} />
        {earlier && purpose === 'rent' ? <Alert tone="info">{EARLIER_RENT}</Alert> : null}
        <div className={dialog.action}>
          <ShopEthereumExplorer txUrl={txUrl} />
        </div>
      </>
    )
  }
  if (state.kind === 'fee-moved') {
    const half = state.steps.some(isHalfDone)
    const sentSome = half || state.steps.some((step) => step.state === 'confirmed')
    const approved = state.steps.some((step) => step.step === 'approve' && step.state === 'confirmed')
    const shown = formatEthFee(state.fee, state.ethBalance, state.confirmedMax)
    // From the about figure as it reads (rounded up), so the two never read cents apart.
    const feeUsd = formatUsdAbout(shown.likelyWei, usd?.eth)
    const short = state.ethBalance < state.fee.max
    // Behind another send of the account's: nothing else goes until it ends, and confirming would only meet it.
    const waitFirst = waits && !reported && !changed && onCheckAgain ? onCheckAgain : null
    // Short of ETH as last read, with the balance unread since (Buy ETH may have brought more): read it again before anything.
    const recheck = waitFirst ?? (short && !reported && !changed && onCheckAgain ? onCheckAgain : null)
    return (
      <>
        <Status>
          {sentSome
            ? `Ethereum got busier before we sent the rest${purpose === 'purchase' ? ' of your purchase' : ''}, and its fee rose past what you confirmed. Nothing else was sent.${half && leavesOffers(purpose) ? ` ${OFFERS_LEFT}` : ''}`
            : `Ethereum got busier before we sent ${thing}, and the fee rose past what you confirmed. ${stillOut.length > 0 ? `This try wasn't sent. ${canStillGo(stillOut)}` : state.replaces ? `This try wasn't sent. ${REPLACES}` : 'Nothing was sent and nothing was charged.'}`}
        </Status>
        {sentSome ? <Steps steps={state.steps} /> : null}
        <dl className={dialog.box}>
          <div className={dialog.row}>
            <dt className={dialog.rowLabel}>You confirmed</dt>
            {/* At the new most's decimals, which tell the two apart. */}
            <dd className={`${dialog.rowValue} ${dialog.figure} ${styles.struck}`}>
              up to {formatEth(state.confirmedMax, 'up', shown.decimals)} ETH
            </dd>
          </div>
          <div className={dialog.row}>
            <dt className={dialog.rowLabel}>Network fee now</dt>
            <dd className={styles.value}>
              <span className={`${dialog.figure} ${styles.wraps}`}>
                about {shown.likely} ETH
                {feeUsd ? <span className={styles.usd}>{feeUsd}</span> : null}
              </span>
              <span className={styles.valueNote}>
                up to {shown.max}
                {youHave(shown.held)}
              </span>
            </dd>
          </div>
        </dl>
        {reported || changed ? (
          <Alert tone="warning" role="alert" title={BLOCKED[reported ? 'reported' : 'changed'].title}>
            {BLOCKED[reported ? 'reported' : 'changed'].text}
          </Alert>
        ) : waitFirst ? (
          <Alert tone="warning" role="status">
            {behindAnother(waits, sentSome ? 'the rest' : thing)}
          </Alert>
        ) : short ? (
          <Alert
            tone="warning"
            control={
              onBuyEth ? (
                <Button size="sm" variant="secondary" onClick={onBuyEth}>
                  {ethOnItsWay ? 'View status' : 'Buy ETH'}
                </Button>
              ) : undefined
            }
          >
            {/* Only once the balance's read has ended without an answer: while it runs, Check again shows it is reading. */}
            {recheck && !busy ? "You need more ETH for the new fee. We couldn't read your balance again, so if you just got some, check again." : 'You need more ETH for the new fee.'}
          </Alert>
        ) : null}
        {warning}
        <div className={dialog.action}>
          {waitFirst ? <ShopEthereumExplorer txUrl={txUrl} /> : null}
          {recheck ? (
            <Button size="lg" className={dialog.wide} onClick={recheck} loading={busy}>
              Check again
            </Button>
          ) : (
            // Guarded, not disabled: it can turn so while it has the keyboard focus, which would fall out of the dialog.
            <Button size="lg" className={dialog.wide} onClick={onConfirmFee} loading={busy} aria-disabled={!onConfirmFee || short || changed || reported || undefined}>
              Confirm the new fee
            </Button>
          )}
          <Button size="lg" variant="secondary" className={dialog.wide} onClick={onClose}>
            Cancel
          </Button>
          {approved ? <p className={dialog.footnote}>If you cancel, the approval stays: a new try skips it.</p> : null}
          {leftHalfway(state.steps, stillHeld, stillGiven, halfway) ? (
            <p className={dialog.footnote}>{recordLeft(stillHeld, stillGiven, state.steps.some(isRecordGiven))}</p>
          ) : null}
        </div>
      </>
    )
  }
  if (state.kind === 'failed') {
    const charged = state.steps.some((step) => step.state === 'confirmed' || step.state === 'failed' || isHalfDone(step))
    const turnedDown = state.steps.some((step) => step.state === 'failed')
    const left = purpose === 'take-record' ? (record && !(state.reason === 'rejected' && state.cause === 'moved') ? RECORD_STAYS[record] : null) : halfwayLeft(state, stillHeld, stillGiven, halfway, waits !== false)
    const approved = approvedIn(state) && !rentSaysApprovalStays(state, purpose)
    const note = [turnedDown ? FEE_ANYWAY : null, approved ? (purpose === 'rent' ? RENT_APPROVAL_STAYS : 'The approval stays: a new try skips it.') : null]
      .filter(Boolean)
      .join(' ')
    // Behind another send of the account's, which its link opens: why a new try waits for it, unless the lead already says so.
    const behind = waits && onCheckAgain !== undefined && !(state.reason === 'rejected' && state.cause === 'another-pending')
    return (
      <>
        <Status art={<Illustration src={illustrationError} />}>
          {wentTo && state.reason !== 'reverted'
            ? `Your earlier transfer already took it to ${wentTo}, so this one didn't go through.`
            : // The lost tries are what refused it: it says so in its own words.
              stillOut.length > 0 && state.reason === 'rejected' && state.cause !== 'too-many-tries'
              ? notSentLead(state, stillOut, left)
              : failedLead(state, charged, purpose, left)}
        </Status>
        {state.steps.length > 0 ? <Steps steps={state.steps} /> : null}
        {/* Why a new try can't go yet, or at all, in the same warning box as a lost transfer's; the note under it only explains. */}
        {behind ? (
          <Alert tone="warning" role="status">
            {behindAnother(waits, 'a new try')}
          </Alert>
        ) : onRetry && retryNote ? (
          <Alert tone="warning">{retryNote}</Alert>
        ) : !onRetry && whyNoNewTry ? (
          <Alert tone="warning">{whyNoNewTry}</Alert>
        ) : null}
        <div className={dialog.action}>
          {note ? <p className={dialog.footnote}>{note}</p> : null}
          <ShopEthereumExplorer txUrl={txUrl} />
          {onRetry ? (
            // While what a new try reads first is being read (`busy`), it shows so, and takes no second click.
            <Button size="lg" className={dialog.wide} onClick={onRetry} loading={busy}>
              Try again
            </Button>
          ) : onCheckAgain ? (
            // The same while it reads again whether the other send ended.
            <Button size="lg" className={dialog.wide} onClick={onCheckAgain} loading={busy}>
              Check again
            </Button>
          ) : null}
          {done}
        </div>
      </>
    )
  }
  if (state.kind === 'complete') {
    return (
      <>
        {/* As the other purchases end (Figma's purchase complete): the item, as the cart draws it, over the line. */}
        <Status
          art={
            <CartItem
              data-testid="ethereum-complete-item"
              art={<ShopEthereumItemArt item={state.item} size={137} />}
              title={state.item.name}
              creator={{ name: state.item.kind }}
              price={state.price !== undefined ? <ShopCatalogueManaAmount wei={state.price as ManaWei} network="ethereum" size="lg" /> : null}
            />
          }
        >
          {/* Without `inMyItems` it shows there only once the index has it, minutes after it lands. */}
          {record
            ? `${state.item.name} is yours${record === 'taken' ? ', and you decide where it points' : ''}.`
            : onMyItems ? (inMyItems ? 'Your purchase was successful! You can find it in My Items.' : 'Your purchase was successful! It shows in My Items in a few minutes.') : 'Your purchase was successful!'}
        </Status>
        <Steps steps={recordStep ? [...state.steps, recordStep] : state.steps} />
        {record === 'open' ? (
          <Alert tone="warning">Another account still decides where it points. Take over its ENS record to decide it yourself.</Alert>
        ) : record === 'unread' ? (
          <Alert
            tone="warning"
            control={
              onCheckRecord ? (
                <Button size="sm" variant="secondary" onClick={onCheckRecord} loading={busy}>
                  Check again
                </Button>
              ) : undefined
            }
          >
            {RECORD_STAYS.unread}
          </Alert>
        ) : null}
        {/* The row says what it cost; when that isn't known, this says that it did. */}
        {recordStep?.state === 'failed' && recordStep.fee == null ? <p className={dialog.footnote}>{FEE_ANYWAY}</p> : null}
        {txUrl ? (
          <div className={dialog.action}>
            <ShopEthereumExplorer txUrl={txUrl} />
          </div>
        ) : null}
      </>
    )
  }
  return (
    <>
      <Status art={<GeneralTime size={40} aria-hidden="true" focusable="false" />}>
        {onTryAgain
          ? `Ethereum doesn't have ${thing} anymore, so it probably won't go through. If you try again, the new one takes its place: ${purpose === 'transfer' ? 'only one of the two can go through' : "you can't be charged for both"}.`
          : whyNoNewTry
            ? `Ethereum doesn't have ${thing} anymore, so it probably won't go through.`
            : onDismiss
            ? purpose === 'rent'
              ? `Ethereum doesn't have your rental anymore, so it probably won't go through. ${onCheckAgain ? 'Check again, or stop showing this rental.' : 'You can stop showing this rental.'}`
              : `Ethereum doesn't have your purchase anymore, so it probably won't go through. ${onCheckAgain ? "We couldn't read what is on sale here now: check again, or stop showing this purchase." : 'There is nothing on sale here to try again with.'}`
            : `Ethereum hasn't confirmed ${thing} yet. It can still go through: check Etherscan before trying again.`}
      </Status>
      {earlier && purpose === 'rent' ? <Alert tone="info">{onTryAgain ? EARLIER_RENT_REPLACEABLE : EARLIER_RENT}</Alert> : null}
      {dismissFailed ? (
        <Alert tone="error">This browser couldn&apos;t save that. Try again, or allow site data for this page.</Alert>
      ) : null}
      {/* Why a new try can't go yet, or at all, in the warning box the new fee's screen uses for what stops it. */}
      {onTryAgain && retryNote ? <Alert tone="warning">{retryNote}</Alert> : !onTryAgain && whyNoNewTry ? <Alert tone="warning">{whyNoNewTry}</Alert> : null}
      <div className={dialog.action}>
        <ShopEthereumExplorer txUrl={txUrl} />
        {onTryAgain ? (
          // While what a new try reads first is being read (`busy`), it shows so, and takes no second click.
          <Button size="lg" className={dialog.wide} onClick={onTryAgain} loading={busy}>
            Try again
          </Button>
        ) : (
          <>
            {onCheckAgain ? (
              // A read under way shows so, and takes no second click.
              <Button size="lg" className={dialog.wide} onClick={onCheckAgain} loading={busy}>
                Check again
              </Button>
            ) : null}
            {onDismiss ? (
              <Button size="lg" variant={onCheckAgain ? 'secondary' : 'primary'} className={dialog.wide} onClick={onDismiss}>
                Dismiss
              </Button>
            ) : null}
          </>
        )}
        {done}
      </div>
    </>
  )
}

/** Where a purchase on Ethereum stands once it was confirmed. */
export function ShopEthereumSend({ state, onClose, returnFocusRef, onTakeRecord, onAssign, ...body }: ShopEthereumSendProps) {
  const { onMyItems, record, recordStep } = body
  // The purchase complete ends as the others do, its two buttons side by side under the rest, stacked on a phone.
  const shopping = onAssign ? (
    <Button key="assign" size="lg" onClick={onAssign.onClick} loading={onAssign.loading}>
      {onAssign.label}
    </Button>
  ) : (
    <Button key="shopping" size="lg" onClick={onClose}>
      Continue shopping
    </Button>
  )
  const actions =
    state.kind !== 'complete'
      ? undefined
      : record === 'open' && onTakeRecord
        ? ({
            actions: [
              // "Done", not "Close": the title bar's close already has that name.
              <Button key="done" size="lg" variant="secondary" onClick={onClose}>
                Done
              </Button>,
              <Button key="record" size="lg" onClick={onTakeRecord} loading={body.busy}>
                {recordStep ? 'Try again' : 'Take over ENS record'}
              </Button>
            ],
            actionsLayout: 'stack-on-phone'
          } as const)
        : onMyItems
        ? ({
            actions: [
              <Button key="items" size="lg" variant="secondary" onClick={onMyItems}>
                My items
              </Button>,
              shopping
            ],
            actionsLayout: 'stack-on-phone'
          } as const)
        : { actions: shopping }
  return (
    <Modal layout="titled" title={TITLE[body.purpose ?? 'purchase'][state.kind]} onClose={onClose} returnFocusRef={returnFocusRef} {...actions}>
      <div className={record && state.kind === 'complete' ? `${dialog.column} ${styles.fits}` : dialog.column} data-testid="ethereum-send" data-state={state.kind}>
        <Body state={state} onClose={onClose} {...body} />
      </div>
    </Modal>
  )
}
