import { Modal } from '../Modal'
import { useTranslation } from '@/data/lib/creators/intl'
import type { ValidationIssue } from '@/data/lib/creators/validation'
import { ItemValidationCard, type ValidationSubject } from './ItemValidationCard'
import styles from './ValidationResultsModal.module.css'

export type ItemResult = { id: string; subject: ValidationSubject; issues: ValidationIssue[]; onSelect?: () => void }

type Props = {
  subject?: ValidationSubject
  issues: ValidationIssue[]
  results?: ItemResult[]
  onRerun?: () => Promise<unknown>
  onClose: () => void
  testId?: string
}

export function ValidationResultsModal({
  subject,
  issues,
  results,
  onRerun,
  onClose,
  testId = 'validation-results'
}: Props) {
  const { t } = useTranslation()
  return (
    <Modal title={t('item_editor.validation.modal_title')} onClose={onClose} compact testId={`${testId}-modal`}>
      {results ? (
        <div className={styles.list}>
          {results.map(result => (
            <ItemValidationCard
              key={result.id}
              subject={result.subject}
              issues={result.issues}
              onSelect={result.onSelect}
              testId={`${testId}-${result.id}`}
            />
          ))}
        </div>
      ) : (
        <ItemValidationCard subject={subject} issues={issues} onRerun={onRerun} testId={testId} />
      )}
    </Modal>
  )
}
