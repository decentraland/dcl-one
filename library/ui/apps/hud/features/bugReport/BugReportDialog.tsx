// The bug report form the HUD's Report Bug entries open: a description, an optional email and, once
// the terms are accepted, the choice to attach the session's details and log. The engine sends it to
// Sentry User Feedback (`SystemApi::SendBugReport`, through the session's `sendBugReport`). A refusal
// (a run without a destination, a report the engine cannot take) and a failure (no engine yet,
// Sentry unreachable) both keep what was typed and offer the help page.

import { useEffect, useId, useRef, useState } from 'react'
import { Button, CheckboxLabel, FieldError, FieldLabel } from '@dcl/one-ui'
import { ModalShell, TextArea, TextInput, openPopup, showConfirm, showToast } from '../../design'
import {
  BUG_REPORT_CONTACT_MAX,
  BUG_REPORT_MESSAGE_MAX,
  type BugReportResult,
  type BugReportSource
} from '@explorer-core/lib/bugReport'
import { useSession } from '../session/SessionContext'
import { openHelpPage } from './helpPage'
import styles from './BugReportDialog.module.css'

type Status = 'editing' | 'sending' | BugReportResult['status']

/** What the player typed and chose. */
interface Draft {
  message: string
  contact: string
  includeDetails: boolean
}
const EMPTY_DRAFT: Draft = { message: '', contact: '', includeDetails: true }

/** What closing the form would do: nothing to lose, typed text not sent, or a send left to end on
 *  its own. */
export type BugReportHold = 'free' | 'unsent' | 'sending'

/** Opens the form. Escape, × and Cancel ask before discarding typed text that is not sent; closed
 *  while it is being sent, it tells the outcome in a toast. A backdrop click closes only a form with
 *  nothing to lose. */
export function openBugReport(source: BugReportSource, draft: Draft = EMPTY_DRAFT): void {
  let hold: BugReportHold = 'free'
  const dismiss = openPopup(
    (close) => <BugReportDialog source={source} draft={draft} onHold={(h) => { hold = h }} onClose={close} onDismiss={() => dismiss()} />,
    {
      backdropClickCloses: () => hold === 'free',
      confirmClose: () =>
        hold !== 'unsent' ||
        showConfirm({ title: 'Discard this report?', body: 'What you typed will be lost.', confirmLabel: 'Discard', cancelLabel: 'Keep editing' })
    }
  )
}

/** The outcome of a report whose form was closed while it was being sent. */
function toastOutcome(status: BugReportResult['status'], source: BugReportSource, draft: Draft): void {
  if (status === 'sent') showToast('Bug report sent. Thanks!')
  else
    showToast('Your bug report could not be confirmed as sent.', {
      tone: 'error',
      duration: 10_000,
      dismissible: true,
      action: { label: 'Open it', ariaLabel: 'Open the bug report', onClick: () => openBugReport(source, draft) }
    })
}

