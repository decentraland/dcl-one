
import { KeyCap } from '@dcl/one-ui'
import { dismissToast, showToast } from '../../design'
import styles from './hideUiToast.module.css'

export type UiHidden = 'none' | 'explorer' | 'all'

const TOAST_KEY = 'hide-ui'

export function showHideUiToast(hidden: UiHidden, key: string): void {
  if (hidden === 'none') {
    dismissToast(TOAST_KEY)
    return
  }
  showToast(
    <span className={styles.line}>
      Press <KeyCap label={key} /> {hidden === 'explorer' ? 'to hide the scene UI.' : 'to show the UI again.'}
    </span>,
    { key: TOAST_KEY }
  )
}
