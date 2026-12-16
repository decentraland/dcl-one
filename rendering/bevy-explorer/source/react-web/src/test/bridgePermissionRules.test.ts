// The bridge scene's permission rules: what it reads for the list, portables included, and what a
// rewritten rule stores for a scene and for a portable.
import { beforeEach, describe, it, expect, vi } from 'vitest'
import type { PageToScene } from '@explorer-core/engine/protocol'

vi.mock('../../bridge-scene/src/system-helpers', () => ({ relay: vi.fn() }))
vi.mock('~system/Runtime', () => ({ getRealm: async () => ({ realmInfo: { baseUrl: 'https://realm.example' } }) }))
const api = vi.hoisted(() => ({
  liveSceneInfo: vi.fn(),
  getPermanentPermissions: vi.fn(async ({ level, value }: { level: string; value?: string }) => [{ ty: `${level}:${value ?? ''}`, allow: 'Deny' }]),
  setPermanentPermission: vi.fn()
}))
vi.mock('../../bridge-scene/src/bevy-api', () => ({ BevyApi: api }))

const { registerPermissions } = await import('../../bridge-scene/src/domains/permissions')

function bridge(): { sent: unknown[]; receive: (msg: PageToScene) => Promise<void> } {
  const sent: unknown[] = []
  const on = new Map<string, (msg: PageToScene) => void | Promise<void>>()
  registerPermissions({
    send: (msg) => sent.push(msg),
    on: (kind, handler) => on.set(kind, handler as (msg: PageToScene) => void),
    push: () => undefined
  })
  return { sent, receive: async (msg) => await on.get(msg.kind)?.(msg) }
}

const deny = (ty: string): unknown => ({ ty, allow: 'Deny' })

describe('bridge permission rules', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    api.liveSceneInfo.mockResolvedValue([
      { hash: 'bafkscene', title: 'Plaza', isPortable: false, isSuper: false },
      { hash: 'bafkhud', title: 'HUD', isPortable: true, isSuper: true },
      { hash: 'bafkjetpack', title: 'Jetpack', isPortable: true, isSmartWearable: true, isSuper: false },
      { hash: 'b64-movement', title: 'Movement', isPortable: true, isSmartWearable: false, isSuper: false }
    ])
  })

  it("answers with the scene's, the realm's and the global rules, and each portable's but a super-user scene's", async () => {
    const b = bridge()
    await b.receive({ kind: 'getPermissionRules', scene: 'bafkscene' })
    expect(b.sent).toEqual([
      {
        kind: 'permissionRules',
        scene: 'bafkscene',
        realm: 'https://realm.example',
        rules: { scene: [deny('Scene:bafkscene')], realm: [deny('Realm:https://realm.example')], global: [deny('Global:')] },
        portables: [
          { scene: 'bafkjetpack', sceneName: 'Jetpack', kind: 'smartWearable', rules: [deny('Scene:bafkjetpack')] },
          { scene: 'b64-movement', sceneName: 'Movement', kind: 'scene', rules: [deny('Scene:b64-movement')] }
        ]
      }
    ])
  })

  it('reads no scene rule where the player stands in no scene', async () => {
    const b = bridge()
    await b.receive({ kind: 'getPermissionRules' })
    expect(b.sent).toMatchObject([{ rules: { scene: [] }, portables: [{ scene: 'bafkjetpack' }, { scene: 'b64-movement' }] }])
  })

  it('still answers with the other rules when the live scenes cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementationOnce(() => undefined)
    api.liveSceneInfo.mockRejectedValueOnce(new Error('closed'))
    const b = bridge()
    await b.receive({ kind: 'getPermissionRules', scene: 'bafkscene' })
    expect(b.sent).toMatchObject([{ rules: { scene: [deny('Scene:bafkscene')] }, portables: [] }])
  })

  it("a 'visit' answer clears the realm's rule for a scene, and leaves it alone for a portable", async () => {
    const b = bridge()
    const levels = (): string[] => api.setPermanentPermission.mock.calls.map(([body]) => body.level)
    await b.receive({ kind: 'permissionRule', ty: 'OpenUrl', level: 'visit', allow: true, scene: 'bafkscene', realm: 'https://realm.example' })
    expect(levels()).toEqual(['Scene', 'Realm', 'Global'])
    api.setPermanentPermission.mockClear()
    await b.receive({ kind: 'permissionRule', ty: 'OpenUrl', level: 'visit', allow: true, scene: 'bafkjetpack' })
    expect(levels()).toEqual(['Scene', 'Global'])
  })

  it('stores no scene or realm rule without a scene or a realm to store it for', async () => {
    const b = bridge()
    await b.receive({ kind: 'permissionRule', ty: 'OpenUrl', level: 'scene', allow: true, realm: 'https://realm.example' })
    await b.receive({ kind: 'permissionRule', ty: 'OpenUrl', level: 'realm', allow: true, scene: 'bafkjetpack' })
    expect(api.setPermanentPermission).not.toHaveBeenCalled()
    await b.receive({ kind: 'permissionRule', ty: 'OpenUrl', level: 'global', allow: false })
    expect(api.setPermanentPermission).toHaveBeenCalledExactlyOnceWith({ level: 'Global', value: undefined, ty: 'OpenUrl', allow: 'Deny' })
  })
})
