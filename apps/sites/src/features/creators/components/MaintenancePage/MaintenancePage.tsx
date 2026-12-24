import { EmptyState } from '@dcl/one-ui'
import { useTranslation } from '@/data/lib/creators/intl'
import styles from './MaintenancePage.module.css'

/** Shown in place of every route while the `maintenance` flag is on. */
const MaintenancePage = () => {
  const { t } = useTranslation()
  return (
    <EmptyState
      variant="panel"
      className={styles.panel}
      data-testid="maintenance-page"
      titleAs="h2"
      title={t('maintenance_page.title')}
      subtitle={t('maintenance_page.description')}
    />
  )
}

export { MaintenancePage }
