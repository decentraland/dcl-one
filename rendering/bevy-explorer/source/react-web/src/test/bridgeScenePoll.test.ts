import { afterEach, beforeEach, describe, it, expect, vi, type MockInstance } from 'vitest'

// The world domain's scene report (bridge-scene/src/domains/world): what its poll reads from the
// scene API while the player stands still, and what it sends when the realm changes under them.
vi.mock('../../bridge-scene/node_modules/@dcl/sdk/ecs.js', () => ({ engine: {}, Transform: { getOrNull: () => null } }))
const getPlayer = vi.hoisted(() => vi.fn())
vi.mock('../../bridge-scene/node_modules/@dcl/sdk/players/index.js', () => ({ getPlayer }))
vi.mock('~system/RestrictedActions', () => ({ teleportTo: vi.fn() }))
const getRealm = vi.hoisted(() => vi.fn())
vi.mock('~system/Runtime', () => ({ getRealm }))
const BevyApi = vi.hoisted(() => ({
  liveSceneInfo: vi.fn(),
  getSatelliteView: vi.fn(),
  // optional on the real BevyApi: absent from an engine that does not report the kind of realm
  getRealmKind: undefined as undefined | (() => Promise<string | null | undefined>),
  getMicState: vi.fn()
}))
vi.mock('../../bridge-scene/src/bevy-api', () => ({ BevyApi }))

const { registerWorld } = await import('../../bridge-scene/src/domains/world')

type Sent = { kind: string; realm?: string; title?: string; realmKind?: string | null }

const GENESIS = { realmInfo: { baseUrl: 'https://realm.example', realmName: 'main', isPreview: false } }
const WORLD = { realmInfo: { baseUrl: 'https://worlds.example/world', realmName: 'boedo.dcl.eth', isPreview: false } }

/** The domain on a fake bridge: what it sent to the page, and one frame of its systems. */
function bridge(): { sent: Sent[]; tick: (dt: number) => Promise<void> } {
  const sent: Sent[] = []
  const systems: Array<(dt: number) => void> = []
  registerWorld({
    send: (msg) => sent.push(msg as never),
    on: () => undefined,
    push: (system) => systems.push(system)
  })
  return {
    sent,
    tick: async (dt) => {
      for (const system of systems) system(dt)
      await new Promise((resolve) => setTimeout(resolve))
    }
  }
}

const sceneReports = (sent: Sent[]): Sent[] => sent.filter((m) => m.kind === 'sceneInfo')
/** The line the domain logs for each realm it reports. */
const realmLine = (realm: typeof GENESIS, kind = 'undefined'): string =>
  `[world] realm baseUrl=${realm.realmInfo.baseUrl} name=${realm.realmInfo.realmName} preview=false kind=${kind} satelliteView=null`
const GENESIS_MAP = { version: 'v1', baseUrl: 'https://genesis.city/map/latest', suffixUrl: '.jpg', topLeftOffset: { x: -2, y: -6 } }
const realmReports = (sent: Sent[]): Sent[] => sent.filter((m) => m.kind === 'realmInfo')

