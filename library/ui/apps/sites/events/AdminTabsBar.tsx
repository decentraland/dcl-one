import ChromeLink from '../../../components/AppChrome/ChromeLink'
import { chromeLinkClick, useChromeNav } from '../../../components/AppChrome/chrome-nav'
import { Button } from '../../../components/Button/Button'
import { adminCopy } from './admin-copy'
import styles from './AdminTabsBar.module.css'

export type AdminTab = 'events' | 'pending' | 'users'

export const ADMIN_ROUTES = {
  events: '/events',
  pending: '/events/admin/pending-events',
  users: '/events/admin/users',
  create: '/events/new-event'
} as const

export type AdminTabsBarProps = {
  active?: AdminTab
  showPending: boolean
  showUsers: boolean
}

export function AdminTabsBar({ active, showPending, showUsers }: AdminTabsBarProps) {
  const { navigate } = useChromeNav()
  const tabs = [
    { id: 'events' as const, label: adminCopy.tabs.events, href: ADMIN_ROUTES.events },
    ...(showPending
      ? [{ id: 'pending' as const, label: adminCopy.tabs.pending, href: ADMIN_ROUTES.pending }]
      : []),
    ...(showUsers
      ? [{ id: 'users' as const, label: adminCopy.tabs.users, href: ADMIN_ROUTES.users }]
      : [])
  ]
  return (
    <nav className={styles.root} aria-label={adminCopy.navigation}>
      <ul className={styles.tabs}>
        {tabs.map((tab) => (
          <li key={tab.id}>
            <ChromeLink
              className={styles.tab}
              href={tab.href}
              aria-current={tab.id === active ? 'page' : undefined}
            >
              {tab.label}
            </ChromeLink>
          </li>
        ))}
      </ul>
      <Button
        className={styles.create}
        variant="tertiary"
        size="md"
        href={ADMIN_ROUTES.create}
        onClick={(event) => chromeLinkClick(event, ADMIN_ROUTES.create, navigate)}
      >
        {adminCopy.createEvent}
      </Button>
    </nav>
  )
}
