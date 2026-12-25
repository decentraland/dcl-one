import { Button } from '@dcl/one-ui'
import { CheckIcon } from '../../Icons'
import { Modal } from '../../Modal'
import { useTranslation } from '@/data/lib/creators/intl'
import successArt from '../../../assets/publish-success.png'
import styles from './PublishSuccessModal.module.css'

type Props = {
  onDone: () => void
}

/** Shown once the publish transaction is sent: the collection is now with the curators. */
export function PublishSuccessModal({ onDone }: Props) {
  const { t } = useTranslation()
  return (
    <Modal
      title={t('publish_collection_modal.success.title')}
      onClose={onDone}
      hideTitle
      testId="publish-success-modal"
    >
      <div className={styles.wrap}>
        <img className={styles.art} src={successArt} alt="" />
        <p className={styles.text} data-testid="publish-success-description">
          {t('publish_collection_modal.success.description')}
        </p>
        <Button
          size="md"
          viewport="responsive"
          trailingIcon={<CheckIcon fontSize="small" />}
          data-testid="publish-success-done"
          onClick={onDone}
        >
          {t('publish_collection_modal.success.done')}
        </Button>
      </div>
    </Modal>
  )
}
