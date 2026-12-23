import {
  useEffect,
  useId,
  useRef,
  type ComponentType,
  type MouseEvent,
  type ReactNode
} from 'react'
import { Tabs, TabsBar, type TabsLinkProps } from '../../../index'
import { GeneralLogout, GeneralRightArrow } from '../../../foundations/icons'
import styles from './ProfileFrame.module.css'
import { revealTab } from './reveal-tab'
import { useProfileCopy } from './profile-copy'

/** `menuLabel`, when given, names the tab's row in the phone menu in place of `label`. */
export type ProfileShellTab = { id: string; label: string; href: string; menuLabel?: string }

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
  /** Under the rows, at the foot of the menu. */
  footer?: ReactNode
}

/** A modifier or middle click opens a new browser tab; this page's tab does not change. */
function isPlainClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
}

/** A menu row that acts instead of opening a section: Logout, with its icon under a rule, at the menu's foot. */
export function ProfileMenuAction({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className={`${styles.menuRow} ${styles.menuAction}`} onClick={onClick}>
      <span className={styles.menuIcon} aria-hidden="true">
        <GeneralLogout size={20} />
      </span>
      <span className={styles.menuLabel}>{label}</span>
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
  const copy = useProfileCopy()
  const ids = useId()
  const tabId = (id: string) => `${ids}-tab-${id}`
  // Between a phone and a desktop the owner's six tabs are wider than the bar, which then scrolls sideways
  // and opens at its start, where a late tab is out of sight.
  const activeTabId = tabId(active)
  const first = tabs[0]?.id === active
  useEffect(() => {
    const reveal = () => {
      const tab = document.getElementById(activeTabId)
      // The first tab goes back to the bar's own start, past the gutter a revealed tab gets.
      const bar = tab?.closest<HTMLElement>('[role="tablist"]')
      if (first && bar) bar.scrollLeft = 0
      else revealTab(tab)
    }
    reveal()
    // A resized window can put the tab out of sight again.
    window.addEventListener('resize', reveal)
    return () => window.removeEventListener('resize', reveal)
  }, [activeTabId, first])
  // On a phone the row that was pressed leaves the screen with its view, and the focus would fall to the page.
  // It goes to the row that leads back, or, back on the menu, to the row of the section just left.
  const frame = useRef<HTMLDivElement>(null)
  const lastView = useRef(mobile.view)
  // Only a press of a menu row or the back row moves the focus: a view the page settles on by itself (the
  // fragment read after hydration) leaves it where it is.
  const pressed = useRef(false)
  /** A plain click on a tab, menu row or back row: a dialog swaps views in place instead of following the link. */
  const follow = (event: MouseEvent<HTMLAnchorElement>, run: () => void) => {
    if (!isPlainClick(event)) return
    if (inDialog) event.preventDefault()
    run()
  }
  const press = (event: MouseEvent<HTMLAnchorElement>, run: () => void) =>
    follow(event, () => {
      pressed.current = true
      run()
    })
  // On the page the menu shares Overview's URL, so `active` is Overview again by the time the menu is back.
  const lastSection = useRef(active)
  useEffect(() => {
    if (mobile.view === 'section') lastSection.current = active
    if (lastView.current === mobile.view) return
    lastView.current = mobile.view
    if (!pressed.current) return
    pressed.current = false
    const focused = document.activeElement
    if (
      focused instanceof HTMLElement &&
      focused !== document.body &&
      focused.getClientRects().length > 0
    )
      return
    frame.current
      ?.querySelector<HTMLElement>(
        mobile.view === 'section'
          ? ':scope > div > [data-section-row]'
          : `:scope > div > nav [data-menu-row="${lastSection.current}"]`
      )
      ?.focus()
  }, [mobile.view, active])
  const panelId = `${ids}-panel`

  return (
    <div
      ref={frame}
      className={styles.root}
      data-dialog={inDialog || undefined}
      data-mobile-view={mobile.view}
    >
      <div className={styles.content}>
        <div className={styles.head}>{header}</div>
        {/* `compact` is the underline bar with no fill, over the profile gradient; the tabs keep their 64px underline look. */}
        <TabsBar
          label={copy.sectionsLabel}
          variant="compact"
          indicator="slide"
          scrollable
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
              onClick={(event) => follow(event, () => onTab(tab.id))}
            />
          ))}
        </TabsBar>
        <nav aria-label={copy.menuLabel} className={styles.menu}>
          <ul className={styles.menuList}>
            {mobile.items.map((item) => (
              <li key={item.id}>
                <Link
                  href={item.href}
                  data-menu-row={item.id}
                  className={styles.menuRow}
                  onClick={(event) => press(event, () => onTab(item.id))}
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
          data-section-row=""
          className={`${styles.menuRow} ${styles.sectionRow}`}
          aria-label={copy.backToMenu(mobile.title)}
          onClick={(event) => press(event, mobile.onMenu)}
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
