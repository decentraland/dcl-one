import { afterEach, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { FakeDriver } from '@hud/test/harness'
import { HudApp } from '@hud/App'
import { resetPopups } from '@hud/design'

// Use the bridge driver to exercise the shared HUD without probing WebGPU.
vi.mock('@hud-host', async (original) => ({
  ...await original<typeof import('@hud-host')>(),
  isNativeHud: () => true,
  bootMode: () => ({ hideHud: true, autoLogin: null, systemScene: null })
}))

afterEach(resetPopups)

it('shows a cold link refusal through the bridge even when chat is hidden', async () => {
  const driver = new FakeDriver()
  render(<HudApp createBridgeClient={() => driver} createEngineDriver={() => driver} ShopPage={() => null} />)
  await waitFor(() => expect(driver.calls).toContain('getPreviousLogin'))
  driver.emit({ kind: 'worldEntryRefused', message: 'No access to this World' })
  expect(await screen.findByText('No access to this World')).toBeInTheDocument()
  expect(screen.getByRole('dialog', { name: "Can't travel there" })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'OK' }))
  await waitFor(() => expect(screen.queryByText('No access to this World')).not.toBeInTheDocument())
})
