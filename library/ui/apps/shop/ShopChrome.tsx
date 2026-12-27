import { useEffect, useRef, type ComponentType, type ReactNode } from 'react'
import { TabsBar, type TabsBarItem, type TabsBarLinkProps } from '../../components/TabsBar/TabsBar'
import ChromeBody from '../../components/AppChrome/ChromeBody'
import SiteLayout from '../../components/AppChrome/SiteLayout'
import SectionSubnav from '../../components/AppChrome/SectionSubnav'

export type ShopSection =
  | 'overview'
  | 'event'
  | 'collectibles'
  | 'names'
  | 'lands'
  | 'my-items'
  | 'my-store'
  | 'activity'
export type ShopNavSet = 'shop' | 'marketplace'
export type ShopNavTab = TabsBarItem & { id: ShopSection }

type ShopChromeProps = {
  topbar?: ReactNode
  tools: ReactNode
  footer?: ReactNode
  children?: ReactNode
}

export default function ShopChrome({ topbar, tools, footer, children }: ShopChromeProps) {
  return (
    <SiteLayout className="ui2" navigation={topbar}>
      <ChromeBody className="shop-chrome" ariaLabel="Shop" tools={tools} footer={footer}>
        {children}
      </ChromeBody>
    </SiteLayout>
  )
}

type ShopNavigationProps = {
  tabs: ShopNavTab[]
  active?: ShopSection
  iap: boolean
  set: ShopNavSet
  label: string
  Link: ComponentType<TabsBarLinkProps>
  search: ReactNode
  children?: ReactNode
}

export function ShopNavigation({
  tabs,
  active,
  iap,
  set,
  label,
  Link,
  search,
  children
}: ShopNavigationProps) {
  const first = useRef<HTMLDivElement>(null)
  // What stays pinned under the bar (ShopBrowseLayout's filters) reads its height: what it holds decides its rows.
  useEffect(() => {
    const bar = first.current?.parentElement
    const chrome = bar?.closest<HTMLElement>('.shop-chrome')
    if (!bar || !chrome || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => chrome.style.setProperty('--shop-tools-h', `${bar.offsetHeight}px`))
    observer.observe(bar)
    return () => {
      observer.disconnect()
      chrome.style.removeProperty('--shop-tools-h')
    }
  }, [])
  return (
    <SectionSubnav
      className="shop-subnav"
      washed={set === 'shop'}
      data-testid="subnav"
      data-iap={iap || undefined}
      data-set={set}
    >
      <div ref={first} className="shop-subnav__tabs" data-testid="subnav-tabs">
        <TabsBar
          mode="navigation"
          page="shop"
          layout="links"
          label={label}
          items={tabs}
          activeId={active ?? null}
          LinkComponent={Link}
        />
      </div>
      <hr className="shop-subnav__divider" aria-hidden="true" />
      <div className="shop-subnav__tools">
        {search}
        {children}
      </div>
    </SectionSubnav>
  )
}
