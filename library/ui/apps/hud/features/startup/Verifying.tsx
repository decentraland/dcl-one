import { Button, Spinner } from '@dcl/one-ui'
import styles from './Verifying.module.css'

export function Verifying({ onCancel }: { onCancel?: () => void }): React.JSX.Element {
  return (
    <div className={styles.frame}>
      <div className={styles.spinner}>
        <Spinner size={70} variant="chase" />
      </div>
      <p className={styles.text}>Verifying your account...</p>
      {onCancel != null && (
        <Button appearance="hud" size="bare" variant="clear" className={styles.cancel} onClick={onCancel}>
          Cancel
        </Button>
      )}
    </div>
  )
}