describe("the bridge's scene report", () => {
  let logged: MockInstance<typeof console.log>
  afterEach(() => logged.mockRestore())
  beforeEach(() => {
    logged = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    getPlayer.mockReset()
    getPlayer.mockReturnValue({ position: { x: 8, y: 0, z: 8 } })
    getRealm.mockReset()
    getRealm.mockResolvedValue(GENESIS)
    BevyApi.liveSceneInfo.mockReset()
    BevyApi.liveSceneInfo.mockResolvedValue([{ hash: 'scene', title: 'Plaza', isSuper: false, isPortable: false, parcels: [{ x: 0, y: 0 }] }])
    BevyApi.getSatelliteView.mockReset()
    BevyApi.getSatelliteView.mockResolvedValue(null)
    BevyApi.getRealmKind = undefined
    BevyApi.getMicState.mockReset()
    BevyApi.getMicState.mockResolvedValue({ enabled: false, available: true, scene_blocked: false, refusals: 0 })
  })

  it('reads no realm while the player stands on a reported parcel', async () => {
    const b = bridge()
    await b.tick(0.3)
    await b.tick(0.3)
    expect(sceneReports(b.sent).at(-1)).toMatchObject({ realm: 'main', title: 'Plaza' })
    const reports = sceneReports(b.sent).length
    getRealm.mockClear()
    BevyApi.liveSceneInfo.mockClear()
    // three polls of the scene report, short of the realm poll's 2 s
    for (let i = 0; i < 3; i++) await b.tick(0.3)
    expect(getRealm).not.toHaveBeenCalled()
    expect(BevyApi.liveSceneInfo).not.toHaveBeenCalled()
    expect(sceneReports(b.sent)).toHaveLength(reports)
    expect(logged.mock.calls).toEqual([[realmLine(GENESIS)]])
  })

  it('reports the scene again, with the new realm, when the realm changes on the same parcel', async () => {
    const b = bridge()
    await b.tick(0.3)
    await b.tick(0.3)
    const reports = sceneReports(b.sent).length
    getRealm.mockResolvedValue(WORLD)
    await b.tick(2)
    await b.tick(0.3)
    expect(b.sent.filter((m) => m.kind === 'realmInfo').at(-1)).toMatchObject({ realm: 'boedo.dcl.eth', baseUrl: 'https://worlds.example/world' })
    expect(sceneReports(b.sent).length).toBeGreaterThan(reports)
    expect(sceneReports(b.sent).at(-1)).toMatchObject({ realm: 'boedo.dcl.eth', title: 'Plaza' })
    expect(logged.mock.calls).toEqual([[realmLine(GENESIS)], [realmLine(WORLD)]])
  })

  // a city's /about may advertise no satellite map: the kind decides
  it('reports a city as Genesis City by the kind the engine gives, with no satellite map advertised', async () => {
    BevyApi.getRealmKind = vi.fn().mockResolvedValue('genesisCity')
    const b = bridge()
    await b.tick(0.3)
    await b.tick(0.3)
    expect(realmReports(b.sent).at(-1)).toMatchObject({ realm: 'main', satelliteView: null, realmKind: 'genesisCity' })
    expect(sceneReports(b.sent).at(-1)).toMatchObject({ realm: 'main', genesis: true })
    expect(logged.mock.calls).toEqual([[realmLine(GENESIS, 'genesisCity')]])
  })

  it('reports a world by its kind even where the realm advertises the Genesis City map', async () => {
    BevyApi.getRealmKind = vi.fn().mockResolvedValue('world')
    BevyApi.getSatelliteView.mockResolvedValue(GENESIS_MAP)
    getRealm.mockResolvedValue(WORLD)
    const b = bridge()
    await b.tick(0.3)
    await b.tick(0.3)
    expect(realmReports(b.sent).at(-1)).toMatchObject({ realm: 'boedo.dcl.eth', realmKind: 'world' })
    expect(sceneReports(b.sent).at(-1)).toMatchObject({ genesis: false })
  })

  it("names the realm's address with the scene, for a world whose realm goes by another name", async () => {
    const baseUrl = 'https://worlds.example/world/boedo.dcl.eth'
    getRealm.mockResolvedValue({ realmInfo: { baseUrl, realmName: 'boedo', isPreview: false } })
    const b = bridge()
    await b.tick(0.3)
    await b.tick(0.3)
    expect(sceneReports(b.sent).at(-1)).toMatchObject({ realm: 'boedo', baseUrl, genesis: false })
  })

  // the native runtime answers null until a realm is set, the wasm one undefined
  it.each([null, undefined])('reports no Genesis City and a null kind until the engine has set a realm (%s)', async (answer) => {
    BevyApi.getRealmKind = vi.fn().mockResolvedValue(answer)
    BevyApi.getSatelliteView.mockResolvedValue(GENESIS_MAP)
    const b = bridge()
    await b.tick(0.3)
    await b.tick(0.3)
    expect(realmReports(b.sent).at(-1)?.realmKind).toBeNull()
    expect(sceneReports(b.sent).at(-1)).toMatchObject({ genesis: false })
  })

  it('still reports the realm and the scene when the engine fails to answer the kind', async () => {
    BevyApi.getRealmKind = vi.fn().mockRejectedValue(new Error('no kind'))
    BevyApi.getSatelliteView.mockResolvedValue(GENESIS_MAP)
    const b = bridge()
    await b.tick(0.3)
    await b.tick(0.3)
    expect(realmReports(b.sent).at(-1)).toMatchObject({ realm: 'main' })
    expect(realmReports(b.sent).at(-1)?.realmKind).toBeUndefined()
    expect(sceneReports(b.sent).at(-1)).toMatchObject({ realm: 'main', genesis: true })
  })

  it('reads Genesis City from the advertised map on an engine that reports no kind, as the page does: by its url', async () => {
    BevyApi.getSatelliteView.mockResolvedValue({ ...GENESIS_MAP, baseUrl: 'https://tiles.example/map' })
    const b = bridge()
    await b.tick(0.3)
    await b.tick(0.3)
    expect(sceneReports(b.sent).at(-1)).toMatchObject({ genesis: false })
  })

  it('leaves Genesis City to the advertised map on an engine that reports no kind', async () => {
    BevyApi.getSatelliteView.mockResolvedValue(GENESIS_MAP)
    const b = bridge()
    await b.tick(0.3)
    await b.tick(0.3)
    expect(realmReports(b.sent).at(-1)?.realmKind).toBeUndefined()
    expect(sceneReports(b.sent).at(-1)).toMatchObject({ genesis: true })
  })

  it('reports nothing when the realm read fails, and asks again on the next poll', async () => {
    getRealm.mockRejectedValue(new Error('no realm info'))
    const b = bridge()
    await b.tick(0.3)
    await b.tick(0.3)
    expect(sceneReports(b.sent)).toEqual([])
    getRealm.mockResolvedValue(GENESIS)
    await b.tick(0.3)
    expect(sceneReports(b.sent).at(-1)).toMatchObject({ realm: 'main', title: 'Plaza' })
    expect(logged.mock.calls).toEqual([])
  })
})
