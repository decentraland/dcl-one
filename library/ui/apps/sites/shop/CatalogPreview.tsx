import { useState, type ReactNode } from 'react'
import { Button } from '../../../components/Button/Button'
import { SearchBar } from '../../../components/SearchBar/SearchBar'
import { ShopCardSkeleton } from '../../../components/ShopCard/ShopCard'
import { EmptyState } from '../../../components/EmptyState/EmptyState'
import { GeneralImage, GeneralSearch } from '../../../foundations/icons/general'
import styles from './CatalogPreview.module.css'

export function CatalogPreviewSearch({
  query,
  label,
  onSearch
}: {
  query: string
  label: string
  onSearch: (query: string) => void
}) {
  const [value, setValue] = useState(query)
  return (
    <form
      className="shop-search"
      role="search"
      onSubmit={(event) => {
        event.preventDefault()
        onSearch(value.trim())
      }}
    >
      <SearchBar
        appearance="semiTransparent"
        viewport="responsive"
        label={label}
        placeholder={label}
        leading={<GeneralSearch aria-hidden size={20} />}
        value={value}
        maxLength={100}
        onValueChange={setValue}
        onClear={() => {
          setValue('')
          if (query) onSearch('')
        }}
      />
    </form>
  )
}

export function CatalogPreview({
  localHref,
  title,
  filters,
  back,
  partial,
  children
}: {
  localHref: string
  title?: string
  filters?: ReactNode
  back?: ReactNode
  partial?: boolean
  children: ReactNode
}) {
  return (
    <section className={styles.page} aria-label="Catalog preview">
      <div className={styles.notice}>
        <div>
          <strong>decentraland.org</strong> · Read-only preview
        </div>
        <Button variant="outline" size="sm" href={localHref}>
          Back to local Shop
        </Button>
      </div>
      <noscript>Enable JavaScript to load listings from decentraland.org.</noscript>
      {back}
      {title && (
        <div className={styles.filters}>
          <h1>{title}</h1>
          {filters}
        </div>
      )}
      {partial && <p className={styles.note}>Some listings are unavailable in this preview.</p>}
      {children}
    </section>
  )
}

export function CatalogPreviewGrid({ children }: { children?: ReactNode }) {
  return (
    <div className={styles.grid} aria-busy={!children} aria-label="Listings">
      {children ??
        Array.from({ length: 10 }, (_, i) => <ShopCardSkeleton key={i} variant="catalogue" />)}
    </div>
  )
}

export function CatalogPreviewImage({ src, name }: { src?: string; name: string }) {
  const [failed, setFailed] = useState(false)
  return src && !failed ? (
    <img
      className={styles.image}
      loading="lazy"
      src={src}
      alt={name}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  ) : (
    <span className={styles.placeholder}>
      <GeneralImage aria-hidden size={32} />
      Image unavailable
    </span>
  )
}

export function CatalogPreviewDetail({
  name,
  subtitle,
  description,
  media,
  price,
  facts
}: {
  name: string
  subtitle: string
  description?: string
  media: ReactNode
  price: ReactNode
  facts: [string, string | number][]
}) {
  return (
    <article className={styles.detail}>
      <div className={styles.media}>{media}</div>
      <div>
        <span className={styles.subtitle}>{subtitle}</span>
        <h1>{name}</h1>
        <div className={styles.price}>{price}</div>
        {description && <p className={styles.description}>{description}</p>}
        <dl className={styles.facts}>
          {facts.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      </div>
    </article>
  )
}

export function CatalogPreviewStatus({
  message,
  retry,
  children
}: {
  message: string
  retry?: () => void
  children?: ReactNode
}) {
  return (
    <EmptyState
      appearance="shop"
      role="status"
      title={message}
      titleAs="h2"
      actions={
        retry || children ? (
          <>
            {retry && (
              <Button onClick={retry} variant="secondary">
                Try again
              </Button>
            )}
            {children}
          </>
        ) : undefined
      }
    />
  )
}

export function CatalogPreviewPaging({
  page,
  previous,
  next
}: {
  page: number
  previous?: () => void
  next?: () => void
}) {
  return (
    <nav aria-label="Catalog pages" className={styles.paging}>
      <Button size="sm" variant="secondary" disabled={!previous} onClick={previous}>
        Previous
      </Button>
      <span>Page {page}</span>
      <Button size="sm" variant="secondary" disabled={!next} onClick={next}>
        Next
      </Button>
    </nav>
  )
}
