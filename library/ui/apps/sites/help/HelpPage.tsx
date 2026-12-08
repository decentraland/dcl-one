import { useId, type ReactNode } from 'react'
import { HelpTabs, type HelpTab } from './HelpTabs'
import styles from './HelpPage.module.css'

type HelpPageProps<Id extends string = string> = {
  title: string
  description: string
  tabs: readonly HelpTab<Id>[]
  activeTab: Id
  onTabChange: (id: Id) => void
  status: ReactNode
  children: ReactNode
  banner?: ReactNode
}

function HelpPage<Id extends string>({
  title,
  description,
  tabs,
  activeTab,
  onTabChange,
  status,
  children,
  banner
}: HelpPageProps<Id>) {
  const prefix = useId()
  const tabId = (id: Id) => `${prefix}-tab-${id}`
  const panelId = `${prefix}-panel`

  return (
    <main className={styles.root}>
      <div className={styles.layout}>
        <h1 className={styles.title}>{title}</h1>
        <div className={styles.status}>{status}</div>
        <p className={styles.description}>{description}</p>
        <div className={styles.tabs}>
          <HelpTabs
            tabs={tabs}
            active={activeTab}
            onChange={onTabChange}
            label={title}
            tabId={tabId}
            panelId={panelId}
          />
        </div>
        <div
          className={styles.panel}
          id={panelId}
          role="tabpanel"
          aria-labelledby={tabId(activeTab)}
        >
          {children}
        </div>
      </div>
      {banner}
    </main>
  )
}

export { HelpPage }
export type { HelpPageProps }
