import { useState, type ReactNode } from 'react'
import { ExpandMoreIcon as ChevronIcon } from '../Icons'
import { Tooltip } from '../Tooltip'
import styles from './ItemEditorPage.module.css'

type Props = {
  title: string
  children: ReactNode
  defaultOpen?: boolean
  icon?: ReactNode
  iconOnly?: boolean
  adornment?: ReactNode
  testId: string
}

export function EditorSection({
  title,
  children,
  defaultOpen = true,
  icon,
  iconOnly = false,
  adornment,
  testId
}: Props) {
  const [isOpen, setOpen] = useState(defaultOpen)
  const header = (
    <button
      className={styles.sectionHeader}
      type="button"
      aria-expanded={isOpen}
      aria-label={iconOnly ? title : undefined}
      data-icon-only={iconOnly || undefined}
      data-testid={`${testId}-toggle`}
      onClick={() => setOpen(open => !open)}
    >
      {icon && (
        <span className={styles.sectionIcon} aria-hidden>
          {icon}
        </span>
      )}
      {!iconOnly && <span className={styles.sectionTitle}>{title}</span>}
      {!iconOnly && adornment}
      {!iconOnly && <ChevronIcon data-chevron fontSize="small" />}
    </button>
  )
  return (
    <section className={styles.section} data-testid={testId} data-open={isOpen || undefined}>
      {iconOnly ? (
        <Tooltip content={title} placement="right" asChild testId={`${testId}-tooltip`}>
          {header}
        </Tooltip>
      ) : (
        header
      )}
      {isOpen && (
        <div className={styles.sectionBody} data-testid={`${testId}-body`}>
          {children}
        </div>
      )}
    </section>
  )
}
