import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import {
  Button,
  Chip,
  CountBadge,
  EmptyState,
  GeneralAdd,
  GeneralEntityList,
  GeneralGrid,
  GeneralLink,
  GeneralSearch,
  MenusEditProfile,
  Pager,
  SearchBar,
  SegmentedSwitchIcon,
  Spinner,
  textClasses,
  useMediaQuery,
  Skeleton
} from '@dcl/one-ui'
import { useTranslation } from '@/data/lib/creators/intl'
import { clearTopUpResume, parseTopUpReturn, readTopUpResume, stripTopUpReturn } from '@/data/lib/creators/creditsTopUp'
import { openExternal } from '@/data/lib/creators/navigation'
import { pageRangeLabel } from '@/data/lib/creators/pagination'
import { useWallet } from '../../store/wallet'
import { COLLECTIONS_PAGE_SIZE, useCollections, useCollectionsSummary } from '../../hooks/useCollections'
import { useSaveCollection } from '../../hooks/useCollection'
import { useRefusalText } from '../../hooks/useRefusalText'
import { CONTRACT_PARAM, useCollectionByContractLink } from '../../hooks/useCollectionByContractLink'
import { track } from '@/data/lib/creators/analytics'
import {
  CollectionSort,
  CollectionStatusFilter,
  LINKED_FILTER,
  isStatusFilterShown,
  type CollectionListFilter
} from '@/data/lib/creators/collections'
import { buildNewCollection } from '@/data/lib/creators/saveCollection'
import { boundRefusal, isRefusedRequest } from '@/data/lib/creators/builder'
import { captureError } from '@/data/lib/creators/monitoring'
import {
  LINKED_WEARABLES_DOCS_PATH,
  buildNewLinkedCollection,
  getThirdPartyId,
  type LinkedContract
} from '@/data/lib/creators/thirdParty'
import { config } from '@/data/lib/creators/config'
import { media } from '@/data/lib/creators/theme'
import { CollectionNameModal } from '../CollectionNameModal'
import { CreateLinkedCollectionModal } from './CreateLinkedCollectionModal'
import emptyCollectionsArt from '../../assets/empty-collections.png'
import { CollectionCard } from './CollectionCard'
import { CollectionListRow } from './CollectionListRow'
import { cx } from '@/data/lib/creators/cx'
import shared from '../../styles/shared.module.css'
import styles from './CollectionsPage.module.css'

const STATUS_FILTERS = [
  CollectionStatusFilter.ALL,
  CollectionStatusFilter.DRAFT,
  CollectionStatusFilter.PUBLISHED,
  CollectionStatusFilter.UNDER_REVIEW,
  CollectionStatusFilter.REJECTED
]
const SEARCH_DEBOUNCE_MS = 500
const LEARN_MORE_URL =
  'https://docs.decentraland.org/creator/wearables-and-emotes/manage-collections/creating-a-collection/'

type ViewMode = 'grid' | 'list'

function parseStatus(raw: string | null): CollectionListFilter {
  if (raw === LINKED_FILTER) return LINKED_FILTER
  return STATUS_FILTERS.includes(raw as CollectionStatusFilter)
    ? (raw as CollectionStatusFilter)
    : CollectionStatusFilter.ALL
}

