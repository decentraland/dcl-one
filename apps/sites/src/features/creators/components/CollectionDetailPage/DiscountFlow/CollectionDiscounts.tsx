import { useIntl } from '@/data/lib/creators/intl'
import { useTranslation } from '@/data/lib/creators/intl'
import { discountPct, isDiscountCapped, liveDiscountStatus, type CollectionDiscount } from '@/data/lib/creators/coupons'
import { Button } from '../../Button'
import { SaleTag } from '../SaleTag'
import styles from './DiscountFlow.module.css'

type Props = {
  discounts: CollectionDiscount[]
  now: number
  onEnd?: (discount: CollectionDiscount) => void
}

export function CollectionDiscounts({ discounts, now, onEnd }: Props) {
  const { t } = useTranslation()
  const intl = useIntl()
  if (discounts.length === 0) return null
  const date = (ms: number) => intl.formatDate(ms, { month: 'short', day: 'numeric' })
  return (
    <ul
      className={styles.discounts}
      aria-label={t('collection_discount.list_label')}
      data-testid="collection-discounts"
    >
      {discounts.map(discount => {
        const scheduled = liveDiscountStatus(discount, now) === 'scheduled'
        return (
          <li
            className={styles.discountChip}
            key={discount.id}
            data-status={scheduled ? 'scheduled' : 'active'}
            data-testid="collection-discount"
          >
            <div className={styles.discountTerms}>
              <SaleTag pct={discountPct(discount)} testId="discount-sale-tag" />
              <span>
                {scheduled
                  ? t('collection_discount.chip.starts', { date: date(discount.checks.effective) })
                  : t('collection_discount.chip.ends', { date: date(discount.checks.expiration) })}
              </span>
              {isDiscountCapped(discount) && (
                <span>
                  {t('collection_discount.chip.uses', { used: discount.state?.uses ?? 0, total: discount.checks.uses })}
                </span>
              )}
              {discount.ending && <span data-testid="discount-ending">{t('collection_discount.chip.ending')}</span>}
              {discount.collections.length > 1 && (
                <span data-testid="discount-other-collections">
                  {t('collection_discount.chip.others', { count: discount.collections.length - 1 })}
                </span>
              )}
            </div>
            {onEnd && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="end-discount"
                // Its cancellation is already on its way: a second one would only cost gas.
                disabled={discount.ending}
                onClick={() => onEnd(discount)}
              >
                {t('collection_discount.end.action')}
              </Button>
            )}
          </li>
        )
      })}
    </ul>
  )
}
