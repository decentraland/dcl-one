import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BASE_PX_PER_PARCEL, levelFor, type ParcelRect, type SatelliteManifest } from '../features/map/atlas'
import { BaseChunks, SatelliteDetail, baseChunksForHost, nextDetailView, type DetailView } from '../features/map/satelliteTiles'
import { parseSatelliteManifest } from '../features/map/satellitePyramid'

const BASE = 'https://gateway.example.test/node/satellite-maps'
const around = (x: number, y: number, half: number): ParcelRect => ({ xMin: x - half, xMax: x + half, yMin: y - half, yMax: y + half })
const view = (rect: ParcelRect, doublings: number): DetailView => ({ rect, pxPerParcel: BASE_PX_PER_PARCEL * 2 ** doublings })
const full = (version: string): SatelliteManifest => new Map(Array.from({ length: 64 }, (_, n) => [`${n % 8},${Math.floor(n / 8)}`, version]))
const centre = view(around(0, 0, 0.5), 0)
const centreUrl = (v: string) => `${BASE}/sections/3%2C3/${v}/3/3%2C3.jpg`

function setup(options: { capacity?: number; loadManifest?: () => Promise<SatelliteManifest | null> } = {}) {
  const requests: { url: string; signal: AbortSignal; resolve: () => void; reject: () => void }[] = []
  const decodeTile = (url: string, signal: AbortSignal) => new Promise<void>((resolve, reject) => requests.push({ url, signal, resolve, reject }))
  const loadManifest = vi.fn(options.loadManifest ?? (async () => full('v1')))
  const store = new SatelliteDetail({ base: BASE, decodeTile, loadManifest, capacity: options.capacity })
  return { store, requests, loadManifest }
}

