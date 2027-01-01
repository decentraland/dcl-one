// from: shop@3a322cf9:app/src/components/PaymentMethodStep/PaymentMethodStep.tsx, app/src/assets/payment/credits-coin.webp,
//       app/src/intl/en.json (buyModal)
// "Choose your payment method": Buy now's payment step for a buyer holding MANA. Two rows, Credits and MANA, then
// Cancel and Buy. The rows are CHECKBOXES, not radio buttons, because ticking both is how the buyer pays with Credits and MANA
// together, so the ticks are a set mapped onto the rails the dialog can settle:
//
//   {credits}        -> "credits"   the whole price from the Credits balance
//   {mana}           -> "mana"      the whole price in MANA, no Credit spent
//   {credits, mana}  -> "combined"  the Credits balance first, MANA for the rest
//
// A rail that cannot pay stays on screen, disabled, with the shortfall as its reason ("Not enough MANA"); a missing
// option would read as a bug next to the balances shown. Buy stays disabled until the ticks are a rail that settles.
// Ticking the second row when the two cannot pay together (the Credits cover it alone, so there is no split) moves the
// pick to that row instead of leaving both ticked over a disabled Buy.
import { Alert } from '../../components/Alert/Alert'
import { Button } from '../../components/Button/Button'
import { CartItem, type CartItemCreator } from '../../components/CartItem/CartItem'
import { ItemThumb } from '../../components/ItemThumb/ItemThumb'
import { cardRarity } from './cardRarity'
import { CurrencyTip } from '../../components/CurrencyTip/CurrencyTip'
import { PaymentOption } from '../../components/PaymentOption/PaymentOption'
import { GeneralClose } from '../../foundations/icons/general'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import { formatCredits, formatCreditsFull } from '../../../shop/checkout/lib/currency'
import { t } from '../../../shop/discovery/intl'
import { formatMana, formatManaPrice, type ManaWei } from '../../../shop/model/money'
import { PAYS_ALONE } from '../../../shop/model/payment'
import type { MixedPayment } from '../../../shop/payment/presentation'
// The Credits coin in full colour, as the navbar and the item page draw it (Figma shop/credits-coin).
import creditsMark from '../../assets/credits-coin.svg'
import styles from './ShopPaymentMethodStep.module.css'

const TEXT = {
  title: 'Choose your payment method',
  close: 'Close',
  credits: 'Credits',
  creditsBalance: 'Credits Balance:',
  mana: 'Polygon MANA',
  manaBalance: 'MANA Balance:',
  method: 'Payment method',
  notEnoughMana: 'Not enough MANA',
  notEnoughCredits: 'Not enough Credits',
  cancel: 'Cancel',
  buy: 'Buy',
  signIn: 'Sign in',
  itemFallback: 'Item'
} as const

export type StepRail = 'credits' | 'mana' | 'combined'

/** The rails this purchase can settle on now; null where one cannot pay. */
export type StepRails = {
  /** The whole price from the Credits, at its whole-credit charge. */
  credits: { credits: number } | null
  /** The whole price in MANA. */
  mana: { manaWei: ManaWei } | null
  /** The Credits balance first (whole credits), MANA for the rest. */
  combined: MixedPayment | null
}

type Ticked = 'credits' | 'mana'

/** The rail a ticked set settles as, or null when that combination cannot pay. */
function railFor(picked: ReadonlySet<Ticked>, rails: StepRails): StepRail | null {
  const c = picked.has('credits')
  const m = picked.has('mana')
  if (c && m) return rails.combined ? 'combined' : null
  if (c) return rails.credits ? 'credits' : null
  if (m) return rails.mana ? 'mana' : null
  return null
}

/** What is ticked first: the buyer's earlier pick while it still pays, else the Credits when they pay, both when only the split does, MANA last. */
function seed(
  credits: boolean,
  combined: boolean,
  mana: boolean,
  earlier: StepRail | null = null
): Set<Ticked> {
  if (earlier === 'credits' && credits) return new Set<Ticked>(['credits'])
  if (earlier === 'mana' && mana) return new Set<Ticked>(['mana'])
  if (earlier === 'combined' && combined) return new Set<Ticked>(['credits', 'mana'])
  if (credits) return new Set<Ticked>(['credits'])
  if (combined) return new Set<Ticked>(['credits', 'mana'])
  if (mana) return new Set<Ticked>(['mana'])
  return new Set<Ticked>()
}

