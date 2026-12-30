// The freshness the backend reported for an indexed list (freshness.ts): an index that is unavailable
// or still on its first pass says so, so an incomplete list never reads as "nothing for sale"; a
// lagging index says how far behind it is. A fresh, complete answer renders nothing, or with `stamp`
// a quiet "Updated N ago".

import { Alert } from '../../components/Alert/Alert'
import { Button } from '../../components/Button/Button'
import { coarseDuration } from '../../../web-core/freshness/coarseDuration'
import { needsNotice, type Freshness } from '../../../shop/discovery/freshnessState'
import { t } from '../../../shop/discovery/intl'
import styles from './ShopIndexNotice.module.css'

export function ShopIndexNotice({
  freshness,
  what,
  onRetry,
  now = Date.now(),
  stamp = false
}: {
  freshness: Freshness | { kind: 'unavailable'; displayMessage: string } | null | undefined
  what: string
  onRetry?: () => void
  now?: number
  /** Also say, quietly, when a fresh index last completed a pass. */
  stamp?: boolean
}) {
  if (!freshness) return null
  if (freshness.kind === 'fresh' && !needsNotice(freshness)) {
    if (!stamp || !freshness.asOf) return null
    return (
      <p className={styles.index_stamp} data-testid="index-stamp">
        {t('freshness.asOf', { ago: `${coarseDuration(now - freshness.asOf)} ago` })}
      </p>
    )
  }
  let text: string
  if (freshness.kind === 'unavailable') {
    text = 'displayMessage' in freshness ? freshness.displayMessage : t('freshness.temporarilyUnavailable', { what })
  } else if (!freshness.complete) {
    text = t('freshness.indexing', { source: freshness.source ?? what })
  } else {
    text = t('freshness.lagging', { ago: coarseDuration((freshness.lagSeconds ?? 0) * 1000) })
  }
  const asOf =
    freshness.kind === 'fresh' && freshness.asOf
      ? t('freshness.asOf', { ago: `${coarseDuration(now - freshness.asOf)} ago` })
      : null
  return (
    <Alert
      tone={freshness.kind === 'unavailable' ? 'warning' : 'info'}
      className={styles.index_notice}
      data-testid="index-notice"
      data-kind={freshness.kind}
      actions={
        onRetry ? (
          <Button variant="secondary" size="sm" onClick={onRetry}>
            {t('freshness.retry')}
          </Button>
        ) : undefined
      }
    >
      {text}
      {asOf ? ` ${asOf}` : null}
    </Alert>
  )
}
