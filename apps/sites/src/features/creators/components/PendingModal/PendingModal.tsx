import { Modal } from '../Modal'
import { StepIndicator } from '../StepIndicator'
import { useTranslation } from '@/data/lib/creators/intl'
import styles from './PendingModal.module.css'

type Props = {
  label: string
  title?: string
  steps?: { labels: string[]; current: number }
  onCancel?: () => void
  testId: string
}

export function PendingModal({ label, title, steps, onCancel, testId }: Props) {
  const { t } = useTranslation()
  return (
    <Modal title={title ?? label} onClose={() => undefined} closeDisabled hideTitle testId={testId}>
      <div
        className={styles.wrap}
        role="status"
        aria-live="polite"
        data-with-steps={steps ? '' : undefined}
        data-signature={title && !steps ? '' : undefined}
      >
        {title && <h3 className={styles.title}>{title}</h3>}
        {steps && (
          <div className={styles.stepper}>
            <StepIndicator
              current={steps.current}
              total={steps.labels.length}
              labels={steps.labels}
              testId={`${testId}-step`}
            />
          </div>
        )}
        <span className={styles.bigSpinner} aria-hidden />
        <p className={styles.label} data-testid={`${testId}-label`}>
          {label}
        </p>
        {onCancel && (
          <button className={styles.cancelLink} type="button" data-testid={`${testId}-cancel`} onClick={onCancel}>
            {t('sell_item_modal.cancel')}
          </button>
        )}
      </div>
    </Modal>
  )
}
