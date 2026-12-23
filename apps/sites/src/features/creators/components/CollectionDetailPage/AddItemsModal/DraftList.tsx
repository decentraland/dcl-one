import { useEffect, useRef } from 'react'
import {
  EmoteIcon,
  SmartIcon,
  TrashIcon,
  WearableIcon,
  CheckIcon,
  ErrorRoundedIcon as ErrorIcon
} from '../../Icons'
import { useTranslation } from '@/data/lib/creators/intl'
import { isThumbnailGenerating } from '@/data/lib/creators/draftPreview'
import { ItemType } from '@/data/lib/creators/items'
import type { ItemDraft } from './AddItemsModal.state'
import styles from './AddItemsModal.module.css'
import { ItemThumbnail } from '../../ItemThumbnail'

type Props = {
  drafts: ItemDraft[]
  selectedId: string | null
  onSelect: (id: string) => void
  onRemove: (id: string) => void
}

/** One card per file in the batch: a sidebar, or a row above the form on phones. Only this pane scrolls on long batches. */
export function DraftList({ drafts, selectedId, onSelect, onRemove }: Props) {
  const { t } = useTranslation()
  const selectedRef = useRef<HTMLButtonElement>(null)

  // Save & Next can move to a card outside the part of the list that shows.
  useEffect(() => {
    selectedRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [selectedId])

  return (
    <aside className={styles.sidebar} data-testid="draft-list">
      {drafts.map(draft => (
        <button
          className={styles.draftCard}
          key={draft.id}
          ref={draft.id === selectedId ? selectedRef : undefined}
          type="button"
          data-testid={`draft-${draft.id}`}
          data-file-name={draft.fileName}
          data-status={draft.status}
          data-selected={draft.id === selectedId || undefined}
          data-failed={draft.status === 'failed' || undefined}
          data-checked={draft.checked || undefined}
          onClick={() => onSelect(draft.id)}
        >
          <span className={styles.draftThumbWrap}>
            <ItemThumbnail
              src={draft.thumbnail}
              rarity={draft.rarity}
              testId={`draft-thumbnail-${draft.id}`}
              loading={draft.status === 'processing' || (draft.status === 'ready' && isThumbnailGenerating(draft))}
            />
            {draft.status !== 'failed' && draft.checked && (
              <span className={styles.draftCheck} data-checked data-testid={`draft-check-${draft.id}`}>
                <CheckIcon />
              </span>
            )}
          </span>
          <span className={styles.draftInfo}>
            <span className={styles.draftName}>{draft.name || draft.fileName}</span>
            {draft.status === 'failed' ? (
              <span className={styles.draftError} data-testid={`draft-error-${draft.id}`}>
                <ErrorIcon />
                {t('add_items_modal.file_error_label')}
              </span>
            ) : draft.status === 'processing' || !draft.type ? (
              <span className={styles.draftType}>{t('add_items_modal.processing')}</span>
            ) : (
              <span
                className={styles.draftType}
                data-testid={`draft-type-${draft.id}`}
                data-smart={draft.isSmart || undefined}
              >
                {draft.type === ItemType.EMOTE ? <EmoteIcon /> : draft.isSmart ? <SmartIcon /> : <WearableIcon />}
                {t(draft.isSmart ? 'add_items_modal.type.smart_wearable' : `add_items_modal.type.${draft.type}`)}
              </span>
            )}
          </span>
          <span
            className={styles.deleteButton}
            role="button"
            aria-label={t('add_items_modal.delete')}
            title={t('add_items_modal.delete')}
            data-testid={`draft-remove-${draft.id}`}
            onClick={event => {
              event.stopPropagation()
              onRemove(draft.id)
            }}
          >
            <TrashIcon />
          </span>
        </button>
      ))}
    </aside>
  )
}
