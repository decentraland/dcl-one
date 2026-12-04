// from: shop@053885fd:app/src/components/CreatorSales/CreatorSales.tsx, app/src/pages/MyStore.tsx (the discounts
//       panel), app/src/components/ManaPricingBanner/ManaPricingBanner.tsx
// The creator's discounts, what is still on first, with the one action a running one has: ending it early. And the
// standing nudge for listings still priced in MANA, which a discount cannot re-price.

import { useState } from 'react'
import { Button } from '../../../components/Button/Button'
import { GeneralClose, GeneralSync } from '../../../foundations/icons/general'
import { t } from '../../../../shop/discovery/intl'
import { ShopCollectionMosaic } from '../ShopCollection'
import { ShopManaMark } from '../ShopManaMark'
import { ShopSaleTimer } from '../ShopOfferStatus'
import { ShopSaleTag } from '../ShopSaleTag'
import { StoreEmpty, StoreListFoot, StorePanel } from './StorePanel'
import type { StoreLinkComponent } from './StoreCollections'
import { tRich } from './format'
import styles from './MyStore.module.css'

export type StoreDiscountStatus = 'scheduled' | 'active' | 'ended' | 'cancelled' | 'exhausted' | 'revoked'

/** A discount as its row shows it. */
export type StoreDiscountRow = {
  id: string
  status: StoreDiscountStatus
  /** Percent off, 1–100. */
  pct: number
  collections: string[]
  /** The collection's name, when the discount covers exactly one the store knows. */
  name: string | null
  /** Its collection's pictures, for the mosaic. */
  mosaic: { id: string; thumbnail: string; rarity: string }[] | null
  /** Milliseconds. */
  effective: number
  expiration: number
  used: number
  /** The cap on copies sold at the discount; null when it has none. */
  total: number | null
}

function statusCopy(status: StoreDiscountStatus): string {
  switch (status) {
    case 'active':
      return t('creatorSale.statusActive')
    case 'scheduled':
      return t('creatorSale.statusScheduled')
    case 'cancelled':
      return t('creatorSale.statusCancelled')
    case 'exhausted':
      return t('creatorSale.statusExhausted')
    case 'revoked':
      return t('creatorSale.statusRevoked')
    default:
      return t('creatorSale.statusEnded')
  }
}

const dateTime = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
const date = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' })

const DISCOUNTS_PER_PAGE = 5

/**
 * Every discount the creator has run, running ones first and then newest first, five at a time. Without `onEnd`
 * the list is read-only: ending one needs the creator's signature.
 */
