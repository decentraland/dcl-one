// The bug report form the HUD's Report Bug entries open: a description, an optional email and the
// choice to attach the session's details and log. The engine sends it to Sentry User Feedback
// (`SystemApi::SendBugReport`, through the session's `sendBugReport`). A refusal (a build without a destination, a report the engine cannot take) offers
// the help page only; a failure (no engine yet, Sentry unreachable) offers another try as well.

import { useEffect, useId, useRef, useState } from 'react'
import { Button, CheckboxLabel, FieldError, FieldLabel } from '@dcl/one-ui'
import { ModalShell, TextArea, TextInput, openPopup, showConfirm } from '../../design'
import {
  BUG_REPORT_CONTACT_MAX,
  BUG_REPORT_MESSAGE_MAX,
  isContactEmail,
  type BugReportResult,
  type BugReportSource
} from '@explorer-core/lib/bugReport'
import { useSession } from '../session/SessionContext'
import { openHelpPage } from './helpPage'
import styles from './BugReportDialog.module.css'

type Status = 'editing' | 'sending' | BugReportResult['status']

/** What closing the form would do: nothing to lose, typed text not sent, or a send under way. */
export type BugReportHold = 'free' | 'unsent' | 'sending'

/** Opens the form. Escape, × and Cancel ask before discarding typed text that is not sent, and do
 *  nothing while it is being sent; a backdrop click closes only a form with nothing to lose. */
export function openBugReport(source: BugReportSource): void {
  let hold: BugReportHold = 'free'
  const dismiss = openPopup(
    (close) => <BugReportDialog source={source} onHold={(h) => { hold = h }} onClose={close} onDismiss={() => dismiss()} />,
    {
      backdropClickCloses: () => hold === 'free',
      confirmClose: () =>
        hold === 'free' ||
        (hold === 'unsent' &&
          showConfirm({ title: 'Discard this report?', body: 'What you typed will be lost.', confirmLabel: 'Discard', cancelLabel: 'Keep editing' }))
    }
  )
}

