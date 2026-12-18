import { useId, type ComponentType, type MouseEvent, type ReactNode } from 'react'
import { Tabs, TabsBar, type TabsLinkProps } from '../../../index'
import { GeneralLogout, GeneralRightArrow } from '../../../foundations/icons'
import styles from './ProfileFrame.module.css'

export type ProfileShellTab = { id: string; label: string; href: string }

/**
 * Below 768px the tab bar gives way to the design's menu: the header and one row per section, each
 * section opening on a screen of its own under a row that leads back to the menu.
 */
export type ProfileMobileNav = {
  view: 'menu' | 'section'
  /** One row per tab, in the tabs' order; `href` is where the row leads on a narrow screen. */
  items: (ProfileShellTab & { icon: ReactNode })[]
  /** The open section's name, on the row that leads back. */
  title: string
  menuHref: string
  onMenu: () => void
  /** Above the header: the way out of the profile. */
  lead?: ReactNode
  /** Under the rows, at the foot of the menu. */
  footer?: ReactNode
}

/** A modifier or middle click opens a new browser tab; this page's tab does not change. */
function isPlainClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
}

/**
 * A menu row that acts instead of opening a section: Back, with the chevron, above the header, and
 * Logout, with its icon under a rule, at the menu's foot.
 */
export function ProfileMenuAction({
  label,
  icon,
  divided,
  onClick
}: {
  label: string
  icon?: 'logout'
  divided?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className={`${styles.menuRow} ${styles.menuAction}${divided ? ` ${styles.divided}` : ''}`}
      onClick={onClick}
    >
      {icon === 'logout' ? (
        <span className={styles.menuIcon} aria-hidden="true">
          <GeneralLogout size={20} />
        </span>
      ) : null}
      <span className={styles.menuLabel}>{label}</span>
      {icon ? null : <GeneralRightArrow size={20} aria-hidden="true" />}
    </button>
  )
}

type ProfileFrameProps = {
  header: ReactNode
  tabs: ProfileShellTab[]
  active: string
  onTab: (id: string) => void
  linkComponent: ComponentType<TabsLinkProps>
  inDialog?: boolean
  mobile: ProfileMobileNav
  aside?: ReactNode
  children: ReactNode
}

export function ProfileFrame({
  header,
  tabs,
  active,
  onTab,
  linkComponent,
  inDialog,
  mobile,
  aside,
  children
}: ProfileFrameProps) {
  const Link = linkComponent
  const ids = useId()
  const tabId = (id: string) => `${ids}-tab-${id}`
  const panelId = `${ids}-panel`

  return (
    <div className={styles.root} data-dialog={inDialog || undefined} data-mobile-view={mobile.view}>
      <div className={styles.content}>
        <div className={styles.head}>
          {mobile.lead}
          {header}
        </div>
        <TabsBar
          label="Profile sections"
          variant="compact"
          indicator="slide"
          className={styles.tabs}
        >
          {tabs.map((tab) => (
            <Tabs
              key={tab.id}
              id={tabId(tab.id)}
              label={tab.label}
              href={tab.href}
              linkComponent={linkComponent}
              selected={tab.id === active}
              aria-controls={tab.id === active ? panelId : undefined}
              onClick={(event) => {
                if (!isPlainClick(event)) return
                if (inDialog) event.preventDefault()
                onTab(tab.id)
              }}
            />
          ))}
        </TabsBar>
        <nav aria-label="Profile menu" className={styles.menu}>
          <ul className={styles.menuList}>
            {mobile.items.map((item) => (
              <li key={item.id}>
                <Link
                  href={item.href}
                  className={styles.menuRow}
                  onClick={(event) => {
                    if (!isPlainClick(event)) return
                    if (inDialog) event.preventDefault()
                    onTab(item.id)
                  }}
                >
                  <span className={styles.menuIcon} aria-hidden="true">
                    {item.icon}
                  </span>
                  <span className={styles.menuLabel}>{item.label}</span>
                  <GeneralRightArrow size={20} aria-hidden="true" />
                </Link>
              </li>
            ))}
          </ul>
          {mobile.footer}
        </nav>
        <Link
          href={mobile.menuHref}
          className={`${styles.menuRow} ${styles.sectionRow}`}
          aria-label={`${mobile.title}, back to the profile menu`}
          onClick={(event) => {
            if (!isPlainClick(event)) return
            if (inDialog) event.preventDefault()
            mobile.onMenu()
          }}
        >
          <span className={styles.menuLabel}>{mobile.title}</span>
          <GeneralRightArrow size={20} aria-hidden="true" />
        </Link>
        <div
          role="tabpanel"
          id={panelId}
          aria-labelledby={tabId(active)}
          className={aside ? `${styles.body} ${styles.withAside}` : styles.body}
        >
          {aside ? <aside className={styles.aside}>{aside}</aside> : null}
          <div className={styles.main}>{children}</div>
        </div>
      </div>
    </div>
  )
}
