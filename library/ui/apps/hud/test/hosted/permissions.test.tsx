import { describe, it, expect, vi, afterEach } from 'vitest'
import { act, fireEvent, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { renderSettled, renderSession, enterAsGuest } from '../harness'
import { PermissionDialog } from '../../features/permissions/PermissionDialog'
import { Sidebar } from '../../features/sidebar/Sidebar'
import { PopupHost, resetPopups } from '../../design'
import { fakeSession } from '../harness'
import type { PermissionRequestMessage, PermissionUsedMessage } from '@explorer-core/engine/protocol'
import type { PortableInfo } from '@explorer-core/engine/generated'
import type { PermissionSubject } from '../../features/session/useEngineSession'

// the rail hides the list until its design lands; these tests keep it working for then
vi.mock('../../features/permissions/config', () => ({ PERMISSIONS_LIST_SHOWN: true }))

const REQ: PermissionRequestMessage = {
  kind: 'permissionRequest',
  id: 7,
  ty: 'ChangeRealm',
  sceneName: 'Genesis Plaza',
  scene: 'bafkscenehash',
  realm: 'https://realm-provider.decentraland.org/main',
  isPortable: false,
  additional: 'Jump to DCL Kickoff Challenge?'
}

const USED: PermissionUsedMessage = {
  kind: 'permissionUsed',
  ty: 'OpenUrl',
  sceneName: 'Genesis Plaza',
  scene: 'bafkscenehash',
  realm: 'https://realm-provider.decentraland.org/main',
  isPortable: false,
  allowed: false
}

const SCENE_INFO = { kind: 'sceneInfo', title: 'Genesis Plaza', scene: 'bafkscenehash' } as const
const RULES = { scene: [], realm: [{ ty: 'Fetch', allow: 'Allow' as const }], global: [{ ty: 'OpenUrl', allow: 'Deny' as const }] }
// a visit answer's review subject
const SUBJECT = { ty: 'OpenUrl', sceneName: 'Genesis Plaza', scene: 'bafkscenehash', realm: USED.realm, scope: 'visit', value: 'Deny' } satisfies PermissionSubject

// enter the world standing in SCENE_INFO's scene: answers, uses and rules are scoped to it
const enter = async (h: ReturnType<typeof renderSession>): Promise<void> => {
  await enterAsGuest(h)
  h.driver.emit(SCENE_INFO)
}

// DOMAIN: permissions — a scene's prompt is queued, and the user's decision is posted back.
describe('permissions domain', () => {
  it('queues an incoming permission request', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(REQ)
    expect(h.session().permissions.pending).toHaveLength(1)
    expect(h.session().permissions.pending[0]).toMatchObject({ id: 7, ty: 'ChangeRealm' })
  })

  it('a re-sent request with the same id does not double-queue', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(REQ)
    h.driver.emit(REQ)
    expect(h.session().permissions.pending).toHaveLength(1)
  })

  it('resolving "visit" posts the decision and clears the queue', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(REQ)
    act(() => h.session().permissions.resolve(7, true, 'visit'))
    expect(h.driver.last('permissionResolve')).toEqual({
      kind: 'permissionResolve',
      id: 7,
      ty: 'ChangeRealm',
      allow: true,
      level: 'visit',
      scene: 'bafkscenehash',
      realm: 'https://realm-provider.decentraland.org/main'
    })
    expect(h.session().permissions.pending).toHaveLength(0)
  })

  it('a "visit" answer is repeated for the same scene + type without queueing; other scenes still ask', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(REQ)
    act(() => h.session().permissions.resolve(7, false, 'visit'))
    h.driver.emit({ ...REQ, id: 8 })
    expect(h.session().permissions.pending).toHaveLength(0)
    expect(h.driver.last('permissionResolve')).toMatchObject({ id: 8, allow: false, level: 'visit' })
    h.driver.emit({ ...REQ, id: 9, scene: 'bafkotherhash' })
    h.driver.emit({ ...REQ, id: 10, ty: 'OpenUrl' })
    expect(h.session().permissions.pending.map((r) => r.id)).toEqual([9, 10])
  })

  it('a "visit" answer settles the scene\'s other queued requests for the type; other types stay', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(REQ)
    h.driver.emit({ ...REQ, id: 8 })
    h.driver.emit({ ...REQ, id: 9, ty: 'OpenUrl' })
    h.driver.emit({ ...REQ, id: 11, scene: 'bafkotherhash' })
    act(() => h.session().permissions.resolve(7, false, 'visit'))
    expect(h.driver.sentOf('permissionResolve').map((m) => m.id)).toEqual([7, 8])
    expect(h.driver.last('permissionResolve')).toMatchObject({ id: 8, allow: false, level: 'visit' })
    expect(h.session().permissions.pending.map((r) => r.id)).toEqual([9, 11])
    // the player clicked one refusal; the HUD gave the other
    h.driver.emit({ ...USED, ty: 'ChangeRealm' })
    h.driver.emit({ ...USED, ty: 'ChangeRealm' })
    expect(h.session().permissions.unseenDenied).toBe(1)
  })

  it('a neighbour\'s "visit" answer is kept while the player walks the current scene, and until that scene is left', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit({ ...REQ, id: 20, scene: 'bafkneighbourhash', sceneName: 'Next door' })
    act(() => h.session().permissions.resolve(20, true, 'visit'))
    // the neighbour's answer is not this scene's row
    expect(h.session().permissions.visit).toHaveLength(0)
    h.driver.emit(SCENE_INFO)
    h.driver.emit({ ...SCENE_INFO, scene: 'bafkotherhash', title: 'Across the road' })
    h.driver.emit({ ...REQ, id: 21, scene: 'bafkneighbourhash', sceneName: 'Next door' })
    expect(h.session().permissions.pending).toHaveLength(0)
    expect(h.driver.last('permissionResolve')).toMatchObject({ id: 21, allow: true, level: 'visit' })
    h.driver.emit({ ...SCENE_INFO, scene: 'bafkneighbourhash', title: 'Next door' })
    expect(h.session().permissions.visit.map((v) => v.scene)).toEqual(['bafkneighbourhash'])
    h.driver.emit(SCENE_INFO)
    h.driver.emit({ ...REQ, id: 22, scene: 'bafkneighbourhash', sceneName: 'Next door' })
    expect(h.session().permissions.pending.map((r) => r.id)).toEqual([22])
  })

  it('a "visit" answer is forgotten when the player leaves the scene or reloads it', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(REQ)
    act(() => h.session().permissions.resolve(7, true, 'visit'))
    h.driver.emit({ kind: 'sceneInfo', title: 'Genesis Plaza', scene: 'bafkscenehash' })
    h.driver.emit({ ...REQ, id: 8 })
    expect(h.session().permissions.pending).toHaveLength(0)
    h.driver.emit({ kind: 'sceneInfo', title: 'Next door', scene: 'bafkotherhash' })
    h.driver.emit({ ...REQ, id: 9 })
    expect(h.session().permissions.pending.map((r) => r.id)).toEqual([9])
    act(() => h.session().permissions.resolve(9, true, 'once'))
    h.driver.emit({ ...REQ, id: 10, scene: 'bafkotherhash' })
    act(() => h.session().permissions.resolve(10, true, 'visit'))
    act(() => h.session().chat.send('/reload'))
    h.driver.emit({ ...REQ, id: 11, scene: 'bafkotherhash' })
    expect(h.session().permissions.pending.map((r) => r.id)).toEqual([11])
  })

  it('a dismissed prompt has no row: its refusal is not counted', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(REQ)
    act(() => h.session().permissions.resolve(7, false, 'once'))
    h.driver.emit({ ...USED, ty: 'ChangeRealm' })
    expect(h.session().permissions.visit).toHaveLength(0)
    expect(h.session().permissions.triggered).toEqual([{ scene: 'bafkscenehash', ty: 'ChangeRealm', allowed: false }])
    expect(h.session().permissions.unseenDenied).toBe(0)
  })

  it('a "visit" deny is listed; the refusal the player clicked is not badged, the ones the HUD then gives are; an "Always …" answer is left to the stored rule', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(REQ)
    act(() => h.session().permissions.resolve(7, false, 'visit'))
    expect(h.session().permissions.visit).toEqual([{ ty: 'ChangeRealm', sceneName: 'Genesis Plaza', scene: 'bafkscenehash', realm: REQ.realm, allowed: false }])
    h.driver.emit({ ...USED, ty: 'ChangeRealm' })
    expect(h.session().permissions.unseenDenied).toBe(0)
    h.driver.emit({ ...REQ, id: 10 })
    expect(h.session().permissions.pending).toHaveLength(0)
    h.driver.emit({ ...USED, ty: 'ChangeRealm' })
    expect(h.session().permissions.unseenDenied).toBe(1)
    h.driver.emit({ ...REQ, id: 8, ty: 'OpenUrl' })
    act(() => h.session().permissions.resolve(8, true, 'realm'))
    expect(h.session().permissions.visit.map((v) => v.ty)).toEqual(['ChangeRealm'])
    h.driver.emit({ ...REQ, id: 9, ty: 'OpenUrl' })
    expect(h.session().permissions.pending.map((r) => r.id)).toEqual([9])
  })

  it('an "Always for Scene" deny: the clicked refusal is not badged, later refusals by the stored rule are', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(REQ)
    act(() => h.session().permissions.resolve(7, false, 'scene'))
    h.driver.emit({ ...USED, ty: 'ChangeRealm' })
    expect(h.session().permissions.unseenDenied).toBe(0)
    h.driver.emit({ ...USED, ty: 'ChangeRealm' })
    expect(h.session().permissions.unseenDenied).toBe(1)
  })

  it('dismissing ("once") and a stored-rule answer do not become visit answers', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(REQ)
    act(() => h.session().permissions.resolve(7, false, 'once'))
    h.driver.emit({ ...REQ, id: 8 })
    act(() => h.session().permissions.resolve(8, true, 'realm'))
    h.driver.emit({ ...REQ, id: 9 })
    expect(h.session().permissions.pending.map((r) => r.id)).toEqual([9])
  })

  it('a review answer replaces the visit answer: "visit" is remembered here, "Always …" is not', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(REQ)
    act(() => h.session().permissions.resolve(7, true, 'visit'))
    act(() => h.session().permissions.setRule({ ...SUBJECT, ty: 'ChangeRealm', value: 'Allow' }, false, 'visit'))
    h.driver.emit({ ...REQ, id: 8 })
    expect(h.session().permissions.pending).toHaveLength(0)
    expect(h.driver.last('permissionResolve')).toMatchObject({ id: 8, allow: false, level: 'visit' })
    act(() => h.session().permissions.setRule({ ...SUBJECT, ty: 'ChangeRealm' }, true, 'scene'))
    h.driver.emit({ ...REQ, id: 9 })
    expect(h.session().permissions.pending.map((r) => r.id)).toEqual([9])
  })

  it('a withdrawn request is dropped from the queue without a decision', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(REQ)
    h.driver.emit({ ...REQ, id: 8 })
    h.driver.emit({ kind: 'permissionWithdrawn', id: 8 })
    expect(h.session().permissions.pending.map((r) => r.id)).toEqual([7])
    expect(h.driver.last('permissionResolve')).toBeUndefined()
  })

  it('a permanent-level deny carries the chosen scope back', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(REQ)
    act(() => h.session().permissions.resolve(7, false, 'realm'))
    expect(h.driver.last('permissionResolve')).toMatchObject({ allow: false, level: 'realm' })
  })
})

