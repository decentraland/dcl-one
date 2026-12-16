import { ItemThumb, textClasses } from '@dcl/one-ui'
import { SparklesIcon } from '../Icons'
import { useItemFileSrc } from '../../hooks/useItemFileSrc'
import type { Item } from '@/data/lib/creators/items'
import { useTranslation } from '@/data/lib/creators/intl'
import { isRarity } from '@/data/lib/creators/rarities'
import { cx } from '@/data/lib/creators/cx'
import styles from './ThumbnailMosaic.module.css'

export type MosaicThumbnail = {
  item: Pick<Item, 'isPublished'>
  hash: string
  rarity?: string | null
}

type Props = {
  /** Up to four thumbnails; extra entries are ignored. */
  thumbnails: MosaicThumbnail[]
  loading?: boolean
  /** Nothing to show yet (an empty collection): a faint field with a "No items" label instead of the bare media field. */
  empty?: boolean
  /** False for covers too small to fit the "No items" label next to the glyph. */
  showEmptyLabel?: boolean
  className?: string
  testId?: string
}

function MosaicCell({ item, hash, rarity }: MosaicThumbnail) {
  const src = useItemFileSrc(item, hash)
  return (
    <ItemThumb layout="fill" rarity={isRarity(rarity) ? rarity : undefined}>
      {src ? <img src={src} alt="" loading="lazy" /> : false}
    </ItemThumb>
  )
}

/** 2x2 thumbnail grid: fewer than 4 images stretch to fill; `empty` shows a "No items" state, otherwise zero images leave the bare media field. */
export function ThumbnailMosaic({
  thumbnails,
  loading = false,
  empty = false,
  showEmptyLabel = true,
  className,
  testId = 'thumbnail-mosaic'
}: Props) {
  const { t } = useTranslation()
  const urls = thumbnails.slice(0, 4)
  const isEmpty = empty && !loading
  return (
    <div
      className={cx(styles.mosaic, className)}
      data-testid={testId}
      data-count={urls.length}
      data-empty={isEmpty || undefined}
    >
      {isEmpty ? (
        <div className={cx(textClasses.labelXsCaps, styles.empty)} data-testid={`${testId}-empty`}>
          <SparklesIcon />
          {showEmptyLabel && t('thumbnail_mosaic.no_items')}
        </div>
      ) : loading ? (
        <div className={cx(styles.loading, 'skeleton')} data-testid={`${testId}-loading`} aria-hidden />
      ) : (
        urls.map(({ item, hash, rarity }, index) => (
          <div className={styles.cell} key={`${index}-${hash}`} data-testid={`${testId}-cell`}>
            <MosaicCell item={item} hash={hash} rarity={rarity} />
          </div>
        ))
      )}
    </div>
  )
}
