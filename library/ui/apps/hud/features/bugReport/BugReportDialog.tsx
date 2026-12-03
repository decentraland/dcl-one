// The bug report form the HUD's Report Bug entries open: a description, an optional email and the
// choice to attach the session's log. The engine sends it to Sentry User Feedback (`/bug_report`);
// when it cannot (no engine yet, a build without a destination, Sentry unreachable), the form says so
// and offers the help page.

import { useId, useState } from 'react'
import { Button, CheckboxLabel } from '@dcl/one-ui'
import { ModalShell, TextArea, TextInput, openPopup } from '../../design'
import {
  BUG_REPORT_MESSAGE_MAX,
  bugReportUrl,
  isContactEmail,
  sendBugReport,
  type BugReportSource
} from '@explorer-core/lib/bugReport'
import { isNativeHud } from '@hud-host'
import { useSession } from '../session/SessionContext'
import styles from './BugReportDialog.module.css'

type Status = 'editing' | 'sending' | 'sent' | 'failed'

/** Opens the form; a backdrop click closes it only while nothing is typed. */
export function openBugReport(source: BugReportSource): void {
  const typed = { current: false }
  openPopup((close) => <BugReportDialog source={source} onTyped={(t) => { typed.current = t }} onClose={close} />, {
    backdropClickCloses: () => !typed.current
  })
}

export function BugReportDialog({
  source,
  onTyped,
  onClose
}: {
  source: BugReportSource
  onTyped?: (typed: boolean) => void
  onClose: () => void
}): React.JSX.Element {
  const session = useSession()
  const descriptionId = useId()
  const contactId = useId()
  const contactErrorId = useId()
  const logsHintId = useId()
  const [message, setMessage] = useState('')
  const [contact, setContact] = useState('')
  const [contactTouched, setContactTouched] = useState(false)
  const [includeLogs, setIncludeLogs] = useState(true)
  const [status, setStatus] = useState<Status>('editing')

  const trimmedContact = contact.trim()
  const contactInvalid = trimmedContact !== '' && !isContactEmail(trimmedContact)
  const canSend = message.trim() !== '' && !contactInvalid && status === 'editing'

  const openHelp = (): void => {
    onClose()
    if (isNativeHud()) session.nav('support')
    else window.open(bugReportUrl(), '_blank', 'noopener')
  }

  const send = async (): Promise<void> => {
    setStatus('sending')
    try {
      await sendBugReport(session.runDebugCommand, {
        message: message.trim(),
        ...(trimmedContact !== '' && { contact: trimmedContact }),
        includeLogs,
        source
      })
      setStatus('sent')
    } catch (error) {
      console.warn('[hud] bug report not sent:', error)
      setStatus('failed')
    }
  }

  if (status === 'sent')
    return (
      <ModalShell title="Report sent" ariaLabel="Report sent" onClose={onClose}
        actions={<Button appearance="hud" variant="primary" onClick={onClose}>Close</Button>}
      >
        <p className={styles.body}>Thanks. The team reads every report{trimmedContact !== '' ? ' and may write to you about it' : ''}.</p>
      </ModalShell>
    )

  if (status === 'failed')
    return (
      <ModalShell title="Report not sent" ariaLabel="Report not sent" onClose={onClose} actionsEqual
        actions={
          <>
            <Button appearance="hud" variant="ghost" onClick={openHelp}>Help page</Button>
            <Button appearance="hud" variant="primary" onClick={() => setStatus('editing')}>Try again</Button>
          </>
        }
      >
        <p className={styles.body}>The report could not be sent. Try again, or describe the problem on the help page.</p>
      </ModalShell>
    )

  const sending = status === 'sending'
  return (
    <ModalShell title="Report a bug" ariaLabel="Report a bug" onClose={onClose} size="md" actionsEqual
      actions={
        <>
          <Button appearance="hud" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button appearance="hud" variant="primary" disabled={!canSend} onClick={() => void send()}>
            {sending ? 'Sending…' : 'Send'}
          </Button>
        </>
      }
    >
      <div className={styles.form}>
        <div className={styles.field}>
          <label className={styles.label} htmlFor={descriptionId}>What happened? *</label>
          <TextArea id={descriptionId} required autoFocus rows={6} counter maxLength={BUG_REPORT_MESSAGE_MAX} disabled={sending}
            placeholder="What you did, what you expected and what happened instead"
            value={message}
            onChange={(v) => {
              setMessage(v)
              onTyped?.(v.trim() !== '' || contact.trim() !== '')
            }}
          />
        </div>
        <div className={styles.field}>
          <label className={styles.label} htmlFor={contactId}>Email (optional)</label>
          <TextInput id={contactId} type="email" disabled={sending} invalid={contactTouched && contactInvalid}
            placeholder="So the team can ask you about it"
            aria-describedby={contactTouched && contactInvalid ? contactErrorId : undefined}
            value={contact}
            onChange={(v) => {
              setContact(v)
              onTyped?.(message.trim() !== '' || v.trim() !== '')
            }}
            onBlur={() => setContactTouched(true)}
          />
          {contactTouched && contactInvalid && <span id={contactErrorId} className={styles.error} role="alert">Enter a valid email, or leave it empty.</span>}
        </div>
        <div className={styles.field}>
          <CheckboxLabel label="Attach this session's logs" checked={includeLogs} disabled={sending} aria-describedby={logsHintId}
            onChange={(e) => setIncludeLogs(e.target.checked)}
          />
          <span id={logsHintId} className={styles.hint}>The newest lines of the Explorer's log help the team find the cause. They may include the places you visited and your wallet address.</span>
        </div>
      </div>
    </ModalShell>
  )
}