export type ShopPaymentMethodStepProps = {
  display: { name: string; thumbnail?: string; rarity?: string }
  /** The category flap's decorative 16px glyph: a wearable's or an emote's, none for a LAND or a NAME. */
  categoryIcon?: ReactNode
  /** Who made it: the name, and a 20px picture before it. */
  creator?: CartItemCreator
  /** The item's price in whole Credits. */
  priceCredits: number
  rails: StepRails
  /** What the item costs in MANA now (0n when unknown): the MANA row's amount when that row cannot pay. */
  priceManaWei: ManaWei
  /** The buyer's Credits balance, in whole credits; null when it could not be read. */
  balanceCredits: number | null
  /** The buyer's MANA balance. */
  manaBalanceWei: ManaWei
  /** The rail the ticks resolve to, each time they change: the dialog makes it the purchase's. */
  onPick(rail: StepRail | null): void
  /** What the buyer picked before the step was drawn again (after a failure): ticked again while it still pays. */
  initial?: StepRail | null
  /** Whether Buy can settle the picked rail now (priced, a wallet to sign): Buy waits otherwise. */
  ready: boolean
  onBuy(rail: StepRail): void
  /** The account can't sign until it signs in again: Sign in takes the place of Buy. */
  onSignIn?: () => void
  onClose(): void
  /** Something to read before confirming, above Buy: a price that changed, what Buy waits for. */
  notice?: ReactNode
  /** What the buyer should know with nothing to do about it, said only while `notice` has nothing to say. */
  info?: ReactNode
  /**
   * `false` inside a dialog whose own header holds the title, the balance and the close button (the web Shop's purchase
   * modal, Figma `shop-purchase-modal` item-mana): the step draws no heading or close button of its own, and the dialog
   * pads it. Defaults to `true`.
   */
  header?: boolean
}

