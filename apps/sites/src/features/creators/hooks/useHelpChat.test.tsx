// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { INTERCOM_WIDGET_URL } from '../../help/intercom'
import { useHelpChat } from './useHelpChat'

vi.hoisted(() =>
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshReg$: () => {},
    $RefreshSig$: () => (type: unknown) => type
  })
)

const idle = vi.hoisted(() => ({ run: [] as (() => void)[], cancelled: 0 }))
vi.mock('@/data/lib/creators/idle', () => ({
  afterLoadIdle: (callback: () => void) => {
    idle.run.push(callback)
    return () => {
      idle.cancelled++
    }
  }
}))
vi.mock('@/data/lib/auth/context', () => ({ useAuth: () => ({ address: WALLET }) }))
const root = vi.hoisted(() => ({ data: undefined as { intercomAppId?: string } | undefined }))
vi.mock('react-router', () => ({ useRouteLoaderData: (id: string) => (id === 'root' ? root.data : undefined) }))

const APP_ID = 'app-example123'
const WALLET = vi.hoisted(() => '0x' + 'ab'.repeat(20))

type IntercomWindow = Window & { Intercom?: (...args: unknown[]) => void; intercomSettings?: unknown }
const win = window as IntercomWindow

function Chat({ raised = false }: { raised?: boolean }) {
  useHelpChat(raised)
  return null
}

const scripts = () => Array.from(document.querySelectorAll<HTMLScriptElement>('script[data-intercom]'))
const goIdle = () => act(() => idle.run.forEach(run => run()))

let intercom: ReturnType<typeof vi.fn<(...args: unknown[]) => void>>

beforeEach(() => {
  root.data = { intercomAppId: APP_ID }
  idle.run = []
  idle.cancelled = 0
  intercom = vi.fn()
})

afterEach(() => {
  cleanup()
  for (const script of scripts()) script.remove()
  delete win.Intercom
  delete win.intercomSettings
})

function loadScript() {
  win.Intercom = intercom
  scripts()[0]!.dispatchEvent(new Event('load'))
}

describe('useHelpChat', () => {
  it('should not load the widget before the page is idle', () => {
    render(<Chat />)
    expect(scripts()).toHaveLength(0)
  })

  it('should boot the launcher with the wallet once the page is idle', async () => {
    render(<Chat />)
    goIdle()
    expect(scripts().map(s => s.src)).toEqual([`${INTERCOM_WIDGET_URL}${APP_ID}`])
    loadScript()
    await waitFor(() =>
      expect(intercom).toHaveBeenCalledWith('boot', { app_id: APP_ID, alignment: 'right', vertical_padding: 20, Wallet: WALLET })
    )
  })

  it('should lift the launcher above the bottom controls of a full-screen page', async () => {
    render(<Chat raised />)
    goIdle()
    loadScript()
    await waitFor(() => expect(intercom).toHaveBeenCalledWith('boot', expect.objectContaining({ vertical_padding: 84 })))
  })

  it.each([[{ intercomAppId: '' }], [undefined]])('should load nothing without a workspace (root data %j)', data => {
    root.data = data
    render(<Chat />)
    goIdle()
    expect(scripts()).toHaveLength(0)
  })

  it('should shut the launcher down and stop waiting when the page leaves', async () => {
    const { unmount } = render(<Chat />)
    goIdle()
    loadScript()
    await waitFor(() => expect(intercom).toHaveBeenCalledWith('boot', expect.anything()))
    unmount()
    expect(intercom).toHaveBeenLastCalledWith('shutdown')
    expect(idle.cancelled).toBe(1)
  })
})