describe('PermissionDialog', () => {
  it('shows the scene name + the request clause', async () => {
    await renderSettled(<PermissionDialog kind="request" request={REQ} onResolve={vi.fn()} />)
    expect(screen.getByText('Genesis Plaza')).toBeInTheDocument()
    expect(screen.getByText(/move you to a new realm/)).toBeInTheDocument()
    expect(screen.getByText('Jump to DCL Kickoff Challenge?')).toBeInTheDocument()
  })

  it('Allow resolves with the default "This visit" scope', async () => {
    const onResolve = vi.fn()
    await renderSettled(<PermissionDialog kind="request" request={REQ} onResolve={onResolve} />)
    expect(screen.getByRole('radio', { name: 'This visit' })).toBeChecked()
    await userEvent.click(screen.getByRole('button', { name: 'Allow' }))
    expect(onResolve).toHaveBeenCalledWith(true, 'visit')
  })

  it('Deny carries the selected scope', async () => {
    const onResolve = vi.fn()
    await renderSettled(<PermissionDialog kind="request" request={REQ} onResolve={onResolve} />)
    await userEvent.click(screen.getByRole('radio', { name: 'Always for Realm' }))
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }))
    expect(onResolve).toHaveBeenCalledWith(false, 'realm')
  })

  it("a portable's prompt leaves out the realm scope, which the engine reads no rule at", async () => {
    await renderSettled(<PermissionDialog kind="request" request={{ ...REQ, isPortable: true }} onResolve={vi.fn()} />)
    expect(screen.getAllByRole('radio').map((r) => r.parentElement?.textContent)).toEqual(['This visit', 'Always for Scene', 'Always for Global'])
  })
})

