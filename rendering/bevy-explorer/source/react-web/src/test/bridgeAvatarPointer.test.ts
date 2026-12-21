import { describe, expect, it, vi } from 'vitest'
import type { PageToScene } from '@explorer-core/engine/protocol'

const getEntitiesWith = vi.hoisted(() => vi.fn())
const onPointerDown = vi.hoisted(() => vi.fn())
const removeOnPointerDown = vi.hoisted(() => vi.fn())
vi.mock('../../bridge-scene/node_modules/@dcl/sdk/ecs.js', () => ({
  engine: { getEntitiesWith },
  PlayerIdentityData: { getOrNull: () => null },
  pointerEventsSystem: { onPointerDown, removeOnPointerDown },
  InputAction: { IA_POINTER: 1 }
}))
vi.mock('../../bridge-scene/node_modules/@dcl/sdk/players/index.js', () => ({ getPlayer: () => ({ userId: '0xme' }) }))

const { registerAvatarPointer } = await import('../../bridge-scene/src/domains/avatarPointer')

/** The avatar pointer domain on a fake bridge: its rescan and the page's messages. */
function bridge(): { tick: () => void; page: (msg: PageToScene) => void } {
  const systems: Array<(dt: number) => void> = []
  const handlers = new Map<string, (msg: PageToScene) => void>()
  registerAvatarPointer(
    { send: vi.fn(), on: (kind, handler) => handlers.set(kind, handler as never), push: (system) => systems.push(system) },
    () => ({ passportDisabled: new Set(), pulseAbsent: new Set(), moderated: new Set() })
  )
  return {
    tick: () => systems.forEach((system) => system(1)),
    page: (msg) => handlers.get(msg.kind)!(msg)
  }
}

const attached = (): number[] => onPointerDown.mock.calls.map(([target]) => target.entity)
const detached = (): number[] => removeOnPointerDown.mock.calls.map(([entity]) => entity)

describe('"Show Profile" on avatars while the HideUi key hides the Explorer HUD (bridge)', () => {
  it('detaches at the press, attaches to no avatar while hidden, and comes back when shown', () => {
    getEntitiesWith.mockReturnValue([[1, { address: '0xA' }], [2, { address: '0xB' }]])
    const b = bridge()
    b.tick()
    expect(attached()).toEqual([1, 2])
    expect(onPointerDown.mock.calls[0][0].opts.hoverText).toBe('Show Profile')

    b.page({ kind: 'hudHidden', hidden: true })
    expect(detached()).toEqual([1, 2])
    // a player who arrives while the HUD is hidden gets no "Show Profile" either
    getEntitiesWith.mockReturnValue([[1, { address: '0xA' }], [2, { address: '0xB' }], [3, { address: '0xC' }]])
    b.tick()
    expect(attached()).toEqual([1, 2])

    b.page({ kind: 'hudHidden', hidden: false })
    expect(attached()).toEqual([1, 2, 1, 2, 3])
  })
})
