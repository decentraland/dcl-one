import styles from './RequiredPermissionsView.module.css'

type Props = {
  title: string
  docsHref: string
  docsLabel: string
  emptyLabel: string
  permissions: readonly { id: string; label: string }[]
  testId: string
}

export function RequiredPermissionsView({
  title,
  docsHref,
  docsLabel,
  emptyLabel,
  permissions,
  testId
}: Props) {
  return (
    <div className={styles.wrap} data-testid={testId}>
      <span className={styles.title}>
        {title}
        <a className={styles.docsLink} href={docsHref} target="_blank" rel="noreferrer">
          {docsLabel}
        </a>
      </span>
      {permissions.length === 0 ? (
        <span>{emptyLabel}</span>
      ) : (
        <ul className={styles.list}>
          {permissions.map(({ id, label }) => (
            <li className={styles.chip} key={id} data-testid={`${testId}-${id}`}>
              {label}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