// DOMAIN: permissions review — what the current scene used, and rewriting its stored rules.
describe('triggered uses + badge', () => {
  it('keeps the latest outcome per type, counts refusals a stored rule decided until the list is opened', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(USED)
    h.driver.emit(USED)
    h.driver.emit({ ...USED, ty: 'Fetch', allowed: true })
    expect(h.session().permissions.triggered.map((t) => [t.ty, t.allowed])).toEqual([
      ['OpenUrl', false],
      ['Fetch', true]
    ])
    expect(h.session().permissions.unseenDenied).toBe(1)
    act(() => h.session().permissions.markSeen())
    expect(h.session().permissions.unseenDenied).toBe(0)
    h.driver.emit({ ...USED, ty: 'Teleport' })
    expect(h.session().permissions.unseenDenied).toBe(1)
    h.driver.emit({ ...USED, allowed: true })
    expect(h.session().permissions.triggered.map((t) => [t.ty, t.allowed])).toEqual([
      ['Fetch', true],
      ['Teleport', false],
      ['OpenUrl', true]
    ])
  })

  it('lists what is in force in the scene the player stands in, and drops it when it ends', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit({ ...USED, ty: 'ForceCamera', allowed: true, inForce: true })
    h.driver.emit({ ...USED, ty: 'ForceCamera', allowed: true, inForce: true })
    h.driver.emit({ ...USED, ty: 'SetLocomotion', allowed: true, inForce: true })
    // a start for a scene the player is not known to stand in yet is kept, not shown
    h.driver.emit({ ...USED, scene: 'bafkotherscene', ty: 'HideAvatarsNametags', allowed: true, inForce: true })
    expect(h.session().permissions.inForce).toEqual(['ForceCamera', 'SetLocomotion'])
    // neither a use nor a refusal: the used list and the badge are untouched
    expect(h.session().permissions.triggered).toEqual([])
    expect(h.session().permissions.unseenDenied).toBe(0)
    h.driver.emit({ ...USED, ty: 'ForceCamera', allowed: true, inForce: false })
    expect(h.session().permissions.inForce).toEqual(['SetLocomotion'])
    // the player crosses into the other scene: its start, kept until now, shows
    h.driver.emit({ ...SCENE_INFO, title: 'Next door', scene: 'bafkotherscene' })
    expect(h.session().permissions.inForce).toEqual(['HideAvatarsNametags'])
  })

  it('forgets what was in force when the bridge starts again', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit({ ...USED, ty: 'ForceCamera', allowed: true, inForce: true })
    expect(h.session().permissions.inForce).toEqual(['ForceCamera'])
    h.driver.emit({ kind: 'bridgeReady' })
    expect(h.session().permissions.inForce).toEqual([])
  })

  it('is cleared with the visit answers when the player moves to another scene or reloads', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(USED)
    h.driver.emit(REQ)
    act(() => h.session().permissions.resolve(7, true, 'visit'))
    h.driver.emit(SCENE_INFO)
    expect(h.session().permissions.triggered).toHaveLength(1)
    expect(h.session().permissions.visit).toHaveLength(1)
    h.driver.emit({ ...SCENE_INFO, title: 'Next door', scene: 'bafkotherhash' })
    expect(h.session().permissions.triggered).toHaveLength(0)
    expect(h.session().permissions.visit).toHaveLength(0)
    h.driver.emit({ ...USED, scene: 'bafkotherhash' })
    act(() => h.session().chat.send('/reload'))
    expect(h.session().permissions.triggered).toHaveLength(0)
  })

  it("is cleared, with the visit answers, by the minimap's Reload Scene as by /reload", async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(USED)
    h.driver.emit(REQ)
    act(() => h.session().permissions.resolve(7, true, 'visit'))
    h.driver.emit(SCENE_INFO)
    expect(h.session().permissions.triggered).toHaveLength(1)
    expect(h.session().permissions.visit).toHaveLength(1)
    act(() => h.session().minimap.reloadScene())
    expect(h.session().permissions.triggered).toHaveLength(0)
    expect(h.session().permissions.visit).toHaveLength(0)
    expect(h.driver.sent).toContainEqual({ kind: 'reloadScene' })
  })
})

describe('badge after the list was opened', () => {
  it('a refusal by a rule set after opening the list is badged; so is one after /reload', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(USED)
    act(() => h.session().permissions.markSeen())
    expect(h.session().permissions.unseenDenied).toBe(0)
    h.driver.emit({ ...REQ, ty: 'OpenUrl' })
    act(() => h.session().permissions.resolve(7, false, 'scene'))
    h.driver.emit(USED)
    expect(h.session().permissions.unseenDenied).toBe(0)
    h.driver.emit(USED)
    expect(h.session().permissions.unseenDenied).toBe(1)
    act(() => h.session().permissions.markSeen())
    act(() => h.session().chat.send('/reload'))
    h.driver.emit(USED)
    expect(h.session().permissions.unseenDenied).toBe(1)
  })

  it('a use reported for another scene neither badges nor highlights this one', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit({ ...USED, scene: 'bafkotherhash', sceneName: 'Next door' })
    expect(h.session().permissions.triggered).toHaveLength(0)
    expect(h.session().permissions.unseenDenied).toBe(0)
  })
})

