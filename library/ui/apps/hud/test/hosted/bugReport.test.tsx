import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { bugReportUrl } from '@explorer-core/lib/bugReport'
import { PopupHost, hasOpenPopup, resetPopups } from '../../design/popups'
import { BugReportDialog, openBugReport } from '../../features/bugReport/BugReportDialog'
import { DebugPanelHost } from '../../features/debug/DebugPanel'
import { requestDebugPanel } from '../../features/debug/useDebugPanel'
import { SessionProvider } from '../../features/session/SessionContext'
import { fakeSession } from '../harness'

const native = vi.hoisted(() => ({ on: false }))
vi.mock('@hud-host', async (original) => ({ ...(await original<object>()), isNativeHud: () => native.on }))

// The form the Report Bug entries open, against an engine console that answers as `/bug_report`
// does (BugReportResult), refuses or is not there.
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
const description = () => screen.getByRole('textbox', { name: 'What happened?' })
const sent = async () => '{"status":"sent","id":"e1"}'

afterEach(() => {
  native.on = false
  resetPopups()
  vi.restoreAllMocks()
})

describe('Bug report form', () => {
  it('sends only with a description and a valid or empty email, and says it is sending', async () => {
    let answer: (reply: string) => void = () => {}
    const { session } = form(() => new Promise((resolve) => { answer = resolve }))
    const send = screen.getByRole('button', { name: 'Send' })
    expect(send).toBeDisabled()
    await userEvent.type(description(), 'stuck in a wall')
    expect(send).toBeEnabled()
    const email = screen.getByRole('textbox', { name: /^Email/ })
    await userEvent.type(email, 'player')
    await userEvent.tab()
    expect(screen.getByText('Enter a valid email, or leave it empty.')).toBeInTheDocument()
    expect(email).toHaveAttribute('aria-invalid', 'true')
    expect(send).toBeDisabled()
    await userEvent.type(email, '@example.com')
    await userEvent.click(screen.getByRole('checkbox', { name: 'Attach session details and logs' }))
    await userEvent.click(send)
    expect(screen.getByText('Sending the report…')).toHaveAttribute('role', 'status')
    expect(screen.getByRole('button', { name: 'Sending…' })).toBeDisabled()
    const line = vi.mocked(session.runDebugCommand).mock.calls[0][0]
    expect(payload(line)).toEqual({ message: 'stuck in a wall', contact: 'player@example.com', includeLogs: false, source: 'system' })
    await act(async () => answer('{"status":"sent","id":"e1"}'))
    expect(screen.getByRole('dialog', { name: 'Report sent' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Done' })).toHaveFocus()
  })

  it('leaves out an empty email and attaches the session details by default', async () => {
    const { session } = form(sent)
    await userEvent.type(description(), 'no sound')
    await userEvent.type(screen.getByRole('textbox', { name: /^Email/ }), '   ')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(payload(vi.mocked(session.runDebugCommand).mock.calls[0][0])).toEqual({ message: 'no sound', includeLogs: true, source: 'system' })
  })

  it('offers another try and the help page when sending fails', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const { session, onClose } = form(async () => '{"status":"failed","reason":"Sentry answered 503"}')
    await userEvent.type(description(), 'no sound')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(await screen.findByRole('dialog', { name: 'Report not sent' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(description()).toHaveValue('no sound')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Help page' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledWith(bugReportUrl(), '_blank', 'noopener')
    expect(session.nav).not.toHaveBeenCalled()
  })

  it('offers only the help page when the engine refuses, through the engine on the native host', async () => {
    native.on = true
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const { session } = form(async () => '{"status":"refused","reason":"this build has no bug report destination"}')
    await userEvent.type(description(), 'no sound')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Report not sent' }))
    expect(dialog.queryByRole('button', { name: 'Try again' })).toBeNull()
    await userEvent.click(dialog.getByRole('button', { name: 'Help page' }))
    expect(session.nav).toHaveBeenCalledWith('support')
    expect(open).not.toHaveBeenCalled()
  })
})

describe('Bug report popup', () => {
  function host() {
    const session = fakeSession()
    session.runDebugCommand = vi.fn(sent)
    render(
      <SessionProvider value={session}>
        <PopupHost />
      </SessionProvider>
    )
    return session
  }

  it('asks before Cancel discards a typed report, and closes the result freely', async () => {
    host()
    act(() => openBugReport('lobby'))
    await userEvent.type(await screen.findByRole('textbox', { name: 'What happened?' }), 'lag')
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Keep editing' }))
    expect(description()).toHaveValue('lag')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Done' }))
    expect(hasOpenPopup()).toBe(false)
  })

  it('opens from the debug panel Session section', async () => {
    const session = host()
    session.runDebugCommand = vi.fn(async (line) => (line === '/debug_panel' ? '[]' : 'false'))
    render(<DebugPanelHost session={session} />)
    act(() => requestDebugPanel('Session', vi.fn()))
    const panel = within(await screen.findByRole('dialog', { name: 'Debug panel' }))
    await userEvent.click(await panel.findByRole('button', { name: 'Report a bug' }))
    expect(await screen.findByRole('dialog', { name: 'Report a bug' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'Debug panel' })).toBeNull()
  })
})