describe('BaseChunks', () => {
  const named = parseSatelliteManifest({ sections: { '3,3': 'v1' }, base: 'base-1' })
  const unnamed = parseSatelliteManifest({ sections: { '3,3': 'v1' } })

  it('draws the community\'s chunks at once where there is no tile source to read', () => {
    const chunks = new BaseChunks(null, vi.fn())
    expect(chunks.getSnapshot()).toEqual({ ready: true, prefix: null })
    const listener = vi.fn()
    chunks.subscribe(listener)
    expect(listener).not.toHaveBeenCalled()
  })

  it('waits for the manifest, then names the set it holds', async () => {
    const readManifest = vi.fn(async () => named)
    const chunks = new BaseChunks(BASE, readManifest)
    expect(chunks.getSnapshot()).toEqual({ ready: false, prefix: null })
    const first = vi.fn()
    const second = vi.fn()
    chunks.subscribe(first)
    chunks.subscribe(second)
    await vi.waitFor(() => expect(chunks.getSnapshot().ready).toBe(true))
    expect(chunks.getSnapshot()).toEqual({ ready: true, prefix: `${BASE}/base/base-1` })
    expect(readManifest).toHaveBeenCalledOnce()
    expect(readManifest).toHaveBeenCalledWith(`${BASE}/manifest.json`)
    expect(first).toHaveBeenCalledOnce()
    expect(second).toHaveBeenCalledOnce()
  })

  it('keeps the community\'s chunks where the manifest names no set, is missing, or fails', async () => {
    for (const answer of [() => Promise.resolve(unnamed), () => Promise.resolve(null), () => Promise.reject(new Error('down'))]) {
      const chunks = new BaseChunks(BASE, vi.fn(answer))
      chunks.subscribe(() => undefined)
      await vi.waitFor(() => expect(chunks.getSnapshot().ready).toBe(true))
      expect(chunks.getSnapshot().prefix).toBeNull()
    }
  })

  it('tells no listener that has gone', async () => {
    const chunks = new BaseChunks(BASE, async () => named)
    const gone = vi.fn()
    chunks.subscribe(gone)()
    await vi.waitFor(() => expect(chunks.getSnapshot().ready).toBe(true))
    expect(gone).not.toHaveBeenCalled()
  })

  describe('over time', () => {
    beforeEach(() => vi.useFakeTimers())
    afterEach(() => vi.useRealTimers())
    const settle = () => vi.advanceTimersByTimeAsync(0)
    const second = parseSatelliteManifest({ sections: { '3,3': 'v1' }, base: 'base-2' })

    it('holds its answer for the next mount, and reads again only once the refresh deadline has passed', async () => {
      const readManifest = vi.fn(async () => named)
      const chunks = new BaseChunks(BASE, readManifest)
      chunks.subscribe(vi.fn())
      await settle()
      expect(chunks.getSnapshot()).toEqual({ ready: true, prefix: `${BASE}/base/base-1` })
      // a map that mounts again finds the set at once, and asks for nothing
      chunks.subscribe(vi.fn())
      await settle()
      expect(chunks.getSnapshot().ready).toBe(true)
      expect(readManifest).toHaveBeenCalledOnce()
      // after the deadline the next mount reads again; a changed set arrives without the layer going blank
      readManifest.mockImplementation(async () => second)
      await vi.advanceTimersByTimeAsync(60_000)
      const listener = vi.fn()
      chunks.subscribe(listener)
      expect(chunks.getSnapshot().ready).toBe(true)
      await settle()
      expect(readManifest).toHaveBeenCalledTimes(2)
      expect(chunks.getSnapshot()).toEqual({ ready: true, prefix: `${BASE}/base/base-2` })
      expect(listener).toHaveBeenCalledOnce()
    })

    it('keeps the set it holds when a refresh fails', async () => {
      const readManifest = vi.fn<() => Promise<SatelliteManifest | null>>(async () => named)
      const chunks = new BaseChunks(BASE, readManifest)
      chunks.subscribe(vi.fn())
      await settle()
      readManifest.mockImplementation(() => Promise.reject(new Error('down')))
      await vi.advanceTimersByTimeAsync(60_000)
      chunks.subscribe(vi.fn())
      await settle()
      expect(readManifest).toHaveBeenCalledTimes(2)
      expect(chunks.getSnapshot()).toEqual({ ready: true, prefix: `${BASE}/base/base-1` })
    })

    it('draws the community\'s chunks once the manifest outlasts the deadline, and takes its answer when it comes', async () => {
      let answer: (manifest: SatelliteManifest | null) => void = () => undefined
      const readManifest = vi.fn(() => new Promise<SatelliteManifest | null>((resolve) => { answer = resolve }))
      const chunks = new BaseChunks(BASE, readManifest, 3_000)
      const listener = vi.fn()
      chunks.subscribe(listener)
      await vi.advanceTimersByTimeAsync(2_999)
      expect(chunks.getSnapshot().ready).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      expect(chunks.getSnapshot()).toEqual({ ready: true, prefix: null })
      expect(listener).toHaveBeenCalledOnce()
      // another mount meanwhile does not start a second read
      chunks.subscribe(vi.fn())
      expect(readManifest).toHaveBeenCalledOnce()
      answer(named)
      await settle()
      expect(chunks.getSnapshot()).toEqual({ ready: true, prefix: `${BASE}/base/base-1` })
      expect(listener).toHaveBeenCalledTimes(2)
    })
  })

  it('is one per tile source, so a map that mounts again finds the answer held', () => {
    expect(baseChunksForHost()).toBe(baseChunksForHost())
  })
})