describe('stored rules', () => {
  it('are fetched for the scene the player stands in on request, and dropped on leaving', async () => {
    const h = renderSession()
    await enter(h)
    expect(h.driver.last('getPermissionRules')).toBeUndefined()
    act(() => h.session().permissions.loadRules())
    expect(h.driver.last('getPermissionRules')).toEqual({ kind: 'getPermissionRules', scene: 'bafkscenehash' })
    h.driver.emit({ kind: 'permissionRules', scene: 'bafkotherhash', realm: '', rules: RULES, portables: [] })
    expect(h.session().permissions.rules).toBeNull()
    h.driver.emit({ kind: 'permissionRules', scene: 'bafkscenehash', realm: 'https://realm/main', rules: RULES, portables: [] })
    expect(h.session().permissions.rules).toEqual({ scene: 'bafkscenehash', realm: 'https://realm/main', rules: RULES })
    h.driver.emit({ ...SCENE_INFO, title: 'Next door', scene: 'bafkotherhash' })
    expect(h.session().permissions.rules).toBeNull()
  })

  it('setRule posts the rule, lists a "visit" answer, and refetches', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(SCENE_INFO)
    h.driver.emit(USED)
    expect(h.session().permissions.unseenDenied).toBe(1)
    act(() => h.session().permissions.setRule(SUBJECT, true, 'visit'))
    expect(h.driver.last('permissionRule')).toEqual({
      kind: 'permissionRule',
      ty: 'OpenUrl',
      level: 'visit',
      allow: true,
      scene: 'bafkscenehash',
      realm: 'https://realm-provider.decentraland.org/main'
    })
    expect(h.session().permissions.visit).toEqual([{ ty: 'OpenUrl', sceneName: 'Genesis Plaza', scene: 'bafkscenehash', realm: USED.realm, allowed: true }])
    expect(h.session().permissions.triggered).toHaveLength(0)
    expect(h.session().permissions.unseenDenied).toBe(0)
    expect(h.driver.last('getPermissionRules')).toEqual({ kind: 'getPermissionRules', scene: 'bafkscenehash' })
  })

  it('a stored scene rule → "This visit": later requests are answered here without a prompt', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(SCENE_INFO)
    h.driver.emit({ kind: 'permissionRules', scene: 'bafkscenehash', realm: REQ.realm, rules: { ...RULES, scene: [{ ty: 'ChangeRealm', allow: 'Deny' }] }, portables: [] })
    const stored = h.session().permissions.rules!
    const subject: PermissionSubject = { ty: 'ChangeRealm', sceneName: 'Genesis Plaza', scene: stored.scene, realm: stored.realm, scope: 'scene', value: 'Deny' }
    act(() => h.session().permissions.clearRule(subject))
    expect(h.driver.last('permissionRule')).toMatchObject({ ty: 'ChangeRealm', level: 'scene', allow: null })
    act(() => h.session().permissions.setRule(subject, true, 'visit'))
    h.driver.emit(REQ)
    expect(h.session().permissions.pending).toHaveLength(0)
    expect(h.driver.last('permissionResolve')).toMatchObject({ id: 7, allow: true, level: 'visit' })
  })

  it('clearRule on a visit answer forgets it without an engine write; the scene asks again', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(REQ)
    act(() => h.session().permissions.resolve(7, true, 'visit'))
    act(() => h.session().permissions.clearRule({ ...SUBJECT, ty: 'ChangeRealm' }))
    expect(h.driver.last('permissionRule')).toBeUndefined()
    expect(h.session().permissions.visit).toHaveLength(0)
    h.driver.emit({ ...REQ, id: 8 })
    expect(h.session().permissions.pending.map((r) => r.id)).toEqual([8])
  })
})

