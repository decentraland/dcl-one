import { SparklesIcon } from '../Icons'
import { ItemFileThumbnail } from '../ItemThumbnail'
import type { Item } from '@/data/lib/creators/items'
import { useTranslation } from '@/data/lib/creators/intl'
import { ThumbnailMosaicView } from '@dcl/one-ui'

export type MosaicThumbnail = {
  item: Pick<Item, 'isPublished'>
  hash: string
  rarity?: string | null
}

type Props = {
  /** Up to four thumbnails; extra entries are ignored. */
  thumbnails: MosaicThumbnail[]
  loading?: boolean
  /** Nothing to show yet (an empty collection): a neutral wash with a "No items" label instead of the bare media field. */
  empty?: boolean
  /** False for covers too small to fit the "No items" label next to the glyph. */
  showEmptyLabel?: boolean
  className?: string
  testId?: string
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
  return (
    <ThumbnailMosaicView
      thumbnails={thumbnails.map(({ item, hash, rarity }, index) => ({
        key: `${index}-${hash}`,
        image: <ItemFileThumbnail item={item} hash={hash} rarity={rarity} testId={`${testId}-thumbnail`} />
      }))}
      emptyIcon={<SparklesIcon />}
      emptyLabel={showEmptyLabel ? t('thumbnail_mosaic.no_items') : undefined}
      loading={loading}
      empty={empty}
      className={className}
      testId={testId}
    />
  )
}
