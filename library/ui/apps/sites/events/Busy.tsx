import { Spinner } from '../../../components/Spinner/Spinner'
import styles from './Busy.module.css'

type BusyLayout = 'inline' | 'page'

function Busy({ layout = 'inline', children }: { layout?: BusyLayout; children: string }) {
  return (
    <p className={styles.busy} data-layout={layout} role="status">
      <Spinner variant="light" label={children} />
      <span>{children}</span>
    </p>
  )
}

export { Busy, type BusyLayout }
