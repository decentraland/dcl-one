import type { ReactNode } from 'react'
import { ItemThumb, Spinner } from '@dcl/one-ui'
import { useTranslation } from '@/data/lib/creators/intl'
import { cx } from '@/data/lib/creators/cx'
import { isRarity } from '@/data/lib/creators/rarities'
import styles from './ItemThumbnail.module.css'

type Props = {
  src?: string | null
  rarity?: string | null
  /** Overlays (badges, hover masks) rendered over the artwork. */
  children?: ReactNode
  className?: string
  testId?: string
  /** Shows a spinner over the frame while the artwork is still being generated. */
  loading?: boolean
}

/** An item's artwork over its rarity's glow, filling whatever box the caller sizes; neutral without a known rarity. */
export function ItemThumbnail({ src, rarity, children, className, testId = 'item-thumbnail', loading = false }: Props) {
  const { t } = useTranslation()
  return (
    <span
      className={cx(styles.frame, className)}
      data-testid={testId}
      data-loading={loading || undefined}
      aria-busy={loading || undefined}
    >
      <ItemThumb layout="fill" rarity={isRarity(rarity) ? rarity : undefined}>
        {src ? <img src={src} alt="" loading="lazy" data-testid={`${testId}-img`} /> : null}
      </ItemThumb>
      {loading && (
        <span className={styles.loading}>
          <Spinner variant="light" size={30} label={t('item_thumbnail.generating')} data-testid={`${testId}-loading`} />
        </span>
      )}
      {children}
    </span>
  )
}
