import { useState } from 'react'
import { AddIcon, ArrowBackIosNewIcon as BackIcon } from '../../Icons'
import { CollectionNameModal } from '../../CollectionNameModal'
import { CollectionStatusPill } from '../../CollectionStatusPill'
import { Pagination } from '../../Pagination'
import { useTranslation } from '@/data/lib/creators/intl'
import { useSaveCollection } from '../../../hooks/useCollection'
import { useCollections } from '../../../hooks/useCollections'
import { CollectionStatusFilter, type Collection } from '@/data/lib/creators/collections'
import { buildNewCollection } from '@/data/lib/creators/saveCollection'
import sidebar from '../ItemsSidebar/ItemsSidebar.module.css'
import editor from '../ItemEditorPage.module.css'
import { Link } from 'react-router'
import { Button, Skeleton, SearchBar, GeneralSearch } from '@dcl/one-ui'

// The picker's rows are shorter than the collections page's cards, so it fits more per page.
const PICKER_PAGE_SIZE = 12

type Props = {
  address: string
  onPick: (collection: Collection) => void
  testId?: string
}

/** Shown when the editor is opened without a collection: the signer's standard collections to choose from. */
export function CollectionPicker({ address, onPick, testId = 'collection-picker' }: Props) {
  const { t } = useTranslation()
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [isCreateOpen, setCreateOpen] = useState(false)
  const saveCollection = useSaveCollection(address)
  const query = useCollections(address, {
    page,
    search,
    status: CollectionStatusFilter.ALL,
    limit: PICKER_PAGE_SIZE
  })
  const collections = query.data?.results ?? []
  const pages = query.data?.pages ?? 1

  function closeCreate() {
    setCreateOpen(false)
    saveCollection.reset()
  }

  return (
    <aside className={sidebar.wrap} data-testid={testId}>
      <div className={sidebar.header}>
        <div className={sidebar.headerRow}>
          <Link
            className={sidebar.iconButton}
            to="/create/collections"
            aria-label={t('item_editor.picker.back')}
            data-testid={`${testId}-back`}
          >
            <BackIcon fontSize="small" />
          </Link>
          <div className={sidebar.collectionName}>
            <h2 className={sidebar.collectionTitle}>{t('item_editor.picker.title')}</h2>
          </div>
        </div>
        <SearchBar
          appearance="semiTransparent"
          fieldSize="md"
          leading={<GeneralSearch size={20} />}
          label={t('item_editor.picker.search')}
          placeholder={t('item_editor.picker.search')}
          value={search}
          data-testid={`${testId}-search`}
          onValueChange={value => {
            setSearch(value)
            setPage(1)
          }}
        />
        <Button
          variant="outline"
          size="sm"
          viewport="responsive"
          leadingIcon={<AddIcon fontSize="small" />}
          data-testid={`${testId}-create`}
          onClick={() => setCreateOpen(true)}
        >
          {t('item_editor.picker.create')}
        </Button>
      </div>
      <div className={sidebar.list}>
        {query.isLoading ? (
          <div className={sidebar.rows} aria-busy="true" data-testid={`${testId}-loading`}>
            {Array.from({ length: PICKER_PAGE_SIZE }, (_, index) => (
              <Skeleton className={sidebar.skeletonRow} key={index} />
            ))}
          </div>
        ) : query.isError ? (
          <p className={editor.stateText} data-testid={`${testId}-error`}>
            {t('item_editor.picker.error')}
          </p>
        ) : collections.length === 0 ? (
          <p className={sidebar.empty} data-testid={`${testId}-empty`}>
            {t('item_editor.picker.empty')}
          </p>
        ) : (
          <div className={sidebar.rows}>
            {collections.map(collection => (
              <div className={sidebar.row} key={collection.id} data-testid={`${testId}-row-${collection.id}`}>
                <button
                  className={sidebar.rowButton}
                  type="button"
                  data-testid={`${testId}-pick-${collection.id}`}
                  onClick={() => onPick(collection)}
                >
                  <span className={sidebar.rowName} title={collection.name}>
                    {collection.name}
                  </span>
                  <CollectionStatusPill collection={collection} />
                </button>
              </div>
            ))}
          </div>
        )}
        {pages > 1 && (
          <div className={sidebar.paginationWrap}>
            <Pagination page={page} pages={pages} onPageChange={setPage} />
          </div>
        )}
      </div>
      {isCreateOpen && (
        <CollectionNameModal
          variant="create"
          isPending={saveCollection.isPending}
          error={saveCollection.error?.message ?? null}
          onSubmit={name =>
            saveCollection.mutate(buildNewCollection(name, address), {
              // A collection created here is the one the creator wants to fill: open it right away.
              onSuccess: created => {
                closeCreate()
                onPick(created)
              }
            })
          }
          onClose={closeCreate}
        />
      )}
    </aside>
  )
}