export function BugReportDialog({
  source,
  draft = EMPTY_DRAFT,
  onHold,
  onClose,
  onDismiss
}: {
  source: BugReportSource
  /** What the form starts with. */
  draft?: Draft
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
  const [message, setMessage] = useState(draft.message)
  const [contact, setContact] = useState(draft.contact)
  const [contactInvalid, setContactInvalid] = useState(false)
  const [includeDetails, setIncludeDetails] = useState(draft.includeDetails)
  const [status, setStatus] = useState<Status>('editing')
  const sendRef = useRef<HTMLButtonElement>(null)
  const open = useRef(false)
  useEffect(() => {
    open.current = true
    return () => { open.current = false }
  }, [])

  const trimmedContact = contact.trim()
  const editing = status === 'editing'
  const sending = status === 'sending'
  const canSend = message.trim() !== '' && editing
  // the engine sends nothing of the session before the terms, so the form does not offer it
  const offersDetails = session.termsAccepted()

  // typed text not sent is lost on close: on the form and on the screens that keep it for another try
  const typed = message.trim() !== '' || trimmedContact !== ''
  const hold: BugReportHold = sending ? 'sending' : typed && status !== 'sent' ? 'unsent' : 'free'
  useEffect(() => {
    onHold?.(hold)
  }, [onHold, hold])

  const openHelp = (): void => {
    const leave = onDismiss ?? onClose
    leave()
    openHelpPage(session)
  }

  // the browser's own email check, a hint only: the engine takes any contact within its length
  const checkContact = (): boolean => {
    const input = document.getElementById(contactId)
    const invalid = input instanceof HTMLInputElement && input.validity.typeMismatch
    setContactInvalid(invalid)
    return !invalid
  }

  // an invalid email is explained when Send is pressed, rather than holding Send back unexplained
  const send = async (): Promise<void> => {
    if (!canSend) return
    if (!checkContact()) {
      document.getElementById(contactId)?.focus()
      return
    }
    // Send keeps focus while the other controls are disabled, so focus stays in the dialog
    sendRef.current?.focus()
    setStatus('sending')
    const result = await session.sendBugReport({
      message: message.trim(),
      ...(trimmedContact !== '' && { contact: trimmedContact }),
      includeSessionDetails: offersDetails && includeDetails,
      source
    })
    if (result.status !== 'sent') console.warn(`[hud] bug report ${result.status}: ${result.reason}`)
    if (open.current) setStatus(result.status)
    else toastOutcome(result.status, source, { message, contact, includeDetails })
  }

  // One shell and one status line for every screen, so a change of screen is announced. Each button
  // has its own key: a new screen's button is a new one, which takes focus.
  const screen = {
    form: {
      title: 'Report a bug',
      line: sending ? 'Sending the report…' : '',
      actions: (
        <>
          <Button key="cancel" appearance="hud" variant="ghost" onClick={onClose}>{sending ? 'Close' : 'Cancel'}</Button>
          <Button key="send" ref={sendRef} appearance="hud" variant="primary" disabled={!canSend && !sending}
            aria-disabled={sending || undefined} aria-busy={sending || undefined} onClick={() => void send()}
          >
            {sending ? 'Sending…' : 'Send'}
          </Button>
        </>
      )
    },
    sent: {
      title: 'Report sent',
      line: `Thanks. The team reads every report${trimmedContact !== '' ? ' and may write to you about it' : ''}.`,
      actions: <Button key="done" appearance="hud" variant="primary" autoFocus onClick={onClose}>Done</Button>
    },
    refused: {
      title: 'Report not sent',
      line: 'The report could not be sent from here. Please describe the problem on the help page. Back keeps what you typed.',
      actions: (
        <>
          <Button key="back" appearance="hud" variant="ghost" onClick={() => setStatus('editing')}>Back</Button>
          <Button key="help" appearance="hud" variant="primary" autoFocus onClick={openHelp}>Help page</Button>
        </>
      )
    },
    failed: {
      title: 'Report not confirmed',
      line: 'The report may have arrived, but we could not confirm it. Try again in a moment, or describe the problem on the help page.',
      actions: (
        <>
          <Button key="help" appearance="hud" variant="ghost" onClick={openHelp}>Help page</Button>
          <Button key="retry" appearance="hud" variant="primary" autoFocus onClick={() => setStatus('editing')}>Try again</Button>
        </>
      )
    }
  }[status === 'editing' || status === 'sending' ? 'form' : status]
  const onForm = editing || sending

  return (
    <ModalShell title={screen.title} ariaLabel={screen.title} onClose={onClose} size={onForm ? 'md' : undefined} actionsEqual={status !== 'sent'} actions={screen.actions}>
      <p className={onForm ? styles.hint : styles.body} role="status">{screen.line}</p>
      {onForm && (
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
            <TextInput id={contactId} type="email" maxLength={BUG_REPORT_CONTACT_MAX} disabled={sending} invalid={contactInvalid}
              placeholder="So the team can ask you about it"
              aria-describedby={contactInvalid ? contactErrorId : undefined}
              value={contact}
              onChange={(value) => {
                setContact(value)
                if (contactInvalid) checkContact()
              }}
              onBlur={checkContact}
            />
            <FieldError id={contactErrorId} surface="explorer">{contactInvalid ? 'Enter a valid email, or leave it empty.' : undefined}</FieldError>
          </div>
          <div className={styles.field}>
            {offersDetails && (
              <CheckboxLabel appearance="hud" label="Attach session details and logs" checked={includeDetails} disabled={sending} aria-describedby={detailsHintId}
                onChange={(e) => setIncludeDetails(e.target.checked)}
              />
            )}
            <span id={detailsHintId} className={styles.hint}>
              {offersDetails && (
                <>
                  Your wallet address, whether you are a guest, session ID, realm, position, settings, feature flags and the newest
                  lines of the Explorer&apos;s log help the team find the cause. Without them, only
                </>
              )}
              {offersDetails ? ' ' : 'Only '}
              your description, email, the Explorer&apos;s version and build type, and where you opened this form are sent.
            </span>
          </div>
        </div>
      )}
    </ModalShell>
  )
}
