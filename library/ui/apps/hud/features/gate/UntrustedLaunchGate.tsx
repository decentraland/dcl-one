// Interstitial for a link with an infrastructure-pointing parameter (`?systemScene=`, `?baseDomain=`). Not dismissible: it renders instead of the app, so no engine boots. Continuing sits behind ADVANCED, since the safe choice must be the easy one.

import { useState } from 'react'
import { ModalShell } from '../../design'
import styles from './UntrustedLaunchGate.module.css'
import type { UntrustedParam } from '@explorer-core/hostContract'
import { exitApplication } from './exitApplication'
import { Button, DclLogo } from '@dcl/one-ui'

const TITLE = 'This Launch Link Is Not Trusted'

export function UntrustedLaunchGate({
  params,
  onProceed
}: {
  params: UntrustedParam[]
  onProceed: () => void
}): React.JSX.Element {
  const [advanced, setAdvanced] = useState(false)

  return (
    <div className={styles.layer}>
      <ModalShell
        role="alertdialog"
        ariaLabel={TITLE}
        width={560}
        closeButton={false}
        header={
          <div className={styles.head}>
            <DclLogo size={72} />
            <h2 className={styles.title}>{TITLE}</h2>
          </div>
        }
        actionsDirection="column"
        actions={
          <>
            {/* autoFocus lands focus on the safe action rather than whatever the browser picks. */}
            <Button appearance="hud" autoFocus variant="primary" className={styles.exit} onClick={exitApplication}>
              Exit Application
            </Button>
            {advanced ? (
              <div className={styles.advanced}>
                <p className={styles.advancedNote}>
                  Continuing hands this address full control of your session for as long as this tab is
                  open. Only do this if you recognise it as your own.
                </p>
                <Button appearance="hud" variant="ghost" className={styles.proceed} onClick={onProceed}>
                  Continue anyway
                </Button>
              </div>
            ) : (
              <Button appearance="hud" variant="secondary" onClick={() => setAdvanced(true)}>
                Advanced
              </Button>
            )}
          </>
        }
      >
        <p className={styles.lead}>Someone may be trying to change how your Explorer behaves.</p>
        <p className={styles.lead}>
          This link carries {params.length > 1 ? 'parameters' : 'a parameter'} the Explorer does not accept
          from links:
        </p>

        <dl className={styles.params}>
          {params.map((p) => (
            <div key={p.name}>
              <dt>
                {p.name} = <span className={styles.paramValue}>{p.value}</span>
              </dt>
              <dd className={styles.paramDesc}>{p.warning}</dd>
            </div>
          ))}
        </dl>

        <p className={styles.lead}>Unless you built this link yourself, the safe choice is to exit.</p>
      </ModalShell>
    </div>
  )
}
