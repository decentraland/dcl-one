import { lazy, Suspense, useEffect, useState } from 'react'
import { Link, useLocation } from 'react-router'
import { SectionSubnav, sectionField, TabsBar, type TabsBarItem, type TabsBarLinkProps } from '@dcl/one-ui'
import { afterLoadIdle } from '@/data/lib/creators/idle'
import '../../styles/tokens.css'
import styles from './SubNav.module.css'

// The Curation tab needs the session and the committee list; it loads once the page is idle.
// A chunk that fails to load only leaves the tab out.
const CurationAvailability = lazy(() =>
  import('./CurationAvailability').then(
    m => ({ default: m.CurationAvailability }),
    () => ({ default: () => null })
  )
)

let idleReached = false

const overview = { id: 'overview', href: '/create', label: 'Overview' }
const collections = { id: 'collections', href: '/create/collections', label: 'Collections' }
const curation = { id: 'curation', href: '/create/curation', label: 'Curation' }
const landWorld = { id: 'land-world', href: '/download/creator-hub', label: 'Land/World' }
const publicTabs: readonly TabsBarItem[] = [overview, collections, landWorld]
const curatorTabs: readonly TabsBarItem[] = [overview, collections, curation, landWorld]

function RouteLink({ href, ...props }: TabsBarLinkProps) {
  return <Link to={href} {...props} />
}

type Props = {
  /** On a page whose top bar overlays its content (the landing): the tabs take their place under it, and the violet field fills only the room of the two bars. */
  landing?: boolean
}

export function SubNav({ landing = false }: Props) {
  const { pathname } = useLocation()
  const [isCurator, setIsCurator] = useState(false)
  const items = isCurator ? curatorTabs : publicTabs
  const activeId = items.find(({ href }) =>
    pathname === href || (href !== overview.href && pathname.startsWith(`${href}/`))
  )?.id ?? null

  const [idle, setIdle] = useState(idleReached)
  useEffect(() => {
    if (idleReached) return
    return afterLoadIdle(() => {
      idleReached = true
      setIdle(true)
    })
  }, [])

  const tabs = (
    <SectionSubnav className={styles.subnav} pageField={!landing} data-testid="subnav">
      {idle && (
        <Suspense fallback={null}>
          <CurationAvailability onChange={setIsCurator} />
        </Suspense>
      )}
      <TabsBar
        mode="navigation"
        page="create"
        label="Creator Hub sections"
        items={items}
        activeId={activeId}
        LinkComponent={RouteLink}
      />
    </SectionSubnav>
  )

  if (!landing) return tabs
  return (
    <>
      <div className={`${styles.field} ${sectionField}`} aria-hidden />
      <div className={styles.topBarSpace} aria-hidden />
      {tabs}
      <div className={styles.heroOffset} aria-hidden />
    </>
  )
}
