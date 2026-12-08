import type { CSSProperties } from 'react'
import type { BlogImage } from './blogModel'
import styles from './BlogCover.module.css'

export type BlogCoverProps = {
  className?: string
  image: BlogImage | null
  gradient?: boolean
  hue: number
  priority?: boolean
  decorative?: boolean
}

export function BlogCover({
  className,
  image,
  hue,
  gradient,
  priority,
  decorative
}: BlogCoverProps) {
  const alt = decorative || !image ? '' : image.alt
  return (
    <div
      className={[styles.cover, gradient && styles.gradient, className].filter(Boolean).join(' ')}
      style={{ '--blog-hue': hue } as CSSProperties}
      aria-hidden={alt ? undefined : true}
    >
      {image ? (
        <img
          className={styles.img}
          src={image.url}
          alt={alt}
          width={image.width || undefined}
          height={image.height || undefined}
          loading={priority ? 'eager' : 'lazy'}
          decoding="async"
        />
      ) : null}
    </div>
  )
}