describe("a portable's answers", () => {
  const JETPACK = { scene: 'bafkjetpackhash', sceneName: 'Jetpack' }
  const ASKS: PermissionRequestMessage = { ...REQ, ...JETPACK, isPortable: true }
  const USES: PermissionUsedMessage = { ...USED, ...JETPACK, isPortable: true }
  // what a portable's row reviews: no realm
  const ROW: PermissionSubject = { ty: 'OpenUrl', ...JETPACK, scope: 'scene', value: 'Deny' }
  const list = (h: ReturnType<typeof renderSession>, scene?: string): void =>
    h.driver.emit({ kind: 'permissionRules', scene, realm: REQ.realm, rules: RULES, portables: [{ ...JETPACK, kind: 'smartWearable', rules: [{ ty: 'OpenUrl', allow: 'Deny' }] }] })
  const jetpack = (h: ReturnType<typeof renderSession>): ReturnType<typeof h.session>['permissions']['portables'][number] => h.session().permissions.portables[0]

  it('are listed under it with what it used and has in force, apart from the scene’s, wherever the player goes', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(ASKS)
    act(() => h.session().permissions.resolve(7, true, 'visit'))
    h.driver.emit(USES)
    h.driver.emit({ ...USES, ty: 'SetLocomotion', allowed: true, inForce: true })
    list(h, 'bafkscenehash')
    const listed = {
      ...JETPACK,
      kind: 'smartWearable',
      rules: [{ ty: 'OpenUrl', allow: 'Deny' }],
      visit: [{ ty: 'ChangeRealm', ...JETPACK, allowed: true }],
      triggered: [{ scene: JETPACK.scene, ty: 'OpenUrl', allowed: false }],
      inForce: ['SetLocomotion']
    }
    expect(h.session().permissions.portables).toEqual([listed])
    expect(h.session().permissions).toMatchObject({ visit: [], triggered: [], inForce: [] })
    h.driver.emit({ ...SCENE_INFO, title: 'Next door', scene: 'bafkotherhash' })
    expect(h.session().permissions.portables).toEqual([listed])
  })

  it('are fetched where the player stands in no scene, with the global rules that decide for them', async () => {
    const h = renderSession()
    await enterAsGuest(h)
    act(() => h.session().permissions.loadRules())
    expect(h.driver.last('getPermissionRules')).toEqual({ kind: 'getPermissionRules' })
    list(h)
    expect(h.session().permissions.portables).toHaveLength(1)
    expect(h.session().permissions.rules?.rules.global).toEqual(RULES.global)
    // a global rule is rewritten there without naming a scene
    act(() => h.session().permissions.setRule({ ty: 'OpenUrl', sceneName: '', realm: REQ.realm, scope: 'global', value: 'Deny' }, true, 'global'))
    expect(h.driver.last('permissionRule')).toEqual({ kind: 'permissionRule', ty: 'OpenUrl', level: 'global', allow: true, realm: REQ.realm })
  })

  it('stay, with what it used, when the parcel scene is reloaded, and go when it stops', async () => {
    const h = renderSession()
    await enter(h)
    const row: PortableInfo = { hash: JETPACK.scene, pid: 'urn:jetpack', name: 'Jetpack', kind: 'smartWearable', state: 'running', reason: null, source: 'equipped' }
    h.driver.emit({ kind: 'portables', portables: [row] })
    h.driver.emit(ASKS)
    act(() => h.session().permissions.resolve(7, true, 'visit'))
    h.driver.emit(USES)
    h.driver.emit(USED)
    list(h, 'bafkscenehash')
    act(() => h.session().minimap.reloadScene())
    expect(h.session().permissions.triggered).toEqual([])
    expect(h.session().permissions.unseenDenied).toBe(1)
    expect(jetpack(h)).toMatchObject({ visit: [{ ty: 'ChangeRealm' }], triggered: [{ ty: 'OpenUrl' }] })
    // paused by the scene, it is still loaded
    h.driver.emit({ kind: 'portables', portables: [{ ...row, state: 'blocked' }] })
    expect(jetpack(h).visit).toHaveLength(1)
    h.driver.emit({ kind: 'portables', portables: [{ ...row, hash: null, state: 'stopped' }] })
    expect(h.session().permissions.portables).toEqual([])
    expect(h.session().permissions.unseenDenied).toBe(0)
    // started again, it asks again
    h.driver.emit({ kind: 'portables', portables: [row] })
    h.driver.emit({ ...ASKS, id: 8 })
    expect(h.session().permissions.pending.map((r) => r.id)).toEqual([8])
    list(h, 'bafkscenehash')
    expect(jetpack(h)).toMatchObject({ visit: [], triggered: [] })
  })

  it('the refusal the player clicked is not badged when its report arrives in the next scene', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit({ ...ASKS, ty: 'OpenUrl' })
    act(() => h.session().permissions.resolve(7, false, 'scene'))
    h.driver.emit({ ...SCENE_INFO, title: 'Next door', scene: 'bafkotherhash' })
    h.driver.emit(USES)
    expect(h.session().permissions.unseenDenied).toBe(0)
    h.driver.emit(USES)
    expect(h.session().permissions.unseenDenied).toBe(1)
  })

  it('a stored rule is cleared and answered again for the portable, naming no realm', async () => {
    const h = renderSession()
    await enter(h)
    act(() => h.session().permissions.clearRule(ROW))
    expect(h.driver.last('permissionRule')).toEqual({ kind: 'permissionRule', ty: 'OpenUrl', level: 'scene', allow: null, scene: JETPACK.scene })
    act(() => h.session().permissions.setRule(ROW, true, 'visit'))
    expect(h.driver.last('permissionRule')).toEqual({ kind: 'permissionRule', ty: 'OpenUrl', level: 'visit', allow: true, scene: JETPACK.scene })
    h.driver.emit({ ...ASKS, ty: 'OpenUrl' })
    expect(h.session().permissions.pending).toHaveLength(0)
    expect(h.driver.last('permissionResolve')).toMatchObject({ id: 7, allow: true, level: 'visit' })
  })

  it('a visit answer is cleared without an engine write; the portable asks again', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(ASKS)
    act(() => h.session().permissions.resolve(7, true, 'visit'))
    act(() => h.session().permissions.clearRule({ ...ROW, ty: 'ChangeRealm', scope: 'visit', value: 'Allow' }))
    expect(h.driver.last('permissionRule')).toBeUndefined()
    list(h, 'bafkscenehash')
    expect(jetpack(h).visit).toEqual([])
    h.driver.emit({ ...ASKS, id: 8 })
    expect(h.session().permissions.pending.map((r) => r.id)).toEqual([8])
  })

  it('a silent refusal is badged once, apart from the scene’s of the same type, and not again in the next scene', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(USES)
    h.driver.emit(USES)
    expect(h.session().permissions.unseenDenied).toBe(1)
    h.driver.emit(USED)
    expect(h.session().permissions.unseenDenied).toBe(2)
    act(() => h.session().permissions.markSeen())
    h.driver.emit({ ...SCENE_INFO, title: 'Next door', scene: 'bafkotherhash' })
    h.driver.emit(USES)
    expect(h.session().permissions.unseenDenied).toBe(0)
  })

  it('an answer for everywhere replaces its visit answer, which no longer decides', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(ASKS)
    act(() => h.session().permissions.resolve(7, true, 'visit'))
    h.driver.emit({ ...REQ, id: 8 })
    act(() => h.session().permissions.resolve(8, false, 'global'))
    list(h, 'bafkscenehash')
    expect(jetpack(h).visit).toEqual([])
    h.driver.emit({ ...ASKS, id: 9 })
    expect(h.session().permissions.pending.map((r) => r.id)).toEqual([9])
  })

  it('a changed global rule forgets what the portable did under the old one; a changed scene rule does not', async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(USES)
    list(h, 'bafkscenehash')
    act(() => h.session().permissions.setRule({ ...SUBJECT, scope: 'scene' }, true, 'scene'))
    expect(jetpack(h).triggered).toHaveLength(1)
    act(() => h.session().permissions.clearRule({ ...SUBJECT, scope: 'global' }))
    expect(jetpack(h).triggered).toHaveLength(0)
    expect(h.session().permissions.unseenDenied).toBe(0)
  })
})

