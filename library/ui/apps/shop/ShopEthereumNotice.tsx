// Why an account can't pay for something on Ethereum from its own address, before anything is sent, and what to do about
// it. On the web modal with its title bar, in the Buy MANA dialog's look, as the other screens of that purchase.
import type { RefObject } from 'react'
import { Button } from '../../components/Button/Button'
import { Modal } from '../../components/Modal/Modal'
import { GeneralWarning } from '../../foundations/icons/general'
import { ShopEthereumExplorer } from './ShopEthereumExplorer'
import dialog from './ShopBuyManaDialog.module.css'

export type ShopEthereumNoticeReason =
  /** This browser can't read or keep what the account sent, so nothing can be sent from it. */
  | 'history'
  /** The listing couldn't be read. */
  | 'listing-unread'
  /** An Estate's parcels couldn't be read: what would be bought isn't known. */
  | 'estate-unread'
  /** The Estate doesn't hold the parcels the page shows. */
  | 'estate-changed'
  /** The listing asks for something other than MANA, or its MANA price isn't known here. */
  | 'not-in-mana'
  /** Nothing an email account can buy here. */
  | 'unsupported'
  /** Paying on Ethereum was switched off, or the account's session ended. */
  | 'off'
  /** Another purchase of the account, or for its offers any transaction, is on its way: this one waits until it ends. */
  | 'waits'
  /** A transfer only: an earlier transfer of the same token to someone else may still go through, and may not end by itself. */
  | 'earlier-transfer'
  /** The offer to cancel couldn't be read. */
  | 'offer-unread'
  /** The offer to cancel isn't the one the page shows. */
  | 'offer-changed'
  /** The offer to cancel was withdrawn, taken or expired. */
  | 'offer-closed'

export type ShopEthereumNoticeProps = {
  reason: ShopEthereumNoticeReason
  /** What couldn't start is about the account's offers, not a purchase: `history` and `waits` say so. */
  forOffers?: boolean
  /** What couldn't start is a transfer of the token with this name: `history`, `waits` and `earlier-transfer` say so. */
  forTransfer?: string
  /** What couldn't start is a rent: every reason a rent can reach says so. */
  forRent?: boolean
  /** Read it again: the page itself for an offer that changed or closed. Without it the notice only closes. */
  onRetry?: () => void
  /** That read is under way: its button shows so, and takes no second click. */
  busy?: boolean
  /** `waits` and `earlier-transfer` only: the other purchase's transaction, on the block explorer. */
  txUrl?: string | null
  onClose(): void
  returnFocusRef?: RefObject<HTMLElement | null>
}

const TEXT: Record<ShopEthereumNoticeReason, string> = {
  history:
    "This browser can't keep track of your purchases, so nothing can be sent from it. Allow site data for this page, free up storage, or use another browser.",
  'listing-unread': "This listing couldn't be read. It may have been sold or cancelled. Nothing was sent.",
  'estate-unread': "We couldn't read this Estate's parcels to confirm what you are buying. Nothing was sent.",
  'estate-changed':
    "This Estate's parcels changed, so it isn't the one this page shows. Reload the page to see what is on sale now. Nothing was sent.",
  'not-in-mana': "This listing isn't priced in MANA, so it can't be bought here.",
  unsupported: "This listing can't be bought with an email account.",
  off: "Paying on Ethereum with an email account isn't available right now. Nothing was sent.",
  'offer-unread': "This offer couldn't be read. Try again in a moment.",
  'offer-changed': "We couldn't confirm that this is the offer you signed. Refresh to check it again.",
  'offer-closed': "This offer isn't open any more, so there's nothing left to cancel.",
  waits: 'Ethereum is still confirming it. You can buy this one once it ends. Nothing was sent for this one.',
  'earlier-transfer':
    "You can't send it to someone else until that's settled. If something you sent before that transfer didn't go through, try it again from the page where you sent it. Nothing was sent for this one."
}