export function ShopPaymentMethodStep(props: ShopPaymentMethodStepProps) {
  const { display, rails } = props
  const hasCredits = !!rails.credits
  const hasMana = !!rails.mana
  const hasCombined = !!rails.combined
  const [picked, setPicked] = useState<Set<Ticked>>(() =>
    seed(hasCredits, hasCombined, hasMana, props.initial)
  )
  // The earlier pick also seeds a step that mounts before its rails are priced again; the buyer's own tick replaces it.
  const initial = useRef(props.initial ?? null)
  const creditsUsable = hasCredits || hasCombined
  // "Not enough Credits" only when that is what it is: a known balance below the price, not one that could not be read
  // or a Credits price that is out.
  const creditsShort =
    !creditsUsable && props.balanceCredits !== null && props.balanceCredits < props.priceCredits
  const manaUsable = hasMana || hasCombined

  // The rails follow the balances and the price as they resolve, so the ticks do too: one that stopped paying is
  // dropped, and an empty set is seeded again once a rail turns up (a set seeded before the balances landed is empty).
  useEffect(() => {
    setPicked((prev) => {
      const next = new Set(prev)
      if (next.has('credits') && !creditsUsable) next.delete('credits')
      if (next.has('mana') && !manaUsable) next.delete('mana')
      // Two ticks that no longer pay together (the Credits now cover it alone): the Credits, as the first pick would be.
      if (next.size === 2 && !hasCombined) next.delete('mana')
      if (next.size === 0)
        for (const r of seed(hasCredits, hasCombined, hasMana, initial.current)) next.add(r)
      // By content, not size: a swapped tick keeps the count.
      const same = next.size === prev.size && [...next].every((r) => prev.has(r))
      return same ? prev : next
    })
  }, [creditsUsable, manaUsable, hasCredits, hasMana, hasCombined])

  const rail = railFor(picked, rails)
  const onPick = useRef(props.onPick)
  onPick.current = props.onPick
  useEffect(() => onPick.current(rail), [rail])

  // Each row states its own leg: on the split, the Credits the balance gives and the MANA for the rest.
  const creditsLeg =
    rail === 'combined' && rails.combined
      ? rails.combined.credits
      : (rails.credits?.credits ?? props.priceCredits)
  const manaLeg =
    rail === 'combined' && rails.combined
      ? rails.combined.manaWei
      : (rails.mana?.manaWei ?? props.priceManaWei)

  const toggle = (r: Ticked) => {
    if (r === 'credits' ? !creditsUsable : !manaUsable) return
    initial.current = null
    setPicked((prev) => {
      if (prev.has(r)) {
        const next = new Set(prev)
        next.delete(r)
        return next
      }
      // Both ticked only when they pay together; otherwise the new tick is the pick.
      return prev.size > 0 && !hasCombined ? new Set<Ticked>([r]) : new Set<Ticked>([...prev, r])
    })
  }

  // One tick that cannot pay on its own while both together would: said, rather than a disabled Buy with no reason.
  const alone =
    rail === null && picked.size === 1 && hasCombined
      ? picked.has('credits')
        ? PAYS_ALONE.credits
        : PAYS_ALONE.mana
      : null

  const hasC = picked.has('credits')
  const hasM = picked.has('mana')
  return (
    <div
      className={styles.step}
      data-bare={props.header === false || undefined}
      data-testid="payment-method-step"
    >
      {props.header === false ? null : (
        <div className={styles.head}>
          <h2 className={styles.title}>{TEXT.title}</h2>
          <button
            type="button"
            className={styles.close}
            onClick={props.onClose}
            aria-label={TEXT.close}
            data-testid="buy-modal-close"
          >
            <GeneralClose aria-hidden="true" className={styles.closeIco} />
          </button>
        </div>
      )}

      {/* Figma `cart-item`: the item-card on its rarity's glow, the name, the creator and the price. */}
      <CartItem
        data-testid="payment-method-asset"
        art={
          <ItemThumb
            image={display.thumbnail}
            rarity={cardRarity(display.rarity)}
            categoryIcon={props.categoryIcon}
            className={styles.thumb}
          />
        }
        title={<span title={display.name}>{display.name || TEXT.itemFallback}</span>}
        creator={props.creator}
        price={
          <span className={styles.assetPrice} data-testid="asset-price">
            <CurrencyTip currency="credits">
              {(ref) => (
                <img
                  ref={ref}
                  src={creditsMark}
                  alt=""
                  aria-hidden="true"
                  className={styles.assetPriceIco}
                />
              )}
            </CurrencyTip>
            <span title={formatCreditsFull(props.priceCredits)} aria-hidden="true">
              {formatCredits(props.priceCredits)}
            </span>
            {/* The exact price with its unit, for assistive technology: the coin beside it is decorative. */}
            <span className={styles.srOnly}>
              {t('assetCard.credits', { count: props.priceCredits })}
            </span>
          </span>
        }
      />

      {/* Figma `payment-option` rows, which the buyer can tick together: the Credits and MANA paying one price. */}
      <div className={styles.options} role="group" aria-label={TEXT.method}>
        <PaymentOption
          multiple
          testId="pay-with-credits"
          currency="credits"
          checked={hasC}
          disabled={!creditsUsable}
          onCheckedChange={() => toggle('credits')}
          label={TEXT.credits}
          balanceLabel={TEXT.creditsBalance}
          // Compact on screen ("10K"), whole on hover and for a reader ("10,001"), so a balance next to a price as
          // close stays exact; one that could not be read is a dash, with no figure at all.
          balance={
            props.balanceCredits === null ? (
              '—'
            ) : (
              <span title={formatCreditsFull(props.balanceCredits)}>
                <span aria-hidden="true">{formatCredits(props.balanceCredits)}</span>
                <span className={styles.srOnly}>{formatCreditsFull(props.balanceCredits)}</span>
              </span>
            )
          }
          price={
            <span data-testid="pay-with-credits-amount" title={formatCreditsFull(creditsLeg)}>
              {formatCredits(creditsLeg)}
            </span>
          }
          unavailableText={creditsShort ? TEXT.notEnoughCredits : undefined}
        />
        <PaymentOption
          multiple
          testId="pay-with-mana"
          currency="mana"
          network="polygon"
          checked={hasM}
          disabled={!manaUsable}
          onCheckedChange={() => toggle('mana')}
          label={TEXT.mana}
          balanceLabel={TEXT.manaBalance}
          balance={formatMana(props.manaBalanceWei, { group: true, decimals: 2 })}
          price={<span data-testid="pay-with-mana-amount">{formatManaPrice(manaLeg)}</span>}
          // The balance is short, said as the fact it is: the Shop quotes no MANA-to-Credits rate anywhere.
          unavailableText={
            manaUsable ? undefined : <span data-testid="mana-shortfall-note">{TEXT.notEnoughMana}</span>
          }
        />
      </div>

      {props.notice ? <Alert tone="warning">{props.notice}</Alert> : props.info ? <Alert tone="info">{props.info}</Alert> : null}
      {alone ? (
        <Alert tone="warning" data-testid="payment-method-alone">
          {alone}
        </Alert>
      ) : null}

      {/* Figma `shop-purchase-modal` item-mana: Cancel and Buy side by side at the same width. */}
      <div className={styles.actions}>
        <Button
          type="button"
          size="lg"
          viewport="responsive"
          variant="secondaryLight"
          onClick={props.onClose}
        >
          {TEXT.cancel}
        </Button>
        {props.onSignIn ? (
          <Button
            type="button"
            size="lg"
            viewport="responsive"
            data-testid="payment-method-sign-in"
            onClick={() => props.onSignIn?.()}
          >
            {TEXT.signIn}
          </Button>
        ) : (
          <Button
            type="button"
            size="lg"
            viewport="responsive"
            data-testid="confirm-payment"
            disabled={rail === null || !props.ready}
            onClick={() => rail && props.onBuy(rail)}
          >
            {TEXT.buy}
          </Button>
        )}
      </div>
    </div>
  )
}
