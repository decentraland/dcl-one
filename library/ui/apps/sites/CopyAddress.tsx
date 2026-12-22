import { CopyFeedback } from '../../index'
import { Button } from '../../components/Button/Button'
import { GeneralCheck, GeneralCopy } from '../../foundations/icons'

import styles from './CopyAddress.module.css'

/**
 * `align="end"` anchors the copied note to the button's end, for a button that sits at the right edge of a narrow
 * container (a phone dialog), where a centred note would overflow it.
 */
export function CopyAddress({
  address,
  align = 'center'
}: {
  address: string
  align?: 'center' | 'end'
}) {
  return (
    <CopyFeedback
      value={address}
      showTooltip={false}
      durationMs={2000}
      successAnnouncement="Address copied!"
      errorAnnouncement="Couldn't copy the address"
    >
      {(copy, state) => (
        <>
          <Button
            variant="text"
            iconOnly
            round={24}
            iconSize={16}
            aria-label="Copy address"
            onClick={copy}
          >
            <GeneralCopy aria-hidden="true" />
          </Button>
          {state !== 'idle' ? (
            <span className={styles.copied} data-align={align} aria-hidden="true">
              {state === 'copied' ? (
                <>
                  <GeneralCheck size={14} aria-hidden="true" /> Address copied!
                </>
              ) : (
                "Couldn't copy the address"
              )}
            </span>
          ) : null}
        </>
      )}
    </CopyFeedback>
  )
}
