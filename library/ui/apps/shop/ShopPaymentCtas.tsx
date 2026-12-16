// from: shop@3a322cf9:app/src/components/PaymentCtas/PaymentCtas.tsx
// The purchase CTAs, one per payment rail the buyer's balances support. Each button IS the payment: the
// credits rail (primary), the MANA rail (secondary, with its amount). When no rail covers the
// purchase, the credits fallback stays on screen and opens the flow that offers a top-up, so the way to
// buy more credits never depends on the MANA balance. MANA the buyer holds that cannot pay is shown on a
// disabled button with its reason, never hidden.
import { ShopManaMark } from './ShopManaMark'
import { useId, type ReactNode } from 'react'
import { Button } from '../../components/Button/Button'
import { ShopCredits } from '../../foundations/icons/shop'
import { formatCreditsFull } from '../../../shop/checkout/lib/currency'
import { t } from '../../../shop/discovery/intl'

import { isEthereum } from '../../../shop/model/chain'
import { formatMana, type ManaWei } from '../../../shop/model/money'
import type { CartRail } from '../../../shop/checkout/lib/cart-rail'
import styles from './ShopPaymentCtas.module.css'

export type PaymentCtasProps = {
  rails: readonly CartRail[]
  /** The credits button's label ("Checkout" alone, "Buy with Credits" beside another rail). */
  creditsLabel: string
  /** The whole Credits the press charges, shown on the credits button; left out while it isn't exactly that. */
  creditsPrice?: number | null
  /** Shown when no rail covers the purchase: the credits path, opening a top-up. */
  creditsFallback: { label: string; onClick(): void } | null
  /** Held MANA that cannot pay: the disabled MANA button. */
  manaShortfall: { manaWei: ManaWei; chainId: number } | null
  busy?: boolean
  /** A payment the buttons started is under way: every button says so to assistive tech. */
  working?: boolean
  onPay(rail: CartRail): void
}

/** A button's price (Figma `button`, show-price): the currency's mark and the figure, in the label's type. */
function Price({ children }: { children: ReactNode }) {
  return <span className={styles.price}>{children}</span>
}

function ManaPrice({ wei, chainId }: { wei: ManaWei; chainId: number }) {
  return (
    <Price>
      <ShopManaMark size={20} network={isEthereum(chainId) ? 'ethereum' : 'polygon'} chainId={chainId} />
      <span>{formatMana(wei)}</span>
    </Price>
  )
}

/** The purchase buttons of the cart's summary (Figma `cart-summary`): primary for Credits, secondary for MANA, xl. */
export function ShopPaymentCtas({
  rails,
  creditsLabel,
  creditsPrice = null,
  creditsFallback,
  manaShortfall,
  busy = false,
  working = false,
  onPay
}: PaymentCtasProps) {
  const hasCredits = rails.some((r) => r.method === 'credits')
  const noteId = useId()
  const price =
    creditsPrice === null ? null : (
      <Price>
        <ShopCredits className={styles.creditsMark} size={24} aria-hidden="true" />
        <span aria-hidden="true">{formatCreditsFull(creditsPrice)}</span>
        <span className={styles.sr}> {t('assetCard.credits', { count: creditsPrice })}</span>
      </Price>
    )
  return (
    <div className={styles.root} aria-busy={working || undefined}>
      {!hasCredits && creditsFallback ? (
        <Button
          className={styles.btn}
          contentLayout="center"
          data-testid="pay-with-credits-topup"
          onClick={creditsFallback.onClick}
          disabled={busy}
        >
          {creditsFallback.label} {price}
        </Button>
      ) : null}
      {rails.map((rail) =>
        rail.method === 'credits' ? (
          <Button
            key="credits"
            className={styles.btn}
            contentLayout="center"
            data-testid="pay-with-credits"
            onClick={() => onPay(rail)}
            disabled={busy}
          >
            {creditsLabel} {price}
          </Button>
        ) : (
          <Button
            key="mana"
            className={styles.btn}
            variant="secondaryLight"
            contentLayout="center"
            data-testid="pay-with-mana"
            onClick={() => onPay(rail)}
            disabled={busy}
          >
            Buy with MANA{' '}
            <ManaPrice wei={rail.manaWei} chainId={rail.chainId} />
          </Button>
        )
      )}
      {manaShortfall ? (
        <>
          {/* As upstream: the MANA the wallet holds, on a disabled button, with the reason it cannot pay. */}
          <Button
            className={styles.btn}
            variant="secondaryLight"
            contentLayout="center"
            data-testid="pay-with-mana-disabled"
            disabled
            aria-describedby={noteId}
          >
            Buy with MANA{' '}
            <ManaPrice wei={manaShortfall.manaWei} chainId={manaShortfall.chainId} />
          </Button>
          <p className={styles.note} id={noteId} data-testid="mana-shortfall-note">
            Not enough MANA
          </p>
        </>
      ) : null}
    </div>
  )
}
