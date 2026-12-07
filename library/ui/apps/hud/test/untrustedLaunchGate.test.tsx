// The launch gate's option to stop asking about the exact values shown
// (features/gate/UntrustedLaunchGate.tsx, over @explorer-core/lib/launchAllowed).
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { UntrustedParam } from '@explorer-core/hostContract'
import { allowedLaunchValues, isLaunchValueAllowed, resetLaunchAllowed } from '@explorer-core/lib/launchAllowed'
import { UntrustedLaunchGate } from '../features/gate/UntrustedLaunchGate'

const REALM: UntrustedParam = { name: 'realm', value: 'https://realm.example.test', warning: 'Starts you in a realm on this server.', canRemember: true }
const CATALYST: UntrustedParam = { name: 'catalyst', value: 'https://peer.example.test', warning: 'Points the catalyst at this server.', canRemember: true }
const SCENE_JS: UntrustedParam = { name: 'sceneJs', value: 'on', warning: 'Runs scenes in the browser.', canRemember: false }

beforeEach(() => {
  localStorage.clear()
  resetLaunchAllowed()
})

describe("the launch gate's always-allow option", () => {
  it('is out of sight until Advanced, and off', async () => {
    render(<UntrustedLaunchGate params={[REALM]} onProceed={vi.fn()} />)
    expect(screen.queryByRole('checkbox')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: /advanced/i }))
    expect(screen.getByRole('checkbox', { name: 'Always allow this exact realm on this device' })).not.toBeChecked()
  })

  it('remembers nothing when the player continues without it', async () => {
    const onProceed = vi.fn()
    render(<UntrustedLaunchGate params={[REALM]} onProceed={onProceed} />)
    await userEvent.click(screen.getByRole('button', { name: /advanced/i }))
    await userEvent.click(screen.getByRole('button', { name: /continue anyway/i }))
    expect(onProceed).toHaveBeenCalledTimes(1)
    expect(allowedLaunchValues()).toEqual([])
  })

  it('remembers nothing when it is ticked and the player exits or never continues', async () => {
    render(<UntrustedLaunchGate params={[REALM]} onProceed={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: /advanced/i }))
    await userEvent.click(screen.getByRole('checkbox'))
    expect(screen.getByRole('checkbox')).toBeChecked()
    expect(allowedLaunchValues()).toEqual([])
  })

  it('remembers the exact values shown once ticked and continued', async () => {
    const onProceed = vi.fn()
    render(<UntrustedLaunchGate params={[REALM, CATALYST]} onProceed={onProceed} />)
    await userEvent.click(screen.getByRole('button', { name: /advanced/i }))
    await userEvent.click(screen.getByRole('checkbox', { name: 'Always allow these exact values on this device: realm, catalyst' }))
    await userEvent.click(screen.getByRole('button', { name: /continue anyway/i }))
    expect(onProceed).toHaveBeenCalledTimes(1)
    expect(allowedLaunchValues()).toEqual([
      ['realm', 'https://realm.example.test'],
      ['catalyst', 'https://peer.example.test']
    ])
    expect(isLaunchValueAllowed({ ...REALM, value: 'https://other.example.test' })).toBe(false)
  })

  it('names only the rows it covers, and leaves the others asking', async () => {
    render(<UntrustedLaunchGate params={[SCENE_JS, REALM]} onProceed={vi.fn()} />)
    await userEvent.click(screen.getByRole('button', { name: /advanced/i }))
    await userEvent.click(screen.getByRole('checkbox', { name: 'Always allow this exact realm on this device' }))
    await userEvent.click(screen.getByRole('button', { name: /continue anyway/i }))
    expect(allowedLaunchValues()).toEqual([['realm', 'https://realm.example.test']])
  })

  it('is not offered when no row can be remembered', async () => {
    const onProceed = vi.fn()
    render(<UntrustedLaunchGate params={[SCENE_JS]} onProceed={onProceed} />)
    await userEvent.click(screen.getByRole('button', { name: /advanced/i }))
    expect(screen.queryByRole('checkbox')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: /continue anyway/i }))
    expect(onProceed).toHaveBeenCalledTimes(1)
    expect(allowedLaunchValues()).toEqual([])
  })
})