export function StoreDiscountsPanel({
  rows,
  loading,
  failed,
  hasSaleable,
  onCreate,
  onEnd,
  confirming: confirmingProp,
  onConfirmingChange,
  onTrack = () => {}
}: {
  rows: StoreDiscountRow[]
  loading: boolean
  failed: boolean
  /** Whether any collection can take a discount, which decides what the empty list says. */
  hasSaleable: boolean
  onCreate?: () => void
  /** Ends a running discount early; resolves once it is signed. */
  onEnd?: (id: string) => Promise<void>
  /**
   * Which row is asking "end it now?", when the host holds it: the host can then bind what the confirmation signs to
   * the confirmation itself, and retire it when the confirmation goes.
   */
  confirming?: string | null
  onConfirmingChange?: (id: string | null) => void
  onTrack?: (event: string, props?: Record<string, unknown>) => void
}) {
  const [page, setPage] = useState(0)
  // Which row is asking "end it now?", and which ones this visit already ended (the server learns of a
  // cancellation on its next state read, so the row would otherwise keep saying "live" for up to a minute).
  const [ownConfirming, setOwnConfirming] = useState<string | null>(null)
  const confirming = confirmingProp !== undefined ? confirmingProp : ownConfirming
  const setConfirming = (id: string | null) => {
    if (confirmingProp === undefined) setOwnConfirming(id)
    onConfirmingChange?.(id)
  }
  const [ending, setEnding] = useState<string | null>(null)
  const [endedHere, setEndedHere] = useState<string[]>([])
  const [failedId, setFailedId] = useState<string | null>(null)
  const pages = Math.max(1, Math.ceil(rows.length / DISCOUNTS_PER_PAGE))
  const shownPage = Math.min(page, pages - 1)
  const shown = rows.slice(shownPage * DISCOUNTS_PER_PAGE, (shownPage + 1) * DISCOUNTS_PER_PAGE)

  async function end(id: string) {
    if (!onEnd) return
    setEnding(id)
    setFailedId(null)
    try {
      await onEnd(id)
      setEndedHere(prev => [...prev, id])
      setConfirming(null)
    } catch {
      // The wallet refused or the chain did; the row stays live and says so, and the button can try again.
      setFailedId(id)
    } finally {
      setEnding(null)
    }
  }

  return (
    <StorePanel
      title={t('myStore.discountsTitle')}
      titleId="store-discounts-h"
      sub={t('myStore.discountsHint')}
      testId="store-discounts-panel"
      actions={
        onCreate ? (
          <Button size="sm" onClick={onCreate} data-testid="store-tab-new-discount">
            <span aria-hidden>🔥</span>
            {t('myStore.newDiscount')}
          </Button>
        ) : null
      }
    >
      {loading ? (
        <StoreEmpty testId="store-discounts-loading">{t('myStore.discountsLoading')}</StoreEmpty>
      ) : failed && rows.length === 0 ? (
        <StoreEmpty testId="store-discounts-error">{t('myStore.discountsError')}</StoreEmpty>
      ) : rows.length === 0 ? (
        <StoreEmpty testId="store-discounts-empty">
          {hasSaleable ? t('myStore.discountsEmpty') : t('myStore.discountsEmptyNoCredits')}
        </StoreEmpty>
      ) : (
        <div className={styles.discounts} data-testid="creator-sales">
          {shown.map(row => {
            const status = endedHere.includes(row.id) ? 'cancelled' : row.status
            const running = status === 'active' || status === 'scheduled'
            return (
              <div key={row.id} className={styles.discount} data-status={status} data-testid="creator-sale">
                {row.mosaic ? (
                  <span className={styles.discountThumb}>
                    <ShopCollectionMosaic items={row.mosaic} />
                  </span>
                ) : null}
                <div className={styles.discountInfo}>
                  <span className={styles.discountLine}>
                    <span className={styles.discountName}>
                      {row.name ?? t('creatorSale.successBody', { count: row.collections.length, pct: row.pct })}
                    </span>
                    <span className={styles.pill} data-status={status}>
                      {statusCopy(status)}
                    </span>
                  </span>
                  <span className={styles.discountMeta}>
                    <ShopSaleTag pct={row.pct} />
                    {status === 'active' ? (
                      <ShopSaleTimer until={row.expiration} />
                    ) : status === 'scheduled' ? (
                      t('creatorSale.startsOn', { date: dateTime.format(row.effective) })
                    ) : (
                      <span data-testid="creator-sale-dates">
                        {date.format(row.effective)} – {date.format(row.expiration)}
                      </span>
                    )}
                    {row.total != null ? (
                      <span>{t('creatorSale.used', { used: row.used, total: row.total })}</span>
                    ) : null}
                  </span>
                  {failedId === row.id ? (
                    <span className={styles.note} role="alert" data-testid="creator-sale-end-error">
                      {t('creatorSale.endError')}
                    </span>
                  ) : null}
                </div>
                {running && onEnd ? (
                  confirming === row.id ? (
                    <span className={styles.discountActions}>
                      <Button
                        size="sm"
                        disabled={ending === row.id}
                        onClick={() => {
                          onTrack('Shop Ended Sale', { sale_id: row.id, discount_pct: row.pct })
                          void end(row.id)
                        }}
                        data-testid="creator-sale-end-confirm"
                      >
                        {ending === row.id ? t('creatorSale.ending') : t('creatorSale.confirmEnd')}
                      </Button>
                      <Button
                        size="sm"
                        variant="text"
                        disabled={ending === row.id}
                        onClick={() => setConfirming(null)}
                      >
                        {t('creatorSale.keepSale')}
                      </Button>
                    </span>
                  ) : (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => setConfirming(row.id)}
                      data-testid="creator-sale-end"
                    >
                      {t('creatorSale.endSale')}
                    </Button>
                  )
                ) : null}
              </div>
            )
          })}
        </div>
      )}
      <StoreListFoot
        name="discounts"
        page={shownPage}
        pages={pages}
        onPage={next => {
          onTrack('Shop Paged Store Table', { table: 'discounts', page: next + 1 })
          setPage(next)
        }}
        summary={pages > 1 ? t('myStore.discountsCount', { count: rows.length }) : undefined}
      />
    </StorePanel>
  )
}

/** The standing nudge for a store with listings still priced in MANA: a discount cannot re-price them. */
export function StorePricingBanner({
  count,
  href,
  onDismiss,
  onCta,
  linkComponent: Link
}: {
  count: number
  href: string
  onDismiss: () => void
  onCta?: () => void
  linkComponent: StoreLinkComponent
}) {
  return (
    <div className={styles.banner} data-testid="mana-pricing-banner">
      <div className={styles.bannerBody}>
        <GeneralSync size={24} aria-hidden />
        <p className={styles.bannerText}>
          {tRich(
            'manaPricingBanner.lead',
            { count },
            {
              mana: chunk => (
                <>
                  <ShopManaMark network="polygon" size={14} />
                  {' '}
                  {chunk}
                </>
              )
            }
          )}{' '}
          <strong>{t('manaPricingBanner.accent')}</strong> {t('manaPricingBanner.trailDiscounts')}
        </p>
      </div>
      <div className={styles.bannerActions}>
        <Link className={styles.bannerCta} href={href} onClick={onCta} data-testid="mana-pricing-banner-cta">
          {t('manaPricingBanner.cta')}
        </Link>
        <button
          type="button"
          className={styles.bannerDismiss}
          onClick={onDismiss}
          aria-label={t('manaPricingBanner.dismiss')}
          data-testid="mana-pricing-banner-dismiss"
        >
          <GeneralClose size={16} aria-hidden />
        </button>
      </div>
    </div>
  )
}
