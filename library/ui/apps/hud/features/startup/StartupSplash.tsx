import { publicUrl } from '@hud-host'
import styles from './StartupSplash.module.css'

export function StartupSplash(): React.JSX.Element {
  return (
    <div className={styles.root} role="status" aria-label="Loading">
      <img className={styles.logo} src={publicUrl('assets/splash-logo.webp')} alt="" draggable={false} />
    </div>
  )
}