describe('reset defaults', () => {
  it("posts the reset and forgets this visit's answers and uses", async () => {
    const h = renderSession()
    await enter(h)
    h.driver.emit(REQ)
    act(() => h.session().permissions.resolve(7, true, 'visit'))
    h.driver.emit(USED)
    act(() => h.session().permissions.resetDefaults())
    expect(h.driver.last('resetPermissions')).toEqual({ kind: 'resetPermissions' })
    expect(h.session().permissions.visit).toHaveLength(0)
    expect(h.session().permissions.triggered).toHaveLength(0)
    h.driver.emit({ ...REQ, id: 8 })
    expect(h.session().permissions.pending.map((r) => r.id)).toEqual([8])
  })
})

describe('PermissionDialog review', () => {
  it('describes a visit answer and offers the same scopes, "This visit" first', async () => {
    const onRule = vi.fn()
    await renderSettled(<PermissionDialog kind="review" subject={SUBJECT} initial="visit" onRule={onRule} />)
    expect(screen.getByText(/Genesis Plaza/).parentElement?.textContent).toMatch(/may not open a url in your browser this visit/)
    expect(screen.getAllByRole('radio').map((r) => r.parentElement?.textContent)).toEqual(['This visit', 'Always for Scene', 'Always for Realm', 'Always for Global'])
    expect(screen.getByRole('radio', { name: 'This visit' })).toBeChecked()
    await userEvent.click(screen.getByRole('button', { name: 'Allow' }))
    expect(onRule).toHaveBeenCalledWith(true, 'visit')
  })

  it('a stored rule opens on its own level: "may not" for a scene rule, "Scenes …" for realm and global', async () => {
    const onRule = vi.fn()
    const { unmount } = await renderSettled(<PermissionDialog kind="review" subject={{ ...SUBJECT, scope: 'scene' }} initial="scene" onRule={onRule} />)
    expect(screen.getByText(/Genesis Plaza/).parentElement?.textContent).toMatch(/may not open a url/)
    expect(screen.getByRole('radio', { name: 'Always for Scene' })).toBeChecked()
    unmount()
    await renderSettled(<PermissionDialog kind="review" subject={{ ...SUBJECT, scope: 'global', value: 'Ask' }} initial="global" onRule={onRule} />)
    expect(screen.getByText(/Scenes ask before they open a url/)).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Always for Global' })).toBeChecked()
    await userEvent.click(screen.getByRole('button', { name: 'Allow' }))
    expect(onRule).toHaveBeenCalledWith(true, 'global')
  })
})

