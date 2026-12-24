import { CopyFeedback } from '../../index'
import { Button } from '../../components/Button/Button'
import { GeneralCheck, GeneralCopy } from '../../foundations/icons'

import styles from './CopyAddress.module.css'

export type CopyAddressLabels = {
  copy: string
  copied: string
  failed: string
}

const englishCopyAddressLabels: CopyAddressLabels = {
  copy: 'Copy address',
  copied: 'Address copied!',
  failed: "Couldn't copy the address"
}

/**
 * `align="end"` anchors the copied note to the button's end, for a button that sits at the right edge of a narrow
 * container (a phone dialog), where a centred note would overflow it.
 */
export function CopyAddress({
  address,
  labels = englishCopyAddressLabels,
  align = 'center'
}: {
  address: string
  labels?: CopyAddressLabels
  align?: 'center' | 'end'
}) {
  return (
    <CopyFeedback
      value={address}
      showTooltip={false}
      durationMs={2000}
      successAnnouncement={labels.copied}
      errorAnnouncement={labels.failed}
    >
      {(copy, state) => (
        <>
          <Button
            variant="text"
            iconOnly
            round={24}
            iconSize={16}
            aria-label={labels.copy}
            onClick={copy}
          >
            <GeneralCopy aria-hidden="true" />
          </Button>
          {state !== 'idle' ? (
            <span className={styles.copied} data-align={align} aria-hidden="true">
              {state === 'copied' ? (
                <>
                  <GeneralCheck size={14} aria-hidden="true" /> {labels.copied}
                </>
              ) : (
                labels.failed
              )}
            </span>
          ) : null}
        </>
      )}
    </CopyFeedback>
  )
}
