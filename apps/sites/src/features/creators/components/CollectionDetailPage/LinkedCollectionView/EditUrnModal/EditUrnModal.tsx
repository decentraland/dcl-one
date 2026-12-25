import { useState } from 'react'
import { Button, InputWebCreatorTools } from '@dcl/one-ui'
import { useTranslation } from '@/data/lib/creators/intl'
import { isValidUrnSuffix } from '@/data/lib/creators/thirdParty'
import { Modal, ModalFooter } from '../../../Modal'
import styles from './EditUrnModal.module.css'
import nameModal from '../../../CollectionNameModal/CollectionNameModal.module.css'
import shared from '../../../../styles/shared.module.css'

type Props = {
  /** Which URN is edited; only the copy changes. */
  kind: 'collection' | 'item'
  /** Everything before the editable last segment, without the trailing colon. */
  urnPrefix: string
  initialSuffix: string
  isPending: boolean
  /** Friendly error copy for the failed save. */
  error: string | null
  onSubmit: (suffix: string) => void
  onClose: () => void
}

/** Edits the last segment of a linked collection's or item's URN, with the whole URN previewed as it is typed. */
export function EditUrnModal({ kind, urnPrefix, initialSuffix, isPending, error, onSubmit, onClose }: Props) {
  const { t } = useTranslation()
  const [suffix, setSuffix] = useState(initialSuffix)
  const [edited, setEdited] = useState(false)
  const trimmed = suffix.trim()
  const isValid = isValidUrnSuffix(trimmed)
  const canSubmit = isValid && trimmed !== initialSuffix && !isPending

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    if (!canSubmit) return
    setEdited(false)
    onSubmit(trimmed)
  }

  const shownError = trimmed && !isValid ? t('edit_urn_modal.error_invalid') : !edited && error ? error : null

  return (
    <Modal
      title={t(`edit_urn_modal.title.${kind}`)}
      onClose={onClose}
      closeDisabled={isPending}
      testId="edit-urn-modal"
    >
      <form className={nameModal.form} onSubmit={handleSubmit}>
        <div className={nameModal.intro}>
          <h3 className={nameModal.heading}>{t(`edit_urn_modal.heading.${kind}`)}</h3>
          <p className={nameModal.subtitle}>{t(`edit_urn_modal.subtitle.${kind}`)}</p>
        </div>
        <div className={styles.field}>
          <InputWebCreatorTools
            label={t('edit_urn_modal.label')}
            value={suffix}
            autoFocus
            spellCheck={false}
            autoComplete="off"
            error={shownError ?? undefined}
            data-testid="urn-suffix-input"
            onChange={event => {
              setSuffix(event.target.value)
              setEdited(true)
            }}
          />
          {!shownError && (
            <p className={styles.preview} data-testid="urn-preview" title={`${urnPrefix}:${trimmed}`}>
              {urnPrefix}:<strong>{trimmed || '…'}</strong>
            </p>
          )}
        </div>
        <ModalFooter className={shared.modalActions}>
          <Button
            variant="outline"
            size="md"
            viewport="responsive"
            data-testid="urn-cancel"
            disabled={isPending}
            onClick={onClose}
          >
            {t('collection_name_modal.cancel')}
          </Button>
          <Button
            size="md"
            viewport="responsive"
            type="submit"
            data-testid="urn-submit"
            loading={isPending}
            disabled={!canSubmit}
          >
            {t('edit_urn_modal.submit')}
          </Button>
        </ModalFooter>
      </form>
    </Modal>
  )
}
