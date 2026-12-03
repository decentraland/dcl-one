import type { ReactNode } from 'react'
import styles from './FindingsViews.module.css'

type Finding = {
  rule: string
  severity: string
  severityLabel: string
  bodyShapes: string
  where?: string | null
  message: string
  measured?: string
  limit?: string
  fix?: string | null
  docs?: string
}

type FindingsProps = {
  rows: readonly Finding[]
  fixLabel: string
  docsLabel: string
  openDocs: (href: string) => void
  testId: string
}

export function FindingsView({ rows, fixLabel, docsLabel, openDocs, testId }: FindingsProps) {
  if (rows.length === 0) return null
  return (
    <ul className={styles.list} data-testid={testId}>
      {rows.map(
        (
          { rule, severity, severityLabel, bodyShapes, where, message, measured, limit, fix, docs },
          index
        ) => (
          <li
            className={styles.finding}
            key={`${rule}-${index}`}
            data-severity={severity}
            data-testid={`${testId}-finding`}
          >
            <div className={styles.head}>
              <span className={styles.severity} data-severity={severity}>
                {severityLabel}
              </span>
              <span className={styles.rule}>{rule}</span>
              {bodyShapes && (
                <span className={styles.bodyShapes} data-testid={`${testId}-body-shapes`}>
                  {bodyShapes}
                </span>
              )}
              {where && <span className={styles.where}>{where}</span>}
            </div>
            <p className={styles.message}>{message}</p>
            {(measured !== undefined || limit !== undefined) && (
              <p className={styles.meta}>
                {measured !== undefined && <span>{measured}</span>}
                {limit !== undefined && <span>{limit}</span>}
              </p>
            )}
            {fix && (
              <p className={styles.fix}>
                <strong>{fixLabel}:</strong> {fix}
              </p>
            )}
            {docs && (
              <a
                className={styles.docsLink}
                href={docs}
                onClick={(event) => {
                  event.preventDefault()
                  openDocs(docs)
                }}
              >
                {docsLabel}
              </a>
            )}
          </li>
        )
      )}
    </ul>
  )
}

type ItemFindingsProps = {
  results: readonly {
    id: string
    name: string
    image?: (className?: string) => ReactNode
    status?: { passed: boolean | null; label: string }
    error?: string
    findings: ReactNode
    visualSummary?: string | null
  }[]
  visualSummaryLabel: string
  testId: string
}

export function ItemFindingsView({ results, visualSummaryLabel, testId }: ItemFindingsProps) {
  return (
    <div className={styles.groups} data-testid={testId}>
      {results.map(({ id, name, image, status, error, findings, visualSummary }) => (
        <section
          className={styles.itemGroup}
          key={id}
          data-testid={`${testId}-item`}
          data-item-id={id}
        >
          <header className={styles.itemHead}>
            {image?.(styles.itemThumb)}
            <span>{name}</span>
            {status && (
              <span className={styles.itemStatus} data-passed={String(status.passed)}>
                {status.label}
              </span>
            )}
          </header>
          {error && (
            <p className={styles.itemError} data-testid={`${testId}-item-error`}>
              {error}
            </p>
          )}
          {findings}
          {visualSummary && (
            <p className={styles.summary} data-testid={`${testId}-visual-summary`}>
              <strong>{visualSummaryLabel}:</strong> {visualSummary}
            </p>
          )}
        </section>
      ))}
    </div>
  )
}
