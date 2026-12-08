// The walk action's row is named by host: the web toggles walking (the movement scene flips it on
// each press, so Ctrl is not held when W closes a browser tab), the native client holds the key.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import type { BindingEntry } from '@explorer-core/engine/protocol'
import type { BindingsState } from '../features/session/useEngineSession'

let native = false
vi.mock('@hud-host', async (importOriginal) => ({ ...(await importOriginal<object>()), isNativeHud: () => native }))

const { KeyBindingsTab, conflictsFor } = await import('../features/settings/KeyBindingsTab')

afterEach(() => {
  cleanup()
  native = false
})

// A fresh table per case: the conflict index is cached per table.
const walkAndJumpOnKeyC = (): BindingEntry[] => [
  [{ Scene: 'IaWalk' }, ['KeyC']],
  [{ Scene: 'IaJump' }, ['KeyC']]
]

function renderTab(): void {
  const bindings: BindingsState = { list: [], set: vi.fn(), reset: vi.fn(), capture: vi.fn() }
  render(<KeyBindingsTab bindings={bindings} />)
}

describe('the walk action in the key bindings', () => {
  it('is a toggle on the web', () => {
    renderTab()
    expect(screen.getByRole('button', { name: 'Add a binding for Toggle Walk' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add a binding for Walk' })).toBeNull()
  })

  it('is held on the desktop', () => {
    native = true
    renderTab()
    expect(screen.getByRole('button', { name: 'Add a binding for Walk' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add a binding for Toggle Walk' })).toBeNull()
  })

  it('is named a toggle in the conflict warning on the web', () => {
    expect(conflictsFor(walkAndJumpOnKeyC(), { Scene: 'IaJump' }, 'KeyC')).toEqual(['Toggle Walk'])
  })

  it('is named Walk in the conflict warning on the desktop', () => {
    native = true
    expect(conflictsFor(walkAndJumpOnKeyC(), { Scene: 'IaJump' }, 'KeyC')).toEqual(['Walk'])
  })
})
