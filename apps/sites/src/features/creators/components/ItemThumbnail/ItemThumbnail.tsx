import type { ReactNode } from 'react'
import { useTranslation } from '@/data/lib/creators/intl'
import { cx } from '@/data/lib/creators/cx'
import { getRarityMediaBackground } from '@/data/lib/creators/rarities'
import styles from './ItemThumbnail.module.css'

type Props = {
  src?: string | null
  rarity?: string | null
  children?: ReactNode
  className?: string
  testId?: string
  loading?: boolean
}

function LoadingSpinner({ testId }: { testId: string }) {
  const { t } = useTranslation()
  return (
    <span className={styles.spinner} role="status" aria-label={t('item_thumbnail.generating')} data-testid={testId} />
  )
}

export function ItemThumbnail({ src, rarity, children, className, testId = 'item-thumbnail', loading = false }: Props) {
  const backgroundImage = getRarityMediaBackground(rarity)
  return (
    <span
      className={cx(styles.frame, className)}
      data-testid={testId}
      data-loading={loading || undefined}
      aria-busy={loading || undefined}
      style={backgroundImage ? { backgroundImage } : undefined}
    >
      {src && <img className={styles.img} src={src} alt="" loading="lazy" data-testid={`${testId}-img`} />}
      {loading && <LoadingSpinner testId={`${testId}-loading`} />}
      {children}
    </span>
  )
}