/** The two that stop an offer's transaction too, in words that fit it. */
const FOR_OFFERS: Partial<Record<ShopEthereumNoticeReason, { title: string; text: string }>> = {
  history: {
    title: "Can't send this here",
    text: "This browser can't keep track of what you send, so nothing can be sent from it. Allow site data for this page, free up storage, or use another browser."
  },
  waits: {
    title: 'Another transaction is on its way',
    text: 'You can send this one once it ends. Nothing was sent for this one.'
  }
}

/** The three that stop a transfer, in words that fit it: `name` is the token's. */
const forTransfer = (name: string): Partial<Record<ShopEthereumNoticeReason, { title: string; text: string }>> => ({
  history: FOR_OFFERS.history,
  waits: FOR_OFFERS.waits,
  'earlier-transfer': { title: `An earlier transfer of ${name} may still go through`, text: TEXT['earlier-transfer'] }
})

const outdated = (reason: ShopEthereumNoticeReason) => reason === 'offer-changed' || reason === 'offer-closed'

/** What stops a rent, in words that fit it: those that would say "Can't buy this here" say "Can't rent this here". */
const cantRent = (text: string) => ({ title: "Can't rent this here", text })
const FOR_RENT: Partial<Record<ShopEthereumNoticeReason, { title: string; text: string }>> = {
  history: FOR_OFFERS.history,
  waits: { title: 'Another transaction is on its way', text: 'You can rent this once it ends. Nothing was sent for this one.' },
  'listing-unread': cantRent("This listing couldn't be read. It may have been rented or cancelled. Nothing was sent."),
  'estate-unread': cantRent("We couldn't read this Estate's parcels to confirm what you are renting. Nothing was sent."),
  'estate-changed': cantRent(
    "This Estate's parcels changed, so it isn't the one this page shows. Reload the page to see it as it is now. Nothing was sent."
  ),
  'not-in-mana': cantRent("This listing isn't priced in MANA, so it can't be rented here."),
  unsupported: cantRent("This listing can't be rented with an email account."),
  off: cantRent(TEXT.off)
}

const titleOf = (reason: ShopEthereumNoticeReason) =>
  reason === 'waits'
    ? 'Another purchase is on its way'
    : reason === 'earlier-transfer'
      ? 'An earlier transfer may still go through'
      : reason === 'offer-unread' || outdated(reason)
        ? 'Cancel your offer'
        : "Can't buy this here"

/** A purchase on Ethereum that can't start, or can't go on. */
export function ShopEthereumNotice({ reason, forOffers = false, forTransfer: name, forRent = false, onRetry, busy = false, txUrl, onClose, returnFocusRef }: ShopEthereumNoticeProps) {
  const words = name !== undefined ? forTransfer(name)[reason] : forRent ? FOR_RENT[reason] : forOffers ? FOR_OFFERS[reason] : undefined
  const waits = reason === 'waits' || reason === 'earlier-transfer'
  return (
    <Modal layout="titled" title={words?.title ?? titleOf(reason)} onClose={onClose} returnFocusRef={returnFocusRef}>
      <div className={dialog.column} data-testid="ethereum-notice" data-reason={reason}>
        <div className={dialog.group}>
          <GeneralWarning size={40} aria-hidden="true" focusable="false" />
          <p className={dialog.lead} role="status">
            {words?.text ?? TEXT[reason]}
          </p>
        </div>
        <div className={dialog.action}>
          <ShopEthereumExplorer txUrl={txUrl} />
          {onRetry ? (
            <Button size="lg" className={dialog.wide} onClick={onRetry} loading={busy}>
              {waits ? 'Check again' : outdated(reason) ? 'Refresh' : 'Try again'}
            </Button>
          ) : null}
          {/* "Done", not "Close": the title bar's close already has that name. */}
          <Button size="lg" variant="secondary" className={dialog.wide} onClick={onClose}>
            Done
          </Button>
        </div>
      </div>
    </Modal>
  )
}
