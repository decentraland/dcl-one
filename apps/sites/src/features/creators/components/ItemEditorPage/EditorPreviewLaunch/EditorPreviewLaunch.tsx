import { useState } from 'react'
import { JumpInIcon } from '../../Icons'
import { useTranslation } from '@/data/lib/creators/intl'
import { track } from '@/data/lib/creators/analytics'
import { previewCollection } from '@/data/lib/creators/explorer'
import styles from './EditorPreviewLaunch.module.css'
import { Button } from '../../Button'
import { Tooltip } from '../../Tooltip'

type Props = {
  collectionId: string
  itemCount: number
  /** A curator reviewing the collection; their launches are tracked apart from the creators'. */
  reviewing: boolean
  /** Some item has files this viewer can't read; the desktop client asks for those, never for the approved version. */
  hasUnreadableFiles?: boolean
}

/** Preview in World from the editor's preview bar, for creators editing and curators reviewing alike. */
export function EditorPreviewLaunch({ collectionId, itemCount, reviewing, hasUnreadableFiles = false }: Props) {
  const { t } = useTranslation()
  const [isLaunching, setLaunching] = useState(false)

  return (
    <Tooltip
      content={hasUnreadableFiles ? t('preview_collection_button.unsent_files') : undefined}
      asChild
      describeChild
      testId="editor-preview-tooltip"
    >
      <Button
        className={styles.launch}
        type="button"
        variant="dark"
        disabled={itemCount === 0}
        aria-disabled={hasUnreadableFiles || undefined}
        loading={isLaunching}
        data-testid="editor-preview"
        onClick={() => {
          if (hasUnreadableFiles) return
          setLaunching(true)
          void previewCollection(collectionId)
            .then(launched =>
              reviewing
                ? track('bd_review_preview_in_world_opened', {
                    collection_id: collectionId,
                    item_count: itemCount,
                    launched
                  })
                : track('bd_preview_in_world_opened', {
                    collection_id: collectionId,
                    item_count: itemCount,
                    launched,
                    trigger: 'editor'
                  })
            )
            .finally(() => setLaunching(false))
        }}
      >
        {t('preview_collection_button.label')}
        <JumpInIcon />
      </Button>
    </Tooltip>
  )
}
