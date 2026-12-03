import type { ReactNode } from 'react'
import styles from './ThumbnailMosaicView.module.css'

type Props = {
  thumbnails: readonly { key: string; image: ReactNode }[]
  emptyIcon?: ReactNode
  emptyLabel?: string
  loading: boolean
  empty: boolean
  className?: string
  testId: string
}

export function ThumbnailMosaicView({
  thumbnails,
  emptyIcon,
  emptyLabel,
  loading,
  empty,
  className,
  testId
}: Props) {
  const cells = thumbnails.slice(0, 4)
  const isEmpty = empty && !loading
  return (
    <div
      className={[styles.mosaic, className].filter(Boolean).join(' ')}
      data-testid={testId}
      data-count={cells.length}
      data-empty={isEmpty || undefined}
    >
      {isEmpty ? (
        <div className={styles.empty} data-testid={`${testId}-empty`}>
          {emptyIcon}
          {emptyLabel}
        </div>
      ) : loading ? (
        <div
          className={`${styles.loading} skeleton`}
          data-testid={`${testId}-loading`}
          aria-hidden
        />
      ) : (
        cells.map(({ key, image }) => (
          <div className={styles.cell} key={key} data-testid={`${testId}-cell`}>
            {image}
          </div>
        ))
      )}
    </div>
  )
}