describe('SatelliteDetail', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
  const settle = () => vi.advanceTimersByTimeAsync(0)

  it('pauses polling while hidden and resumes only a mounted view', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    const { store, loadManifest } = setup()
    try {
      store.setView(centre)
      await settle()
      visibility.mockReturnValue('hidden')
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(120_000)
      expect(loadManifest).toHaveBeenCalledTimes(1)
      visibility.mockReturnValue('visible')
      document.dispatchEvent(new Event('visibilitychange'))
      await settle()
      expect(loadManifest).toHaveBeenCalledTimes(2)
      store.setView(null)
      await vi.advanceTimersByTimeAsync(60_000)
      document.dispatchEvent(new Event('visibilitychange'))
      expect(loadManifest).toHaveBeenCalledTimes(2)
    } finally {
      visibility.mockRestore()
      store.setView(null)
    }
  })

  it('retains the last good imagery across a temporary 404', async () => {
    let available = true
    const { store, requests } = setup({ loadManifest: async () => available ? full('v1') : null })
    store.setView(centre)
    await settle()
    requests[0].resolve()
    available = false
    await vi.advanceTimersByTimeAsync(60_000)
    expect(store.getSnapshot()[0]?.url).toBe(centreUrl('v1'))
    store.setView(null)
  })

  it('shares manifest reads between maps on the same host', async () => {
    let version = 'v1'
    const read = vi.fn(async () => Response.json({ sections: { '3,3': version } }))
    vi.stubGlobal('fetch', read)
    vi.stubGlobal('Image', class { async decode() {} })
    window.history.replaceState(null, '', '/?gateway=https://dcl.dev')
    vi.resetModules()
    const { satelliteDetailForHost } = await import('../features/map/satelliteTiles')
    const stores = [satelliteDetailForHost(), satelliteDetailForHost()]
    window.history.replaceState(null, '', '/')
    stores[0].setView(centre)
    await vi.advanceTimersByTimeAsync(10_000)
    stores[1].setView(centre)
    await settle()
    expect(read).toHaveBeenCalledTimes(1)
    version = 'v2'
    await vi.advanceTimersByTimeAsync(50_000)
    expect(read).toHaveBeenCalledTimes(2)
    for (const store of stores) expect(store.getSnapshot()[0]?.url).toContain('/v2/')
    for (const store of stores) store.setView(null)
  })

  it.each(['decentraland.org', 'decentraland.zone'])('loads classic %s tiles with the engine and releases their images', async (domain) => {
    window.history.replaceState(null, '', '/?baseDomain=' + domain)
    vi.resetModules()
    try {
      const { satelliteDetailForHost } = await import('../features/map/satelliteTiles')
      const fetchManifest = vi.fn(async () => Response.json({ sections: { '3,3': 'v2' } }))
      vi.stubGlobal('fetch', fetchManifest)
      const release = vi.fn()
      vi.stubGlobal('URL', class extends URL {
        static createObjectURL() { return 'blob:classic-jpeg' }
        static revokeObjectURL = release
      })
      const decoded: string[] = []
      vi.stubGlobal('Image', class {
        src = ''
        async decode() { decoded.push(this.src) }
      })
      const reader = vi.fn(async () => 'AAAA')
      const store = satelliteDetailForHost(reader)
      store.setView(centre)
      await settle()
      expect(fetchManifest).toHaveBeenCalledWith(`https://abgen-cdn.${domain}/SatelliteMaps/manifest.json`, expect.anything())
      expect(reader).toHaveBeenCalledWith('sections/3%2C3/v2/3/3%2C3.ktx2')
      expect(store.getSnapshot().map((t) => t.url)).toEqual(['blob:classic-jpeg'])
      expect(decoded).toEqual(['blob:classic-jpeg'])
      await vi.advanceTimersByTimeAsync(120_000)
      expect(fetchManifest).toHaveBeenCalledTimes(1)
      store.setView(null)
      expect(release).toHaveBeenCalledWith('blob:classic-jpeg')
    } finally { window.history.replaceState(null, '', '/') }
  })

  it.each([
    ['?gateway=https://dcl.dev', 'https://dcl.dev/satellite-maps'],
    ['?satelliteMaps=https://satellite-maps.decentraland.org', 'https://satellite-maps.decentraland.org']
  ])('keeps %s on its selected JPEG service even when imagery is missing', async (search, base) => {
    window.history.replaceState(null, '', '/' + search)
    vi.resetModules()
    try {
      const { satelliteDetailForHost } = await import('../features/map/satelliteTiles')
      const fetchManifest = vi.fn()
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(Response.json({ sections: { '3,3': 'v2' } }))
      vi.stubGlobal('fetch', fetchManifest)
      const decoded: string[] = []
      vi.stubGlobal('Image', class {
        src = ''
        async decode() { decoded.push(this.src); throw new Error('tile missing') }
      })
      const reader = vi.fn(async () => 'AAAA')
      const store = satelliteDetailForHost(reader)
      store.setView(centre)
      await settle()
      expect(fetchManifest).toHaveBeenCalledWith(`${base}/manifest.json`, expect.anything())
      await vi.advanceTimersByTimeAsync(30_000)
      expect(decoded).toEqual([`${base}/sections/3%2C3/v2/3/3%2C3.jpg`])
      expect(store.getSnapshot()).toEqual([])
      expect(reader).not.toHaveBeenCalled()
      store.setView(null)
    } finally { window.history.replaceState(null, '', '/') }
  })

  it('uses the browser to read the manifest and decode the versioned JPEG', async () => {
    const fetchManifest = vi.fn(async () => Response.json({ sections: { '3,3': 'v2' } }))
    const decoded: string[] = []
    vi.stubGlobal('fetch', fetchManifest)
    vi.stubGlobal('Image', class {
      src = ''
      async decode() { decoded.push(this.src) }
    })
    const store = new SatelliteDetail({ base: BASE })
    store.setView(centre)
    await settle()
    expect(fetchManifest).toHaveBeenCalledWith(`${BASE}/manifest.json`, expect.anything())
    expect(decoded).toEqual([centreUrl('v2')])
    expect(store.getSnapshot().map((t) => t.url)).toEqual(decoded)
  })

  it.each([404, 500])('cancels the response body after a manifest error (%i)', async (status) => {
    const response = new Response('error', { status })
    const cancel = vi.spyOn(response.body!, 'cancel')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ sections: { '3,3': 'v1' } })).mockResolvedValueOnce(response))
    const store = new SatelliteDetail({ base: BASE, decodeTile: async () => {} })
    store.setView(centre)
    await settle()
    expect(store.getSnapshot()[0].url).toBe(centreUrl('v1'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(cancel).toHaveBeenCalledOnce()
    expect(store.getSnapshot()[0].url).toBe(centreUrl('v1'))
    store.setView(null)
  })

  it('backs off repeated manifest failures and resets the delay after recovery', async () => {
    let available = false
    const { store, loadManifest } = setup({ loadManifest: async () => available ? full('v1') : null })
    store.setView(centre)
    await vi.advanceTimersByTimeAsync(89_999)
    expect(loadManifest).toHaveBeenCalledTimes(2)
    available = true
    await vi.advanceTimersByTimeAsync(1)
    expect(loadManifest).toHaveBeenCalledTimes(3)
    available = false
    await vi.advanceTimersByTimeAsync(90_000)
    expect(loadManifest).toHaveBeenCalledTimes(5)
    store.setView(null)
  })

  it('backs off a failing tile and tries a new version immediately', async () => {
    let manifest = full('v1')
    const { store, requests } = setup({ loadManifest: async () => manifest })
    store.setView(centre)
    await settle()
    requests[0].reject()
    await vi.advanceTimersByTimeAsync(30_000)
    requests[1].reject()
    await vi.advanceTimersByTimeAsync(59_999)
    expect(requests).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    requests[2].reject()
    manifest = full('v2')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(requests[3].url).toBe(centreUrl('v2'))
    store.setView(null)
  })

  it('recovers when the manifest starts out missing, even with the view kept still', async () => {
    const fetchManifest = vi.fn().mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(Response.json({ sections: { '3,3': 'v2' } }))
    vi.stubGlobal('fetch', fetchManifest)
    const decodeTile = vi.fn(async () => {})
    const store = new SatelliteDetail({ base: BASE, decodeTile })
    store.setView(centre)
    await settle()
    expect(decodeTile).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(store.getSnapshot().map((t) => t.url)).toEqual([centreUrl('v2')])
  })

  it('keeps at most four requests in flight, loading central tiles first', async () => {
    const { store, requests } = setup()
    store.setView(view(around(0, 0, 2), 5))
    await settle()
    expect(requests).toHaveLength(4)
    expect(requests[0].url).toMatch(/\/8\/12[12]%2C12[12]\.jpg$/)
    requests[0].resolve()
    await settle()
    expect(requests).toHaveLength(5)
  })

  it('starts a new view\'s tiles at once, dropping the loads it does not need', async () => {
    const { store, requests } = setup()
    store.setView(view(around(0, 0, 2), 5))
    await settle()
    const old = requests.slice()
    expect(old).toHaveLength(4)
    // a walk well past the first view, none of whose tiles has arrived
    store.setView(view(around(40, 40, 2), 5))
    expect(old.every((r) => r.signal.aborted)).toBe(true)
    const next = requests.slice(4)
    expect(next).toHaveLength(4)
    expect(next.some((r) => r.signal.aborted)).toBe(false)
    expect(next.some((r) => old.some((o) => o.url === r.url))).toBe(false)
    // however the dropped loads end, they free no place, draw nothing and are not tried again
    old[0].resolve()
    for (const r of old.slice(1)) r.reject()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(requests).toHaveLength(8)
    expect(store.getSnapshot()).toEqual([])
    next[0].resolve()
    await settle()
    expect(store.getSnapshot().map((t) => t.url)).toEqual([next[0].url])
    expect(requests).toHaveLength(9)
    store.setView(null)
  })

  it('loads a dropped tile again once it is back in view, whenever the dropped load ends', async () => {
    const { store, requests } = setup()
    store.setView(centre)
    await settle()
    store.setView(view(around(100, -100, 0.5), 0))
    store.setView(centre)
    expect(requests.map((r) => r.signal.aborted)).toEqual([true, true, false])
    expect(requests[2].url).toBe(requests[0].url)
    requests[0].reject()
    await settle()
    // still loading, so not asked for twice
    store.setView(centre)
    expect(requests).toHaveLength(3)
    // the dropped load did not count as a failure: the first real one waits the first delay
    requests[2].reject()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(requests).toHaveLength(4)
    requests[3].resolve()
    await settle()
    expect(store.getSnapshot().map((t) => t.url)).toEqual([centreUrl('v1')])
    store.setView(null)
  })

  it('keeps the loads a new view can still draw, a coarser tile over it included', async () => {
    const { store, requests } = setup()
    store.setView(centre)
    await settle()
    // zoomed in before the coarse tile arrived
    store.setView(view(around(0, 0, 0.5), 5))
    expect(requests[0].signal.aborted).toBe(false)
    requests[0].resolve()
    await settle()
    expect(store.getSnapshot().map((t) => t.url)).toEqual([centreUrl('v1')])
    // a step to the side keeps the tiles both views show
    const fine = requests.slice(1)
    store.setView(view(around(0.25, 0, 0.5), 5))
    expect(fine.some((r) => r.signal.aborted)).toBe(false)
    // zoomed back out: a finer tile draws nothing here
    store.setView(centre)
    expect(fine.every((r) => r.signal.aborted)).toBe(true)
    store.setView(null)
  })

  it('cancels every load when closed', async () => {
    const { store, requests } = setup()
    store.setView(view(around(0, 0, 2), 5))
    await settle()
    store.setView(null)
    expect(requests.map((r) => r.signal.aborted)).toEqual([true, true, true, true])
  })

  it('takes the source off a dropped image, which cancels its request', async () => {
    const images: { src: string | null }[] = []
    vi.stubGlobal('Image', class {
      src: string | null = null
      constructor() { images.push(this) }
      removeAttribute(name: string) { if (name === 'src') this.src = null }
      decode() { return new Promise<void>(() => {}) }
    })
    const store = new SatelliteDetail({ base: BASE, loadManifest: async () => full('v1') })
    store.setView(centre)
    await settle()
    expect(images.map((image) => image.src)).toEqual([centreUrl('v1')])
    store.setView(null)
    expect(images.map((image) => image.src)).toEqual([null])
  })

  it('releases the image of an engine tile dropped while it decodes', async () => {
    const release = vi.fn()
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = () => 'blob:classic-jpeg'
      static revokeObjectURL = release
    })
    // as in Chrome, whose decode never settles once the source is gone
    vi.stubGlobal('Image', class {
      src = ''
      removeAttribute() {}
      decode() { return new Promise<void>(() => {}) }
    })
    const store = new SatelliteDetail({ base: BASE, classicReader: async () => 'AAAA', loadManifest: async () => full('v1') })
    store.setView(centre)
    await settle()
    expect(release).not.toHaveBeenCalled()
    store.setView(null)
    await settle()
    expect(release).toHaveBeenCalledExactlyOnceWith('blob:classic-jpeg')
  })

  it('counts a dropped engine read until it answers, then neither decodes nor retries it', async () => {
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = () => 'blob:classic-jpeg'
      static revokeObjectURL = () => {}
    })
    const reads: { path: string; answer: (bytes: string | null) => void }[] = []
    const classicReader = (path: string) => new Promise<string | null>((answer) => reads.push({ path, answer }))
    const decodeTile = vi.fn(async () => {})
    const store = new SatelliteDetail({ base: BASE, classicReader, decodeTile, loadManifest: async () => full('v1') })
    store.setView(view(around(0, 0, 2), 5))
    await settle()
    expect(reads).toHaveLength(4)
    // the engine cannot drop a read, so the new view's first tile takes the place of the first answer
    store.setView(centre)
    await settle()
    expect(reads).toHaveLength(4)
    reads[0].answer('AAAA')
    reads[1].answer(null)
    await settle()
    expect(decodeTile).not.toHaveBeenCalled()
    expect(reads.slice(4).map((r) => r.path)).toEqual(['sections/3%2C3/v1/3/3%2C3.ktx2'])
    reads[4].answer('AAAA')
    await settle()
    expect(store.getSnapshot().map((t) => t.level)).toEqual([3])
    store.setView(null)
  })

  it('keeps the previous capture until the replacement JPEG is ready', async () => {
    let manifest = full('v1')
    const { store, requests } = setup({ loadManifest: async () => manifest })
    store.setView(centre)
    await settle()
    requests[0].resolve()
    await settle()
    manifest = full('v2')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(requests.map((r) => r.url)).toEqual([centreUrl('v1'), centreUrl('v2')])
    expect(store.getSnapshot()[0].url).toBe(centreUrl('v1'))
    requests[1].resolve()
    await settle()
    expect(store.getSnapshot()[0].url).toBe(centreUrl('v2'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(requests).toHaveLength(2)
  })

  it('ignores a superseded capture that finishes after the new one', async () => {
    let manifest = full('v1')
    const { store, requests } = setup({ loadManifest: async () => manifest })
    store.setView(centre)
    await settle()
    manifest = full('v2')
    await vi.advanceTimersByTimeAsync(60_000)
    requests[1].resolve()
    await settle()
    requests[0].resolve()
    await settle()
    expect(store.getSnapshot()[0].url).toBe(centreUrl('v2'))
  })

  it('drops removed sections and draws one again when it returns', async () => {
    let manifest = full('v1')
    const { store, requests } = setup({ loadManifest: async () => manifest })
    store.setView(centre)
    await settle()
    requests[0].resolve()
    await settle()
    manifest = new Map()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(store.getSnapshot()).toEqual([])
    manifest = full('v2')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(requests.at(-1)?.url).toBe(centreUrl('v2'))
  })

  it('keeps coarser imagery until finer tiles have decoded, and retries a failed JPEG', async () => {
    const { store, requests } = setup()
    store.setView(centre)
    await settle()
    requests[0].resolve()
    await settle()
    store.setView(view(centre.rect, 5))
    await settle()
    const fine = requests.slice(1)
    expect(fine.length).toBeGreaterThan(0)
    for (const r of fine) r.reject()
    await settle()
    expect(store.getSnapshot().map((t) => t.level)).toEqual([3])
    await vi.advanceTimersByTimeAsync(30_000)
    for (const r of requests.slice(1 + fine.length)) r.resolve()
    await settle()
    expect(store.getSnapshot().every((t) => t.level === 8)).toBe(true)
  })

  it('stops polling and requesting tiles when closed and resumes on reopening', async () => {
    const { store, requests, loadManifest } = setup()
    store.setView(view(around(0, 0, 2), 5))
    await settle()
    store.setView(null)
    for (const r of requests) r.resolve()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(requests).toHaveLength(4)
    expect(loadManifest).toHaveBeenCalledTimes(1)
    expect(store.getSnapshot()).toEqual([])
    store.setView(centre)
    await settle()
    expect(loadManifest).toHaveBeenCalledTimes(2)
  })

  it('releases the least recently drawn tile when the cache is full', async () => {
    const { store, requests } = setup({ capacity: 1 })
    store.setView(centre)
    await settle()
    requests[0].resolve()
    await settle()
    store.setView(view(around(100, -100, 0.5), 0))
    await settle()
    requests[1].resolve()
    await settle()
    store.setView(centre)
    await settle()
    expect(requests.map((r) => r.url).filter((url) => url === centreUrl('v1'))).toHaveLength(2)
  })
})

describe('nextDetailView', () => {
  const exact = around(0, 0, 4)

  it('first reports the view grown by a quarter of its size on each side', () => {
    expect(nextDetailView(null, exact, 60)).toEqual({ rect: around(0, 0, 6), pxPerParcel: 60 })
  })

  it('reports nothing while the last report covers the view at its level', () => {
    const reported = nextDetailView(null, exact, 60)
    expect(nextDetailView(reported, around(1.5, -1.5, 4), 61)).toBeNull()
  })

  it('reports again once the view leaves it or needs another level', () => {
    const reported = nextDetailView(null, exact, 60)
    expect(nextDetailView(reported, around(2.5, 0, 4), 60)).toEqual({ rect: around(2.5, 0, 6), pxPerParcel: 60 })
    expect(levelFor(120)).not.toBe(levelFor(60))
    expect(nextDetailView(reported, exact, 120)).toEqual({ rect: around(0, 0, 6), pxPerParcel: 120 })
  })
})
