import { ShopCollectionMosaic, Skeleton, textClasses } from '@dcl/one-ui'
import { SparklesIcon } from '../Icons'
import { useItemFileSrc } from '../../hooks/useItemFileSrc'
import type { ItemFileAccess } from '@/data/lib/creators/items'
import { useTranslation } from '@/data/lib/creators/intl'
import { cx } from '@/data/lib/creators/cx'
import styles from './ThumbnailMosaic.module.css'

export type MosaicThumbnail = {
  item: ItemFileAccess
  hash: string
  rarity?: string | null
}

type Props = {
  /** Up to four thumbnails; extra entries are ignored. */
  thumbnails: MosaicThumbnail[]
  loading?: boolean
  /** Nothing to show yet (an empty collection): a "No items" label on the faint field. */
  empty?: boolean
  /** False for covers too small to fit the "No items" label next to the glyph. */
  showEmptyLabel?: boolean
  className?: string
  testId?: string
}

function MosaicPicture({ item, hash }: MosaicThumbnail) {
  const src = useItemFileSrc(item, hash)
  return src ? <img src={src} alt="" loading="lazy" /> : null
}

/** The Shop's collection mosaic, with the collection's own states: loading, and "No items" while it is `empty`. */
export function ThumbnailMosaic({
  thumbnails,
  loading = false,
  empty = false,
  showEmptyLabel = true,
  className,
  testId = 'thumbnail-mosaic'
}: Props) {
  const { t } = useTranslation()
  return (
    <div className={cx(styles.cover, className)} data-testid={testId}>
      {loading ? (
        <Skeleton className={styles.loading} data-testid={`${testId}-loading`} aria-hidden />
      ) : empty ? (
        <div className={cx(textClasses.labelXsCaps, styles.empty)} data-testid={`${testId}-empty`}>
          <SparklesIcon />
          {showEmptyLabel && t('thumbnail_mosaic.no_items')}
        </div>
      ) : thumbnails.length > 0 ? (
        <ShopCollectionMosaic
          appearance="glow"
          cells={thumbnails.map((thumbnail, index) => ({
            id: `${index}-${thumbnail.hash}`,
            rarity: thumbnail.rarity,
            picture: <MosaicPicture {...thumbnail} />
          }))}
        />
      ) : null}
    </div>
  )
}
