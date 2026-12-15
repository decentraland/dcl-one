import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { bugReportUrl, type BugReportResult } from '@explorer-core/lib/bugReport'
import { PopupHost, closeTopPopup, hasOpenPopup, resetPopups } from '../../design/popups'
import { BugReportDialog, openBugReport } from '../../features/bugReport/BugReportDialog'
import { DebugPanelHost } from '../../features/debug/DebugPanel'
import { requestDebugPanel } from '../../features/debug/useDebugPanel'
import { SceneLoadingOverlay } from '../../features/session/SceneLoadingOverlay'
import { SessionProvider } from '../../features/session/SessionContext'
import { fakeSession } from '../harness'

const native = vi.hoisted(() => ({ on: false }))
vi.mock('@hud-host', async (original) => ({ ...(await original<object>()), isNativeHud: () => native.on }))

// The form the Report Bug entries open, against a session whose engine answers as
// `SystemApi::SendBugReport` does: sent, refused or failed.
function form(answer: () => Promise<BugReportResult>) {
  const session = fakeSession()
  session.sendBugReport = vi.fn(answer)
  const onClose = vi.fn()
  render(
    <SessionProvider value={session}>
      <BugReportDialog source="system" onClose={onClose} />
    </SessionProvider>
  )
  return { session, onClose }
}

const description = () => screen.getByRole('textbox', { name: 'What happened?' })
const sent = async (): Promise<BugReportResult> => ({ status: 'sent', id: 'e1' })
const failed = async (): Promise<BugReportResult> => ({ status: 'failed', reason: 'Sentry answered 503' })

afterEach(() => {
  native.on = false
  resetPopups()
  vi.restoreAllMocks()
})

describe('Bug report form', () => {
  it('sends only with a description and a valid or empty email, and says it is sending', async () => {
    let answer: (result: BugReportResult) => void = () => {}
    const { session } = form(() => new Promise((resolve) => { answer = resolve }))
    const send = screen.getByRole('button', { name: 'Send' })
    expect(send).toBeDisabled()
    await userEvent.type(description(), 'stuck in a wall')
    expect(send).toBeEnabled()
    const email = screen.getByRole('textbox', { name: /^Email/ })
    await userEvent.type(email, 'player')
    // Send stays available and explains what holds the report back
    await userEvent.click(send)
    expect(session.sendBugReport).not.toHaveBeenCalled()
    expect(screen.getByText('Enter a valid email, or leave it empty.')).toBeInTheDocument()
    expect(email).toHaveAttribute('aria-invalid', 'true')
    expect(email).toHaveFocus()
    await userEvent.type(email, '@example.com')
    await userEvent.click(screen.getByRole('checkbox', { name: 'Attach session details and logs' }))
    await userEvent.click(send)
    expect(screen.getByText('Sending the report…')).toHaveAttribute('role', 'status')
    // marked disabled but still focusable, so focus stays in the dialog while the rest is disabled
    const busy = screen.getByRole('button', { name: 'Sending…' })
    expect(busy).toHaveAttribute('aria-disabled', 'true')
    expect(busy).toHaveFocus()
    await userEvent.click(busy)
    expect(session.sendBugReport).toHaveBeenCalledTimes(1)
    expect(session.sendBugReport).toHaveBeenCalledWith({
      message: 'stuck in a wall',
      contact: 'player@example.com',
      includeSessionDetails: false,
      source: 'system'
    })
    await act(async () => answer({ status: 'sent', id: 'e1' }))
    expect(screen.getByRole('dialog', { name: 'Report sent' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Done' })).toHaveFocus()
  })

  it('leaves out an empty email and attaches the session details by default', async () => {
    const { session } = form(sent)
    await userEvent.type(description(), 'no sound')
    await userEvent.type(screen.getByRole('textbox', { name: /^Email/ }), '   ')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(session.sendBugReport).toHaveBeenCalledWith({ message: 'no sound', includeSessionDetails: true, source: 'system' })
  })

  it('offers another try and the help page when sending fails', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const { session, onClose } = form(failed)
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
    const { session } = form(async () => ({ status: 'refused', reason: 'this build has no bug report destination' }))
    await userEvent.type(description(), 'no sound')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Report not sent' }))
    expect(dialog.queryByRole('button', { name: 'Try again' })).toBeNull()
    await userEvent.click(dialog.getByRole('button', { name: 'Help page' }))
    // the fake session is signed out
    expect(session.nav).toHaveBeenCalledWith('support', { preAuth: true })
    expect(open).not.toHaveBeenCalled()
  })
})

describe('Bug report popup', () => {
  function host(answer: () => Promise<BugReportResult> = sent) {
    const session = fakeSession()
    session.sendBugReport = vi.fn(answer)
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

  it('still asks on the failed screen, which keeps the text for another try', async () => {
    host(failed)
    act(() => openBugReport('system'))
    await userEvent.type(await screen.findByRole('textbox', { name: 'What happened?' }), 'lag')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    await screen.findByRole('dialog', { name: 'Report not sent' })
    await userEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(await screen.findByRole('dialog', { name: 'Discard this report?' })).toBeInTheDocument()
  })

  it('cannot be closed while the report is being sent', async () => {
    let answer: (result: BugReportResult) => void = () => {}
    host(() => new Promise((resolve) => { answer = resolve }))
    act(() => openBugReport('system'))
    await userEvent.type(await screen.findByRole('textbox', { name: 'What happened?' }), 'lag')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull()
    act(() => closeTopPopup())
    expect(screen.getByRole('dialog', { name: 'Report a bug' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'Discard this report?' })).toBeNull()
    await act(async () => answer({ status: 'sent', id: 'e1' }))
    expect(screen.getByRole('dialog', { name: 'Report sent' })).toBeInTheDocument()
  })

  it('goes to the help page from the failed screen without asking, and closes', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    host(failed)
    act(() => openBugReport('system'))
    await userEvent.type(await screen.findByRole('textbox', { name: 'What happened?' }), 'lag')
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Help page' }))
    expect(screen.queryByRole('dialog', { name: 'Discard this report?' })).toBeNull()
    expect(open).toHaveBeenCalledWith(bugReportUrl(), '_blank', 'noopener')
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

  it("opens from the loading screen's bug button", async () => {
    host()
    render(<SceneLoadingOverlay scene={null} progress={10} />)
    await userEvent.click(screen.getByRole('button', { name: 'Report a bug' }))
    expect(await screen.findByRole('dialog', { name: 'Report a bug' })).toBeInTheDocument()
  })
})
