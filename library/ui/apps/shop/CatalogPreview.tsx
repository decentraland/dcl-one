import { useState, type ReactNode } from 'react'
import { Alert } from '../../components/Alert/Alert'
import { Button } from '../../components/Button/Button'
import { SearchBar } from '../../components/SearchBar/SearchBar'
import { ShopCardSkeleton } from '../../components/ShopCard/ShopCard'
import { EmptyState } from '../../components/EmptyState/EmptyState'
import { GeneralSearch } from '../../foundations/icons/general'
import styles from './CatalogPreview.module.css'

export function CatalogPreviewSearch({
  className,
  query,
  label,
  onSearch
}: {
  className?: string
  query: string
  label: string
  onSearch: (query: string) => void
}) {
  const [value, setValue] = useState(query)
  return (
    <form
      className={className}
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
      <Alert
        className={styles.notice}
        tone="info"
        control={
          <Button variant="outline" size="sm" href={localHref}>
            Back to local Shop
          </Button>
        }
      >
        <strong>decentraland.org</strong> · Read-only preview
      </Alert>
      <noscript>Enable JavaScript to load listings from decentraland.org.</noscript>
      {back}
      {title && (
        <div className={styles.filters}>
          <h1 className={styles.title}>{title}</h1>
          {filters}
        </div>
      )}
      {partial && (
        <Alert tone="warning" className={styles.notice}>
          Some listings are unavailable in this preview.
        </Alert>
      )}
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
        <h1 className={styles.title}>{name}</h1>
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
