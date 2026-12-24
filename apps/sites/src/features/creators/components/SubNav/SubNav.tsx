import { lazy, Suspense, useContext, useEffect, useState } from 'react'
import { Link, useLocation } from 'react-router'
import {
  SectionSubnav,
  sectionField,
  SitesLocaleContext,
  TabsBar,
  type SitesLocale,
  type TabsBarLinkProps
} from '@dcl/one-ui'
import { afterLoadIdle } from '@/data/lib/creators/idle'
import '../../styles/tokens.css'
import styles from './SubNav.module.css'

// The Curation tab needs the visitor's session and the committee list. It loads once the page is idle, so the
// tabs themselves cost a page nothing and are there from its first render.
// A chunk that fails to load (a flaky network, a deploy that replaced it) only leaves the tab out.
const CurationAvailability = lazy(() =>
  import('./CurationAvailability').then(
    m => ({ default: m.CurationAvailability }),
    () => ({ default: () => null })
  )
)

// Each creators page mounts its own tabs: once the first page went idle, later ones show the tab from their first render
// instead of hiding it again until the next idle callback.
let idleReached = false

const overview = { id: 'overview', href: '/create' } as const
const collections = { id: 'collections', href: '/create/collections' } as const
const curation = { id: 'curation', href: '/create/curation' } as const
const landWorld = { id: 'land-world', href: '/download/creator-hub' } as const
const publicTabs = [overview, collections, landWorld]
const curatorTabs = [overview, collections, curation, landWorld]

type Tab = (typeof curatorTabs)[number]

// Not in the pages' message files: the server renders the tabs, and pages that never load those files show them too.
const copy: Record<SitesLocale, { label: string; tabs: Record<Tab['id'], string> }> = {
  en: {
    label: 'Creator Hub sections',
    tabs: { overview: 'Overview', collections: 'Collections', curation: 'Curation', 'land-world': 'Land/World' }
  },
  es: {
    label: 'Secciones de Creator Hub',
    tabs: { overview: 'Resumen', collections: 'Colecciones', curation: 'Curaduría', 'land-world': 'Land/World' }
  },
  fr: {
    label: 'Sections du Creator Hub',
    tabs: { overview: 'Aperçu', collections: 'Collections', curation: 'Curation', 'land-world': 'Land/World' }
  },
  zh: {
    label: '创作者中心栏目',
    tabs: { overview: '概览', collections: '系列', curation: '审核', 'land-world': 'Land/World' }
  },
  ko: {
    label: '크리에이터 허브 섹션',
    tabs: { overview: '개요', collections: '컬렉션', curation: '큐레이션', 'land-world': 'Land/World' }
  },
  ja: {
    label: 'クリエイターハブのセクション',
    tabs: { overview: '概要', collections: 'コレクション', curation: 'キュレーション', 'land-world': 'Land/World' }
  }
}

function RouteLink({ href, ...props }: TabsBarLinkProps) {
  return <Link to={href} {...props} />
}

type Props = {
  /** On a page whose top bar overlays its content (the landing): the tabs take their place under it, and the violet field fills only the room of the two bars. */
  landing?: boolean
}

/** The Create section's tabs: its own pages, and the ones Sites serves beside them. */
export function SubNav({ landing = false }: Props) {
  const { pathname } = useLocation()
  const [isCurator, setIsCurator] = useState(false)
  const { label, tabs: labels } = copy[useContext(SitesLocaleContext)?.locale ?? 'en']
  const items = (isCurator ? curatorTabs : publicTabs).map(tab => ({ ...tab, label: labels[tab.id] }))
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
        label={label}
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
