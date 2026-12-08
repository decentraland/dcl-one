import { useCallback, useState } from 'react'
import { useTranslation } from '@/data/lib/creators/intl'
import { useAllCollectionItems, useSaveCollection } from '../../../hooks/useCollection'
import { useProfile } from '../../../hooks/useProfile'
import { track } from '@/data/lib/creators/analytics'
import type { Session } from '@/data/lib/creators/auth'
import { isCollectionLocked, type Collection } from '@/data/lib/creators/collections'
import type { TopUpResume } from '@/data/lib/creators/creditsTopUp'
import type { PaymentMethod, PublishCollectionError, PublishResult } from '@/data/lib/creators/publishCollection'
import { Modal } from '../../Modal'
import { ConfirmItemsStep } from './ConfirmItemsStep'
import { ConfirmNameStep } from './ConfirmNameStep'
import { PaymentStep } from './PaymentStep'
import { PublishErrorModal } from './PublishErrorModal'
import { TopUpOutcome } from './TopUpOutcome'
import { ValidationGate } from './ValidationGate'
import type { ItemCheck } from '@/data/lib/creators/validation'
import { StepIndicator } from '../../StepIndicator'
import styles from './PublishCollectionModal.module.css'
import shared from '../../../styles/shared.module.css'

enum Step {
  Name = 1,
  Items,
  Payment
}

const TOTAL_STEPS = 3

export type PublishResume = Pick<TopUpResume, 'paymentMethod' | 'termsAccepted' | 'email'> & {
  orderId: string | null
}

type Props = {
  collection: Collection
  session: Session
  resume?: PublishResume
  validation: { isValidating: boolean; results: ItemCheck[] }
  blockOnErrors: boolean
  onClose: () => void
  onPublished: (result: PublishResult) => void
}

export function PublishCollectionModal({
  collection,
  session,
  resume,
  validation,
  blockOnErrors,
  onClose,
  onPublished
}: Props) {
  const { t } = useTranslation()
  const { address } = session

  const [gated, setGated] = useState(!resume)

  const [step, setStep] = useState<Step>(resume?.email ? Step.Payment : Step.Name)
  const [creditsUnavailable, setCreditsUnavailable] = useState(false)
  const [email, setEmail] = useState(resume?.email ?? '')
  const [error, setError] = useState<PublishCollectionError | null>(null)
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod | null>(resume?.paymentMethod ?? null)
  const [termsAccepted, setTermsAccepted] = useState(resume?.termsAccepted ?? false)
  const [isStepBusy, setStepBusy] = useState(false)
  const [settlingOrder, setSettlingOrder] = useState<string | null>(resume?.orderId ?? null)
  const settleOrder = useCallback(() => setSettlingOrder(null), [])

  const itemsQuery = useAllCollectionItems(address, collection.id)
  const items = itemsQuery.data ?? []
  const saveCollection = useSaveCollection(address)
  const profile = useProfile(address)
  const profileEmail = profile.data?.email?.trim() ?? ''

  function confirmDetails(details: { name: string; email: string }) {
    const { name } = details
    setEmail(details.email)
    const advance = () => {
      track('bd_publish_collection_started', {
        collection_id: collection.id,
        name_changed: name !== collection.name,
        email_source: !profileEmail ? 'typed' : details.email === profileEmail ? 'profile' : 'edited'
      })
      setStep(Step.Items)
    }
    if (name === collection.name) {
      advance()
      return
    }
    saveCollection.mutate({ ...collection, name }, { onSuccess: advance })
  }

  if (gated) {
    return (
      <ValidationGate
        collectionId={collection.id}
        flow="publish"
        validation={validation}
        blockOnErrors={blockOnErrors}
        onPass={() => setGated(false)}
        onClose={onClose}
      />
    )
  }

  if (error) {
    return (
      <PublishErrorModal
        reason={error.reason}
        onCancel={onClose}
        onRetry={() => {
          setError(null)
          if (error.reason === 'credits_unavailable') setCreditsUnavailable(true)
          setStep(error.reason === 'tos_failed' ? Step.Name : Step.Payment)
        }}
      />
    )
  }

  const busy = saveCollection.isPending || isStepBusy
  // builder-server refuses every save while the publish lock holds, so a retry can only confirm what was sent.
  const readOnly = isCollectionLocked(collection)

  return (
    <Modal
      title={t('publish_collection_modal.title')}
      size="large"
      onClose={onClose}
      closeDisabled={busy}
      testId="publish-collection-modal"
    >
      <div className={styles.main}>
        <StepIndicator current={step} total={TOTAL_STEPS} testId="publish-steps" />
        {step === Step.Name &&
          (profile.isLoading ? (
            <p className={styles.inlineNote} data-testid="publish-name-loading">
              <span className={shared.spinner} aria-hidden />
            </p>
          ) : (
            <ConfirmNameStep
              initialName={collection.name}
              initialEmail={email || profileEmail}
              isSaving={saveCollection.isPending}
              saveError={saveCollection.error?.message ?? null}
              nameDisabled={readOnly}
              onCancel={onClose}
              onConfirm={confirmDetails}
            />
          ))}
        {step === Step.Items &&
          (itemsQuery.isLoading ? (
            <p className={styles.inlineNote} data-testid="publish-items-loading">
              <span className={shared.spinner} aria-hidden />
            </p>
          ) : (
            <ConfirmItemsStep
              address={address}
              collection={collection}
              items={items}
              readOnly={readOnly}
              onBusyChange={setStepBusy}
              onBack={() => setStep(Step.Name)}
              onConfirm={() => setStep(Step.Payment)}
            />
          ))}
        {step === Step.Payment && (
          <PaymentStep
            collection={collection}
            items={items}
            session={session}
            paymentMethod={paymentMethod}
            onPaymentMethodChange={setPaymentMethod}
            creditsUnavailable={creditsUnavailable}
            email={email}
            accepted={termsAccepted}
            onAcceptedChange={setTermsAccepted}
            onBusyChange={setStepBusy}
            onBack={() => setStep(Step.Items)}
            onPublished={onPublished}
            onFailed={setError}
          />
        )}
      </div>
      {settlingOrder && <TopUpOutcome address={address} orderId={settlingOrder} onDone={settleOrder} />}
    </Modal>
  )
}
