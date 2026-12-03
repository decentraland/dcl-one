import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { bugReportUrl } from '@explorer-core/lib/bugReport'
import { BugReportDialog } from '../../features/bugReport/BugReportDialog'
import { SessionProvider } from '../../features/session/SessionContext'
import { fakeSession } from '../harness'

// The form the Report Bug entries open, against an engine console that answers or refuses.
function form(reply: (line: string) => Promise<string>) {
  const session = fakeSession()
  session.runDebugCommand = vi.fn(reply)
  const onClose = vi.fn()
  render(
    <SessionProvider value={session}>
      <BugReportDialog source="system" onClose={onClose} />
    </SessionProvider>
  )
  return { session, onClose }
}

const payload = (line: string): Record<string, unknown> =>
  JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(line.split(' ')[1]), (c) => c.charCodeAt(0))))

describe('Bug report form', () => {
  afterEach(() => vi.restoreAllMocks())

  it('sends only with a description and a valid or empty email, with the logs unless unchecked', async () => {
    const { session } = form(async () => '{"eventId":"e1"}')
    const send = screen.getByRole('button', { name: 'Send' })
    expect(send).toBeDisabled()
    await userEvent.type(screen.getByRole('textbox', { name: 'What happened? *' }), 'stuck in a wall')
    expect(send).toBeEnabled()
    const email = screen.getByRole('textbox', { name: 'Email (optional)' })
    await userEvent.type(email, 'player')
    await userEvent.tab()
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a valid email')
    expect(send).toBeDisabled()
    await userEvent.type(email, '@example.com')
    await userEvent.click(screen.getByRole('checkbox', { name: "Attach this session's logs" }))
    await userEvent.click(send)
    expect(await screen.findByRole('dialog', { name: 'Report sent' })).toBeInTheDocument()
    const line = vi.mocked(session.runDebugCommand).mock.calls[0][0]
    expect(line.startsWith('/bug_report ')).toBe(true)
    expect(payload(line)).toEqual({ message: 'stuck in a wall', contact: 'player@example.com', includeLogs: false, source: 'system' })
  })

  it('offers another try and the help page when the engine refuses', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const { session, onClose } = form(() => Promise.reject(new Error('{"refused":"this build has no bug report destination"}')))
    await userEvent.type(screen.getByRole('textbox', { name: 'What happened? *' }), 'no sound')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByRole('dialog', { name: 'Report not sent' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(screen.getByRole('textbox', { name: 'What happened? *' })).toHaveValue('no sound')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Help page' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledWith(bugReportUrl(), '_blank', 'noopener')
    expect(session.nav).not.toHaveBeenCalled()
  })
})
