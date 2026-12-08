import styles from './LogoPattern.module.css'

export function LogoPattern(): React.JSX.Element {
  return (
    <div className={styles.pattern} aria-hidden="true">
      <div className={styles.patternX}>
        <div className={styles.patternY} />
      </div>
    </div>
  )
}