export function BugReportDialog({
  source,
  onHold,
  onClose,
  onDismiss
}: {
  source: BugReportSource
  /** What closing the form would do now. */
  onHold?: (hold: BugReportHold) => void
  /** The player's request to close, which the host may question. */
  onClose: () => void
  /** Closes without asking: the player chose to take the report elsewhere. Defaults to onClose. */
  onDismiss?: () => void
}): React.JSX.Element {
  const session = useSession()
  const descriptionId = useId()
  const contactId = useId()
  const contactErrorId = useId()
  const detailsHintId = useId()
  const [message, setMessage] = useState('')
  const [contact, setContact] = useState('')
  const [contactTouched, setContactTouched] = useState(false)
  const [includeDetails, setIncludeDetails] = useState(true)
  const [status, setStatus] = useState<Status>('editing')
  const sendRef = useRef<HTMLButtonElement>(null)

  const trimmedContact = contact.trim()
  const contactInvalid = trimmedContact !== '' && !isContactEmail(trimmedContact)
  const showContactError = contactTouched && contactInvalid
  const editing = status === 'editing'
  const sending = status === 'sending'
  const canSend = message.trim() !== '' && editing

  // typed text not sent is lost on close: on the form and on the failed screen, which keeps it for
  // another try; a send under way cannot be called back; the other result screens close freely
  const typed = message.trim() !== '' || trimmedContact !== ''
  const hold: BugReportHold = sending ? 'sending' : typed && (editing || status === 'failed') ? 'unsent' : 'free'
  useEffect(() => {
    onHold?.(hold)
  }, [onHold, hold])

  const openHelp = (): void => {
    const leave = onDismiss ?? onClose
    leave()
    openHelpPage(session)
  }

  // an invalid email is explained when Send is pressed, rather than holding Send back unexplained
  const send = async (): Promise<void> => {
    if (!canSend) return
    if (contactInvalid) {
      setContactTouched(true)
      document.getElementById(contactId)?.focus()
      return
    }
    // Send keeps focus while the other controls are disabled, so focus stays in the dialog
    sendRef.current?.focus()
    setStatus('sending')
    const result = await session.sendBugReport({
      message: message.trim(),
      ...(trimmedContact !== '' && { contact: trimmedContact }),
      includeSessionDetails: includeDetails,
      source
    })
    if (result.status !== 'sent') console.warn(`[hud] bug report ${result.status}: ${result.reason}`)
    setStatus(result.status)
  }

  if (status === 'sent')
    return (
      <ModalShell title="Report sent" ariaLabel="Report sent" onClose={onClose}
        actions={<Button appearance="hud" variant="primary" autoFocus onClick={onClose}>Done</Button>}
      >
        <p className={styles.body} role="status">
          Thanks. The team reads every report{trimmedContact !== '' ? ' and may write to you about it' : ''}.
        </p>
      </ModalShell>
    )

  if (status === 'refused')
    return (
      <ModalShell title="Report not sent" ariaLabel="Report not sent" onClose={onClose} actionsEqual
        actions={
          <>
            <Button appearance="hud" variant="ghost" onClick={onClose}>Cancel</Button>
            <Button appearance="hud" variant="primary" autoFocus onClick={openHelp}>Help page</Button>
          </>
        }
      >
        <p className={styles.body} role="status">The report could not be sent from here. Please describe the problem on the help page.</p>
      </ModalShell>
    )

  if (status === 'failed')
    return (
      <ModalShell title="Report not sent" ariaLabel="Report not sent" onClose={onClose} actionsEqual
        actions={
          <>
            <Button appearance="hud" variant="ghost" onClick={openHelp}>Help page</Button>
            <Button appearance="hud" variant="primary" autoFocus onClick={() => setStatus('editing')}>Try again</Button>
          </>
        }
      >
        <p className={styles.body} role="status">The report could not be sent. Try again in a moment, or describe the problem on the help page.</p>
      </ModalShell>
    )

  return (
    <ModalShell title="Report a bug" ariaLabel="Report a bug" onClose={onClose} closeButton={!sending} size="md" actionsEqual
      actions={
        <>
          <Button appearance="hud" variant="ghost" disabled={sending} onClick={onClose}>Cancel</Button>
          <Button ref={sendRef} appearance="hud" variant="primary" disabled={!canSend && !sending}
            aria-disabled={sending || undefined} aria-busy={sending || undefined} onClick={() => void send()}
          >
            {sending ? 'Sending…' : 'Send'}
          </Button>
        </>
      }
    >
      <div className={styles.form}>
        <div className={styles.field}>
          <FieldLabel htmlFor={descriptionId}>What happened?</FieldLabel>
          <TextArea id={descriptionId} required autoFocus rows={6} counter maxLength={BUG_REPORT_MESSAGE_MAX} disabled={sending}
            placeholder="What you did, what you expected and what happened instead"
            value={message}
            onChange={setMessage}
          />
        </div>
        <div className={styles.field}>
          <FieldLabel htmlFor={contactId} notice="Optional">Email</FieldLabel>
          <TextInput id={contactId} type="email" maxLength={BUG_REPORT_CONTACT_MAX} disabled={sending} invalid={showContactError}
            placeholder="So the team can ask you about it"
            aria-describedby={showContactError ? contactErrorId : undefined}
            value={contact}
            onChange={setContact}
            onBlur={() => setContactTouched(true)}
          />
          <FieldError id={contactErrorId} surface="explorer">{showContactError ? 'Enter a valid email, or leave it empty.' : undefined}</FieldError>
        </div>
        <div className={styles.field}>
          <CheckboxLabel appearance="hud" label="Attach session details and logs" checked={includeDetails} disabled={sending} aria-describedby={detailsHintId}
            onChange={(e) => setIncludeDetails(e.target.checked)}
          />
          <span id={detailsHintId} className={styles.hint}>
            Your wallet address, realm, position, settings and the newest lines of the Explorer's log help the team find the cause.
            Without them, only your description, email and the Explorer's version are sent.
          </span>
        </div>
        {sending && <p className={styles.hint} role="status">Sending the report…</p>}
      </div>
    </ModalShell>
  )
}
