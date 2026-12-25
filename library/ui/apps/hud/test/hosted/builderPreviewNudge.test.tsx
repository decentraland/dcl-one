// DOMAIN: /create's note that a previewed builder collection changed. The shell relays it from the
// /create tab as `bevy-shell:builder-preview`, and the page passes the id on to the bridge scene.

import { describe, expect, it, vi } from 'vitest'
import { act } from '@testing-library/react'
import { renderSession } from '../harness'

const shell = vi.hoisted(() => ({ handlers: new Map<string, (message: Record<string, unknown>) => void>() }))
vi.mock('@explorer-core/lib/shell', () => ({
  inShell: true,
  postToShell: vi.fn(),
  shellRequest: vi.fn(async () => null),
  onShellMessage: (type: string, handler: (message: Record<string, unknown>) => void) => {
    shell.handlers.set(type, handler)
    return () => shell.handlers.delete(type)
  }
}))

describe('a builder collection saved in /create', () => {
  it('asks the bridge to list it again, and drops a note with no id', () => {
    const h = renderSession()
    const relay = (message: Record<string, unknown>): void => act(() => shell.handlers.get('bevy-shell:builder-preview')?.({ type: 'bevy-shell:builder-preview', ...message }))
    relay({ collectionId: '0f5e3c8a-1b2c-4d5e-8f90-a1b2c3d4e5f6' })
    relay({ collectionId: 7 })
    expect(h.driver.sentOf('builderCollectionChanged')).toEqual([
      { kind: 'builderCollectionChanged', collectionId: '0f5e3c8a-1b2c-4d5e-8f90-a1b2c3d4e5f6' }
    ])
  })
})
