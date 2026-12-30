import type { ReactNode } from 'react'
import { Alert } from '../../components/Alert/Alert'
import { Button } from '../../components/Button/Button'
import { Skeleton } from '../../components/Skeleton/Skeleton'
import type { ShopCardLinkComponent } from '../../components/ShopCard/ShopCard'
import { ShopCatalogueCreditsAmount } from './ShopCataloguePrice'
import { ShopCreditsAmount } from './ShopCurrencyAmount'
import styles from './ShopOutfitDetail.module.css'

type Props = {
  name: string
  count: number
  overviewHref: string
  linkComponent?: ShopCardLinkComponent
  preview: ReactNode
  previewBackground: string
  rows: ReactNode
  loading: boolean
  failed: boolean
  onRetry: () => void
  hasOwnListing: boolean
  showTotal: boolean
  totalCredits?: number
  addCredits?: number
  available: number
  inCart: boolean
  adding: boolean
  onAdd: () => void
  status?: string | null
}

export function ShopOutfitDetail({
  name,
  count,
  overviewHref,
  linkComponent,
  preview,
  previewBackground,
  rows,
  loading,
  failed,
  onRetry,
  hasOwnListing,
  showTotal,
  totalCredits,
  addCredits,
  available,
  inCart,
  adding,
  onAdd,
  status
}: Props) {
  const Link = linkComponent ?? 'a'
  return (
    <div className={styles.root} data-testid="outfit-detail">
      <nav className={styles.crumbs} aria-label="Breadcrumb">
        <Link href={overviewHref}>Overview</Link>
        <span aria-hidden>{'>'}</span>
        <Link href={overviewHref}>Looks</Link>
        <span aria-hidden>{'>'}</span>
        <span aria-current="page">{name}</span>
      </nav>
      <div className={styles.main}>
        <div
          className={styles.preview}
          data-testid="outfit-detail-preview"
          style={{ background: previewBackground }}
        >
          {preview}
        </div>
        <div className={styles.info}>
          <h1>{name}</h1>
          <p className={styles.meta} data-testid="outfit-detail-meta">
            {count} {count === 1 ? 'item' : 'items'} in this outfit
          </p>
          {failed ? (
            <Alert
              tone="error"
              data-testid="outfit-detail-resolve-error"
              actions={
                <Button variant="secondary" size="sm" onClick={onRetry} data-testid="outfit-detail-retry">
                  Try again
                </Button>
              }
            >
              We couldn't load this outfit's items.
            </Alert>
          ) : (
            <>
              <div className={styles.scroll}>
                <ul data-testid="outfit-items">{rows}</ul>
              </div>
              <div className={styles.actions} data-testid="outfit-detail-ctabar">
                {!loading && hasOwnListing && (
                  <p>You're selling some of these items, so they don't count toward the total.</p>
                )}
                {(showTotal || loading) && (
                  <div className={styles.total}>
                    <span>Total price</span>
                    {loading ? (
                      <Skeleton tone="overlay" style={{ width: 64, height: 26 }} />
                    ) : totalCredits !== undefined ? (
                      <span data-testid="outfit-total">
                        <ShopCreditsAmount credits={totalCredits} size={22} />
                      </span>
                    ) : (
                      <span>Priced per item at checkout</span>
                    )}
                  </div>
                )}
                {loading ? (
                  <Skeleton tone="overlay" style={{ width: '100%', height: 52 }} />
                ) : (
                  <Button
                    data-testid="outfit-detail-cta"
                    onClick={onAdd}
                    disabled={adding || available === 0}
                    aria-busy={adding || undefined}
                  >
                    <span className={styles.ctaLabel}>
                      {adding
                        ? 'Adding…'
                        : available > 0
                          ? `Add ${available} ${available === 1 ? 'item' : 'items'} to cart`
                          : inCart
                            ? 'Added to cart'
                            : 'No longer available'}
                      {!adding && available > 0 && addCredits !== undefined && (
                        <span className={styles.ctaPrice}>
                          <ShopCatalogueCreditsAmount credits={addCredits} full />
                        </span>
                      )}
                    </span>
                  </Button>
                )}
                {status && (
                  <p role="status" data-testid="outfit-add-status">
                    {status}
                  </p>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