describe('sidebar permissions button', () => {
  afterEach(() => act(() => resetPopups()))

  it('shows the unseen refused count', async () => {
    const session = fakeSession()
    session.permissions.unseenDenied = 2
    await renderSettled(<Sidebar session={session} />)
    expect(screen.getByRole('button', { name: 'Scene permissions' }).textContent).toBe('2')
  })

  it('lists visit answers; a click clears the answer and opens the review dialog', async () => {
    const session = fakeSession()
    session.permissions.visit = [{ ty: 'Fetch', sceneName: 'Genesis Plaza', scene: 'bafkscenehash', realm: USED.realm, allowed: true }, { ...SUBJECT, allowed: false }]
    await renderSettled(
      <>
        <Sidebar session={session} />
        <PopupHost />
      </>
    )
    await userEvent.click(screen.getByRole('button', { name: 'Scene permissions' }))
    const rows = screen.getAllByRole('button', { name: /open a url|fetch data/ }).map((b) => b.textContent)
    expect(rows).toEqual(['fetch data from a remote serveralways', 'open a url in your browsernever'])
    await userEvent.click(screen.getByRole('button', { name: /open a url in your browser/ }))
    expect(session.permissions.clearRule).toHaveBeenCalledWith(SUBJECT)
    expect(screen.queryByRole('dialog', { name: 'Scene permissions' })).toBeNull()
    expect(screen.getByRole('alertdialog', { name: 'Scene permission review' })).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'This visit' })).toBeChecked()
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }))
    expect(session.permissions.setRule).toHaveBeenCalledWith(SUBJECT, false, 'visit')
  })

  it('opening the list marks the badge seen and loads the rules; a rule row clears the rule and opens the review on its level', async () => {
    const session = fakeSession()
    session.permissions.rules = { scene: 'bafkscenehash', realm: USED.realm, rules: RULES }
    await renderSettled(
      <>
        <Sidebar session={session} />
        <PopupHost />
      </>
    )
    await userEvent.click(screen.getByRole('button', { name: 'Scene permissions' }))
    expect(session.permissions.markSeen).toHaveBeenCalledOnce()
    expect(session.permissions.loadRules).toHaveBeenCalledOnce()
    expect(screen.getByText('Saved for this realm')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /open a url in your browser/ }))
    const subject = { ty: 'OpenUrl', sceneName: '', scene: 'bafkscenehash', realm: USED.realm, scope: 'global', value: 'Deny' }
    expect(session.permissions.clearRule).toHaveBeenCalledWith(subject)
    expect(screen.getByText(/Scenes may not open a url/)).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Always for Global' })).toBeChecked()
    await userEvent.click(screen.getByRole('button', { name: 'Allow' }))
    expect(session.permissions.setRule).toHaveBeenCalledWith(subject, true, 'global')
  })

  it('highlights the row in force for a permission the scene used: a visit answer over any rule', async () => {
    const session = fakeSession()
    session.permissions.rules = { scene: 'bafkscenehash', realm: USED.realm, rules: { ...RULES, scene: [{ ty: 'OpenUrl', allow: 'Allow' }] } }
    session.permissions.triggered = [{ ty: 'OpenUrl', allowed: false }, { ty: 'Fetch', allowed: true }]
    const { rerender } = await renderSettled(<Sidebar session={session} />)
    await userEvent.click(screen.getByRole('button', { name: 'Scene permissions' }))
    const hits = (): string[] => screen.getAllByRole('button', { name: /open a url|fetch data/ }).filter((b) => b.hasAttribute('data-hit')).map((b) => b.textContent)
    // the scene rule shadows the global one; the realm Fetch rule is the one in force for Fetch
    expect(hits()).toEqual(['open a url in your browseralways', 'fetch data from a remote serveralways'])
    session.permissions.visit = [{ ...SUBJECT, allowed: false }]
    rerender(<Sidebar session={{ ...session, permissions: { ...session.permissions } }} />)
    expect(hits()).toEqual(['open a url in your browsernever', 'fetch data from a remote serveralways'])
  })

  it('lists what is in force first; a click opens the review on the scene rule without clearing anything', async () => {
    const session = fakeSession()
    session.permissions.inForce = ['ForceCamera']
    session.permissions.visit = [{ ...SUBJECT, allowed: false }]
    session.permissions.rules = { scene: 'bafkscenehash', realm: USED.realm, rules: RULES }
    await renderSettled(
      <>
        <Sidebar session={session} />
        <PopupHost />
      </>
    )
    await userEvent.click(screen.getByRole('button', { name: 'Scene permissions' }))
    const list = screen.getByRole('dialog', { name: 'Scene permissions' }).textContent ?? ''
    const at = (text: string): number => list.indexOf(text)
    expect(at('In force now')).toBeGreaterThan(-1)
    expect(at('In force now')).toBeLessThan(at('This visit'))
    expect(at('This visit')).toBeLessThan(at('Saved for this realm'))
    expect(screen.getByText(/from your next visit/)).toBeInTheDocument()
    const row = screen.getByRole('button', { name: /active$/ })
    expect(row).toHaveAttribute('data-in-force')
    await userEvent.click(row)
    expect(session.permissions.clearRule).not.toHaveBeenCalled()
    expect(screen.getByRole('alertdialog', { name: 'Scene permission review' })).toBeInTheDocument()
    // a stored rule only: "This visit" would forget the rules of every level
    expect(screen.queryByRole('radio', { name: 'This visit' })).toBeNull()
    expect(screen.getByRole('radio', { name: 'Always for Scene' })).toBeChecked()
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }))
    const subject = { ty: 'ForceCamera', sceneName: '', scene: 'bafkscenehash', realm: USED.realm, scope: 'scene', value: 'Allow' }
    expect(session.permissions.setRule).toHaveBeenCalledWith(subject, false, 'scene')
  })

  it('an in-force row opens the review on what the scene rule already says', async () => {
    const session = fakeSession()
    session.permissions.inForce = ['ForceCamera']
    session.permissions.rules = { scene: 'bafkscenehash', realm: USED.realm, rules: { scene: [{ ty: 'ForceCamera', allow: 'Deny' }], realm: [], global: [] } }
    await renderSettled(
      <>
        <Sidebar session={session} />
        <PopupHost />
      </>
    )
    await userEvent.click(screen.getByRole('button', { name: 'Scene permissions' }))
    await userEvent.click(screen.getByRole('button', { name: /active$/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Allow' }))
    const subject = { ty: 'ForceCamera', sceneName: '', scene: 'bafkscenehash', realm: USED.realm, scope: 'scene', value: 'Deny' }
    expect(session.permissions.setRule).toHaveBeenCalledWith(subject, true, 'scene')
  })

  it("lists a portable's rows under its name, before the rules for everywhere; a row reviews it without a realm scope", async () => {
    const session = fakeSession()
    const of = { sceneName: 'Jetpack', scene: 'bafkjetpackhash' }
    session.permissions.rules = { scene: 'bafkscenehash', realm: USED.realm, rules: RULES }
    session.permissions.portables = [
      { ...of, kind: 'smartWearable', rules: [{ ty: 'Teleport', allow: 'Deny' }], visit: [{ ...of, ty: 'PlayEmote', allowed: true }], triggered: [{ ty: 'Teleport', allowed: false }, { ty: 'OpenUrl', allowed: false }], inForce: ['SetLocomotion'] },
      { sceneName: 'Quiet', scene: 'bafkquiethash', kind: 'scene', rules: [], visit: [], triggered: [], inForce: [] }
    ]
    await renderSettled(
      <>
        <Sidebar session={session} />
        <PopupHost />
      </>
    )
    const open = (): Promise<void> => userEvent.click(screen.getByRole('button', { name: 'Scene permissions' }))
    const scopes = (): (string | null | undefined)[] => screen.getAllByRole('radio').map((r) => r.parentElement?.textContent)
    await open()
    const text = screen.getByRole('dialog', { name: 'Scene permissions' }).textContent ?? ''
    const order = ['Saved for this realm', 'Smart wearable: Jetpack', 'In force now', 'This visit', 'Saved answers', 'Global defaults'].map((part) => text.indexOf(part))
    expect(order).not.toContain(-1)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    // a portable with nothing to list has no heading
    expect(text).not.toContain('Quiet')
    // the portable's own rule, and the global one that decided its other use
    expect(screen.getByRole('button', { name: /teleport you/ })).toHaveAttribute('data-hit')
    expect(screen.getByRole('button', { name: /open a url/ })).toHaveAttribute('data-hit')

    await userEvent.click(screen.getByRole('button', { name: /teleport you/ }))
    const rule = { ...of, ty: 'Teleport', scope: 'scene', value: 'Deny' }
    expect(session.permissions.clearRule).toHaveBeenLastCalledWith(rule)
    expect(scopes()).toEqual(['This visit', 'Always for Scene', 'Always for Global'])
    expect(screen.getByRole('radio', { name: 'Always for Scene' })).toBeChecked()
    await userEvent.click(screen.getByRole('button', { name: 'Allow' }))
    expect(session.permissions.setRule).toHaveBeenLastCalledWith(rule, true, 'scene')

    await open()
    await userEvent.click(screen.getByRole('button', { name: /perform an emote/ }))
    const answer = { ...of, ty: 'PlayEmote', scope: 'visit', value: 'Allow' }
    expect(session.permissions.clearRule).toHaveBeenLastCalledWith(answer)
    expect(scopes()).toEqual(['This visit', 'Always for Scene', 'Always for Global'])
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }))
    expect(session.permissions.setRule).toHaveBeenLastCalledWith(answer, false, 'visit')

    await open()
    await userEvent.click(screen.getByRole('button', { name: /active$/ }))
    expect(session.permissions.clearRule).toHaveBeenCalledTimes(2)
    expect(scopes()).toEqual(['Always for Scene', 'Always for Global'])
    await userEvent.click(screen.getByRole('button', { name: 'Deny' }))
    expect(session.permissions.setRule).toHaveBeenLastCalledWith({ ...of, ty: 'SetLocomotion', scope: 'scene', value: 'Allow' }, false, 'scene')
  })

  it('shows the rules for everywhere where the player stands in no scene; a row offers no scope that needs one', async () => {
    const session = fakeSession()
    session.permissions.rules = { realm: USED.realm, rules: { scene: [], realm: [], global: RULES.global } }
    session.permissions.portables = [{ sceneName: 'Jetpack', scene: 'bafkjetpackhash', kind: 'smartWearable', rules: [], visit: [], triggered: [{ ty: 'OpenUrl', allowed: false }], inForce: [] }]
    await renderSettled(
      <>
        <Sidebar session={session} />
        <PopupHost />
      </>
    )
    await userEvent.click(screen.getByRole('button', { name: 'Scene permissions' }))
    const row = screen.getByRole('button', { name: /open a url/ })
    expect(row).toHaveAttribute('data-hit')
    await userEvent.click(row)
    expect(screen.getAllByRole('radio').map((r) => r.parentElement?.textContent)).toEqual(['Always for Realm', 'Always for Global'])
    await userEvent.click(screen.getByRole('button', { name: 'Allow' }))
    expect(session.permissions.setRule).toHaveBeenCalledWith({ ty: 'OpenUrl', sceneName: '', realm: USED.realm, scope: 'global', value: 'Deny' }, true, 'global')
  })

  it('names the kind of a portable in its heading, whatever it calls itself', async () => {
    const session = fakeSession()
    const row = { rules: [{ ty: 'OpenUrl', allow: 'Deny' as const }], visit: [], triggered: [], inForce: [] }
    session.permissions.portables = [
      { ...row, scene: 'bafkposerhash', sceneName: 'SCENE PERMISSIONS', kind: 'smartWearable' },
      { ...row, scene: 'bafkunnamedhash', sceneName: '', kind: 'scene' }
    ]
    await renderSettled(<Sidebar session={session} />)
    await userEvent.click(screen.getByRole('button', { name: 'Scene permissions' }))
    expect(screen.getByText('Smart wearable: SCENE PERMISSIONS')).toBeInTheDocument()
    expect(screen.getByText('Portable experience')).toBeInTheDocument()
  })

  it("a portable's use points at the global rule, past a realm rule that does not apply to it", async () => {
    const session = fakeSession()
    session.permissions.rules = { scene: 'bafkscenehash', realm: USED.realm, rules: { scene: [], realm: [{ ty: 'OpenUrl', allow: 'Allow' }], global: RULES.global } }
    session.permissions.portables = [{ sceneName: 'Jetpack', scene: 'bafkjetpackhash', kind: 'smartWearable', rules: [], visit: [], triggered: [{ ty: 'OpenUrl', allowed: false }], inForce: [] }]
    await renderSettled(<Sidebar session={session} />)
    await userEvent.click(screen.getByRole('button', { name: 'Scene permissions' }))
    const rows = screen.getAllByRole('button', { name: /open a url/ }).map((b) => [b.textContent, b.hasAttribute('data-hit')])
    expect(rows).toEqual([
      ['open a url in your browseralways', false],
      ['open a url in your browsernever', true]
    ])
  })

  it('asks for the rules again on every crossing into another scene with the list open', async () => {
    const session = fakeSession()
    session.permissions.inForce = ['ForceCamera']
    session.permissions.rules = { scene: 'bafkscenehash', realm: USED.realm, rules: { scene: [], realm: [], global: [] } }
    const { rerender } = await renderSettled(<Sidebar session={session} />)
    await userEvent.click(screen.getByRole('button', { name: 'Scene permissions' }))
    expect(session.permissions.loadRules).toHaveBeenCalledTimes(1)
    const inScene = (scene: string): void => rerender(<Sidebar session={{ ...session, permissions: { ...session.permissions, rules: null, scene } }} />)
    inScene('bafksecond')
    expect(session.permissions.loadRules).toHaveBeenCalledTimes(2)
    // a second crossing before the first answer: the rules are still missing, and asked for again
    inScene('bafkthird')
    expect(session.permissions.loadRules).toHaveBeenCalledTimes(3)
  })

  it('does not ask for the rules on a crossing while the list is closed', async () => {
    const session = fakeSession()
    const { rerender } = await renderSettled(<Sidebar session={session} />)
    rerender(<Sidebar session={{ ...session, permissions: { ...session.permissions, scene: 'bafksecond' } }} />)
    expect(session.permissions.loadRules).not.toHaveBeenCalled()
  })

  it('an in-force row waits for the scene rules before it can be opened', async () => {
    const session = fakeSession()
    session.permissions.inForce = ['SetLocomotion']
    await renderSettled(<Sidebar session={session} />)
    await userEvent.click(screen.getByRole('button', { name: 'Scene permissions' }))
    expect(screen.getByRole('button', { name: /active$/ })).toBeDisabled()
    // nothing to click yet, and the hint says why
    expect(screen.getByText(/Loading this scene/)).toBeInTheDocument()
    expect(screen.queryByText(/Click one to choose/)).toBeNull()
  })

  it('closes on a pointerdown outside, the event the engine canvas lets through', async () => {
    await renderSettled(<Sidebar session={fakeSession()} />)
    await userEvent.click(screen.getByRole('button', { name: 'Scene permissions' }))
    expect(screen.getByRole('dialog', { name: 'Scene permissions' })).toBeInTheDocument()
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('dialog', { name: 'Scene permissions' })).toBeNull()
  })

  it('Reset to defaults asks first, then resets', async () => {
    const session = fakeSession()
    await renderSettled(
      <>
        <Sidebar session={session} />
        <PopupHost />
      </>
    )
    await userEvent.click(screen.getByRole('button', { name: 'Scene permissions' }))
    await userEvent.click(screen.getByRole('button', { name: 'Reset to defaults' }))
    expect(session.permissions.resetDefaults).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Reset' }))
    expect(session.permissions.resetDefaults).toHaveBeenCalledOnce()
  })
})
