import styles from './MapPanel.module.css'
import { EmptyState } from '@dcl/one-ui'

/** In place of a list whose read failed, which is not known to be empty. */
export function FailedList({ what, onRetry }: { what: 'results' | 'events' | 'photos'; onRetry: () => void }): React.JSX.Element {
  return (
    <EmptyState
      className={styles.failed}
      role="status"
      variant="inline"
      tone="error"
      title={<span className={styles.failedText}>{`Couldn't load the ${what}`}</span>}
      subtitle={<span className={styles.failedText}>Please try again in a moment.</span>}
      actions={[{ label: 'Retry', onClick: onRetry }]}
    />
  )
}
