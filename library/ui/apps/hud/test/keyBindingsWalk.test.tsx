// The walk action's row is named by host: the web toggles walking (the movement scene flips it on
// each press, so Ctrl is not held when W closes a browser tab), the native client holds the key.
// The label is fixed when the tab's module loads, so each case loads it afresh for its host.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import type { BindingsState } from '../features/session/useEngineSession'

let native = false
vi.mock('@hud-host', async (importOriginal) => ({ ...(await importOriginal<object>()), isNativeHud: () => native }))

// The first load transforms the tab's whole import graph; later loads only evaluate it again.
beforeAll(() => import('../features/settings/KeyBindingsTab'), 30_000)

afterEach(() => {
  cleanup()
  native = false
})

async function renderTab(nativeHud: boolean): Promise<void> {
  native = nativeHud
  vi.resetModules()
  const { KeyBindingsTab } = await import('../features/settings/KeyBindingsTab')
  const bindings: BindingsState = { list: [], set: vi.fn(), reset: vi.fn(), capture: vi.fn() }
  render(<KeyBindingsTab bindings={bindings} />)
}

describe('the walk action in the key bindings', () => {
  it('is a toggle on the web', async () => {
    await renderTab(false)
    expect(screen.getByRole('button', { name: 'Add a binding for Toggle Walk' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add a binding for Walk' })).toBeNull()
  })

  it('is held on the desktop', async () => {
    await renderTab(true)
    expect(screen.getByRole('button', { name: 'Add a binding for Walk' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add a binding for Toggle Walk' })).toBeNull()
  })
})