const CollectionsPage = () => {
  const { t } = useTranslation()
  const refusalText = useRefusalText()
  const navigate = useNavigate()
  const { session, restored, signIn } = useWallet()
  const address = session?.address

  const [searchParams, setSearchParams] = useSearchParams()
  const page = Math.max(1, Number(searchParams.get('page')) || 1)
  const search = searchParams.get('q') ?? ''
  const status = parseStatus(searchParams.get('status'))
  const [view, setView] = useState<ViewMode>('grid')
  const isViewer = useMediaQuery(media.noActions)
  const isPhone = useMediaQuery(media.maxWidth('mobile'))
  const contractLink = useCollectionByContractLink(address)

  // Stripe returns every credits purchase to this route; the hand-off record says which collection's
  // publish wizard it belongs to. Without one there is nothing to resume, so the params are dropped.
  const topUpReturn = useMemo(() => parseTopUpReturn(searchParams), [searchParams])
  useEffect(() => {
    if (!topUpReturn) return
    const resume = readTopUpResume()
    if (resume && resume.orderId === topUpReturn.orderId) {
      const params = new URLSearchParams({ order: topUpReturn.orderId })
      if (topUpReturn.canceled) params.set('canceled', '1')
      navigate({ pathname: `/create/collections/${resume.collectionId}`, search: `?${params}` }, { replace: true })
      return
    }
    clearTopUpResume()
    setSearchParams(prev => stripTopUpReturn(prev), { replace: true })
  }, [topUpReturn, navigate, setSearchParams])

  // The box updates on every keystroke; the URL (and with it the query) lags behind.
  const [searchInput, setSearchInput] = useState(search)
  const searchTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => setSearchInput(search), [search])
  useEffect(() => () => clearTimeout(searchTimer.current), [])

  const collections = useCollections(address, {
    page,
    search,
    status,
    sort: CollectionSort.LAST_ACTIVITY_DESC,
    includeLinked: true
  })
  const summary = useCollectionsSummary(address, search)
  const counts = summary.data?.counts
  const linkedTotal = summary.data?.linkedTotal

  const [isCreateOpen, setCreateOpen] = useState(false)
  const saveCollection = useSaveCollection(address)
  // Under the Linked chip the page creates linked collections: same button, its own dialog.
  const isLinkedSection = status === LINKED_FILTER

  function closeCreateModal() {
    setCreateOpen(false)
    saveCollection.reset()
  }

  function onCreateSubmit(name: string) {
    if (!address) return
    saveCollection.mutate(buildNewCollection(name, address), {
      onSuccess: collection => navigate(`/create/collections/${collection.id}`)
    })
  }

  function onCreateLinkedSubmit(name: string, contract: LinkedContract) {
    if (!address) return
    const collection = buildNewLinkedCollection(name, address, contract)
    saveCollection.mutate(collection, {
      onSuccess: saved => {
        // Legacy event and prop names, so the funnel lines up with the old builder's.
        track('bd_linked_collection_created', {
          collection_id: saved.id,
          third_party_id: getThirdPartyId(saved),
          linked_contract_address: contract.address.toLowerCase(),
          linked_contract_network: contract.network,
          collection_name: name
        })
        navigate(`/create/collections/${saved.id}`)
      },
      onError: error => {
        if (!isRefusedRequest(error)) captureError(error, { flow: 'linked_create', network: contract.network })
      }
    })
  }

  // Filter/search/page changes all go through the URL, so back/forward and deep links just work.
  function changeParams(changes: Record<string, string | null>) {
    setSearchParams(
      prev => {
        const next = new URLSearchParams(prev)
        next.delete('page')
        for (const [key, value] of Object.entries(changes)) {
          if (value) next.set(key, value)
          else next.delete(key)
        }
        return next
      },
      { replace: true }
    )
  }

  // A chip whose last collection moved on disappears: fall back to All. While searching, the active
  // chip stays, showing (0) next to the no-results state. The Linked chip always stays: it is where
  // linked collections are created.
  const isActiveChipGone =
    !!counts &&
    !summary.isPlaceholderData &&
    !search &&
    status !== LINKED_FILTER &&
    !isStatusFilterShown(status, counts)
  // A contract link rewrites the URL itself; writing back from this render's params could revive it.
  const hasContractLink = searchParams.has(CONTRACT_PARAM)
  useEffect(() => {
    if (!isActiveChipGone || hasContractLink) return
    setSearchParams(
      prev => {
        const next = new URLSearchParams(prev)
        next.delete('status')
        next.delete('page')
        return next
      },
      { replace: true }
    )
  }, [isActiveChipGone, hasContractLink, setSearchParams])

  // The router's setter applies its updater to the params of the render it came from: the debounced search must use
  // the newest one, or it brings back a filter clicked while it waited.
  const latestChangeParams = useRef(changeParams)
  useEffect(() => {
    latestChangeParams.current = changeParams
  })

  function onSearchChange(value: string) {
    setSearchInput(value)
    if (searchTimer.current) clearTimeout(searchTimer.current)
    searchTimer.current = setTimeout(() => latestChangeParams.current({ q: value.trim() || null }), SEARCH_DEBOUNCE_MS)
  }

  function onSearchClear() {
    clearTimeout(searchTimer.current)
    setSearchInput('')
    changeParams({ q: null })
  }

  function goToPage(next: number) {
    changeParams({ page: next > 1 ? String(next) : null })
    window.scrollTo({ top: 0 })
  }

  function onNewCollection() {
    if (!session) signIn()
    else setCreateOpen(true)
  }

  const data = collections.data
  const total = data?.total ?? 0
  const pages = data?.pages ?? 0
  const shown = data?.results.length ?? 0
  const hasActiveFilters = !!search || status !== CollectionStatusFilter.ALL
  const allCount = counts
    ? counts.published + counts.draft + counts.under_review + counts.rejected + counts.disabled + (linkedTotal ?? 0)
    : 0
  // The list and the counts are separate reads that can fall on either side of an outage, so the list's own answer
  // decides what an empty page says; the counts only tell a status filter that nothing is under the others.
  const isLinkedUnavailable =
    total === 0 && !!data?.isLinkedUnavailable && (isLinkedSection || status === CollectionStatusFilter.ALL)
  const provesNothing = !data || total > 0 || !!search || isLinkedUnavailable
  const isEmpty =
    !provesNothing &&
    (status === CollectionStatusFilter.ALL || (!!counts && linkedTotal !== undefined && allCount === 0))
  const isLinkedEmpty = !provesNothing && isLinkedSection
  const noResults = !!data && total === 0 && hasActiveFilters && !isEmpty && !isLinkedEmpty
  // The previous filter's or search's empty answer says nothing about the one that is loading.
  const isStaleEmpty = collections.isPlaceholderData && total === 0
  const isLoading =
    !restored ||
    isStaleEmpty ||
    contractLink.isResolving ||
    (!!address && (collections.isLoading || (collections.isFetching && !data)))
  // Debounce window (input ahead of the URL) or a refetch with a search applied.
  const isSearching = searchInput.trim() !== search || (!!search && collections.isFetching)

  return (
    <div className={shared.page} data-testid="collections-page">
      <div className={shared.header}>
        <h1 className={shared.title}>{t('collections_page.title')}</h1>
        <div className={styles.headerActions}>
          <SearchBar
            appearance="semiTransparent"
            fieldSize="md"
            label={t('collections_page.search_placeholder')}
            placeholder={t('collections_page.search_placeholder')}
            value={searchInput}
            onValueChange={onSearchChange}
            onClear={onSearchClear}
            clearLabel={t('collections_page.clear_search')}
            className={styles.search}
            data-testid="collections-search"
            leading={
              isSearching ? (
                <Spinner variant="light" size={20} data-testid="search-spinner" />
              ) : (
                <GeneralSearch size={20} />
              )
            }
          />
          <Button
            size="md"
            viewport="responsive"
            leadingIcon={<GeneralAdd />}
            data-testid="new-collection"
            data-linked={isLinkedSection || undefined}
            onClick={onNewCollection}
          >
            {t(isLinkedSection ? 'collections_page.new_linked_collection' : 'collections_page.new_collection')}
          </Button>
        </div>
      </div>

      {!(restored && !session) && (
        <div className={styles.toolbar}>
          <div className={styles.filters} data-testid="status-filters">
            {counts &&
              STATUS_FILTERS.filter(filter => filter === status || isStatusFilterShown(filter, counts)).map(filter => {
                const isRejected = filter === CollectionStatusFilter.REJECTED
                return (
                  <Chip
                    key={filter}
                    variant="pill-text"
                    selected={status === filter}
                    data-testid={`status-filter-${filter}`}
                    label={
                      filter !== CollectionStatusFilter.ALL
                        ? t(`collections_page.filter.${filter}`, { count: counts[filter] })
                        : linkedTotal === undefined
                          ? t('collections_page.filter.all_uncounted')
                          : t('collections_page.filter.all', { count: allCount })
                    }
                    badge={isRejected ? <CountBadge count={counts.rejected} announce /> : undefined}
                    onClick={() => changeParams({ status: filter === CollectionStatusFilter.ALL ? null : filter })}
                  />
                )
              })}
            {counts && (
              <Chip
                variant="pill-text"
                selected={status === LINKED_FILTER}
                data-testid={`status-filter-${LINKED_FILTER}`}
                icon={<GeneralLink size={16} aria-hidden />}
                label={
                  linkedTotal === undefined
                    ? t('collections_page.filter.linked_uncounted')
                    : t('collections_page.filter.linked', { count: linkedTotal })
                }
                onClick={() => {
                  if (linkedTotal !== undefined) track('bd_linked_collections_filtered', { count: linkedTotal })
                  changeParams({ status: LINKED_FILTER })
                }}
              />
            )}
          </div>
          <div className={styles.viewSwitch}>
            <SegmentedSwitchIcon
              size="sm"
              device="desktop"
              aria-label={t('collections_page.view_mode')}
              value={view}
              onChange={setView}
              options={[
                { value: 'grid', label: t('collections_page.view_grid'), icon: <GeneralGrid /> },
                { value: 'list', label: t('collections_page.view_list'), icon: <GeneralEntityList /> }
              ]}
            />
          </div>
        </div>
      )}

      {restored && !session ? (
        <EmptyState
          variant="panel"
          className={styles.panel}
          data-testid="sign-in-panel"
          icon={<MenusEditProfile size={64} />}
          titleAs="h2"
          title={t('collections_page.sign_in.title')}
          subtitle={t('collections_page.sign_in.description')}
          actions={
            <Button size="md" viewport="responsive" data-testid="sign-in" onClick={() => signIn()}>
              {t('collections_page.sign_in.action')}
            </Button>
          }
        />
      ) : isLoading ? (
        <div className={styles.grid} data-testid="collections-loading" aria-hidden>
          {Array.from({ length: COLLECTIONS_PAGE_SIZE }, (_, i) => (
            <Skeleton className={styles.skeletonCard} key={i} />
          ))}
        </div>
      ) : collections.isError ? (
        <EmptyState
          variant="panel"
          className={styles.panel}
          data-testid="collections-error"
          titleAs="h2"
          title={t('collections_page.error.title')}
          subtitle={refusalText(boundRefusal(collections.error)) ?? t('collections_page.error.description')}
          actions={
            <Button variant="outline" size="md" viewport="responsive" onClick={() => void collections.refetch()}>
              {t('collections_page.error.retry')}
            </Button>
          }
        />
      ) : isLinkedUnavailable ? (
        <EmptyState
          variant="panel"
          className={styles.panel}
          data-testid="linked-collections-unavailable"
          titleAs="h2"
          title={t('collections_page.linked_unavailable.title')}
          subtitle={t('collections_page.linked_unavailable.description')}
          actions={
            <Button
              variant="outline"
              size="md"
              viewport="responsive"
              disabled={collections.isFetching}
              onClick={() => {
                void collections.refetch()
                void summary.refetch()
              }}
            >
              {t('collections_page.error.retry')}
            </Button>
          }
        />
      ) : isEmpty ? (
        <EmptyState
          variant="panel"
          className={styles.panel}
          data-testid="collections-empty"
          icon={<img src={emptyCollectionsArt} alt="" />}
          titleAs="h2"
          title={t('collections_page.empty.title')}
          subtitle={t(isViewer ? 'collections_page.empty.description_mobile' : 'collections_page.empty.description')}
          actions={
            isViewer ? undefined : (
              <>
                <Button
                  variant="outline"
                  size="md"
                  viewport="responsive"
                  href={LEARN_MORE_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {t('collections_page.empty.learn_more')}
                </Button>
                <Button
                  size="md"
                  viewport="responsive"
                  leadingIcon={<GeneralAdd />}
                  data-testid="create-first-collection"
                  onClick={onNewCollection}
                >
                  {t('collections_page.empty.create_first')}
                </Button>
              </>
            )
          }
        />
      ) : isLinkedEmpty ? (
        <EmptyState
          variant="panel"
          className={styles.panel}
          data-testid="linked-collections-empty"
          icon={<img src={emptyCollectionsArt} alt="" />}
          titleAs="h2"
          title={t('collections_page.linked_empty.title')}
          subtitle={t(
            isViewer ? 'collections_page.empty.description_mobile' : 'collections_page.linked_empty.description'
          )}
          actions={
            isViewer ? undefined : (
              <>
                <Button
                  variant="outline"
                  size="md"
                  viewport="responsive"
                  href={`${config.get('DOCS_URL')}${LINKED_WEARABLES_DOCS_PATH}`}
                  onClick={event => {
                    event.preventDefault()
                    openExternal(`${config.get('DOCS_URL')}${LINKED_WEARABLES_DOCS_PATH}`)
                  }}
                >
                  {t('collections_page.empty.learn_more')}
                </Button>
                <Button
                  size="md"
                  viewport="responsive"
                  leadingIcon={<GeneralAdd />}
                  data-testid="create-first-linked-collection"
                  onClick={onNewCollection}
                >
                  {t('collections_page.linked_empty.create_first')}
                </Button>
              </>
            )
          }
        />
      ) : noResults ? (
        <EmptyState
          variant="panel"
          className={styles.panel}
          data-testid="collections-no-results"
          icon={<img src={emptyCollectionsArt} alt="" />}
          titleAs="h2"
          title={t('collections_page.no_results.title')}
          subtitle={t('collections_page.no_results.description')}
        />
      ) : (
        <>
          {view === 'grid' ? (
            <div className={styles.grid} data-testid="collections-grid">
              {data?.results.map(collection => (
                <CollectionCard key={collection.id} collection={collection} />
              ))}
            </div>
          ) : (
            <div className={styles.list} data-testid="collections-list">
              <div className={cx(textClasses.labelXsCaps, styles.listHeader)}>
                <span>{t('collections_page.list.collection')}</span>
                <span>{t('collections_page.list.items')}</span>
                <span>{t('collections_page.list.status')}</span>
                <span>{t('collections_page.list.last_updated')}</span>
                <span>{t('collections_page.list.created')}</span>
                <span>{t('collections_page.list.actions')}</span>
              </div>
              {data?.results.map(collection => (
                <CollectionListRow key={collection.id} collection={collection} />
              ))}
            </div>
          )}
          <div className={styles.footer}>
            <span className={cx(textClasses.bodySm, styles.showing)} data-testid="collections-count">
              {t('collections_page.showing', { range: pageRangeLabel(page, COLLECTIONS_PAGE_SIZE, shown), total })}
            </span>
            <Pager
              variant="catalogue"
              placement="footer"
              layout={isPhone ? 'counter' : undefined}
              className={styles.pager}
              page={page - 1}
              count={pages}
              onChange={next => goToPage(next + 1)}
              label={t('pagination.label')}
              previousLabel={t('pagination.previous')}
              nextLabel={t('pagination.next')}
              counterLabel={(current, count) => t('pagination.page_of', { page: current, count })}
            />
          </div>
        </>
      )}

      {isCreateOpen && !isLinkedSection && (
        <CollectionNameModal
          variant="create"
          isPending={saveCollection.isPending}
          error={saveCollection.error?.message ?? null}
          onSubmit={onCreateSubmit}
          onClose={closeCreateModal}
        />
      )}
      {isCreateOpen && isLinkedSection && (
        <CreateLinkedCollectionModal
          isPending={saveCollection.isPending}
          error={saveCollection.error}
          onSubmit={onCreateLinkedSubmit}
          onClose={closeCreateModal}
        />
      )}
    </div>
  )
}

export { CollectionsPage }
