// The error popup behind Connection Lost, Connection Error and (with one button) Session Ended: the design system's
// Explorer modal (explorer-modal/no-title-bar/image, "Unable to Connect to Decentraland"), its connection illustration
// over a centred title, the line under it and Exit Application (the dark secondary) beside the retry, or alone, as the
// one primary button, where there is no retry. Its owner closes it: no ×, no scrim click, no Escape.
import { useState } from 'react'
import { Modal, ModalActions, openPopup } from '../../design'
import dialog from '../../design/ExplorerDialog.module.css'
import connectionIllustration from './connection-error.png'
import styles from './ErrorPopup.module.css'
import { Button } from '@dcl/one-ui'

interface ErrorPopupInput {
  title: string
  description: string
  /** Exit Application: the popup closes before it runs, unless `stayOnExit`. */
  exit: () => void
  /** Keep the popup up after Exit Application: leaving is the only way on, so a page or engine
   *  that does not go at once must not show the world behind it. */
  stayOnExit?: boolean
  /** The second button, beside Exit Application. A pending promise disables it. */
  retry?: { label: string; run: () => void | Promise<void> }
}

function RetryButton({ label, run }: { label: string; run: () => void | Promise<void> }) {
  const [pending, setPending] = useState(false)
  return <Button appearance="hud" size="dialog" disabled={pending} aria-busy={pending} onClick={async () => {
    if (pending) return
    setPending(true)
    try { await run() }
    catch { /* Keep Exit/Retry available if the engine cannot accept the request. */ }
    finally { setPending(false) }
  }}>{label}</Button>
}

/** Opens the popup; the returned handle closes it. */
export function openErrorPopup(input: ErrorPopupInput): () => void {
  const dismiss = openPopup(() => (
    <Modal look="explorer" className={dialog.card} role="alertdialog" ariaLabel={input.title}>
      <div className={styles.header}>
        <span className={styles.illustration} aria-hidden="true">
          <img src={connectionIllustration} alt="" />
        </span>
        <h2 className={dialog.heading}>{input.title}</h2>
      </div>
      <p className={styles.description}>{input.description}</p>
      <ModalActions equal className={dialog.actions}>
        <Button appearance="hud" variant={input.retry == null ? undefined : 'dark'} size="dialog" onClick={() => { if (input.stayOnExit !== true) dismiss(); input.exit() }}>Exit Application</Button>
        {input.retry != null && <RetryButton label={input.retry.label} run={input.retry.run} />}
      </ModalActions>
    </Modal>
  ), { className: styles.backdrop, backdropClickCloses: false, confirmClose: () => false })
  return dismiss
}
