import { describe, it, expect, vi, afterEach } from 'vitest'
import { EngineDriver } from '../engine/EngineDriver'
import { EngineRpc } from '../engine/engineRpc'
import { bridgeChannelName, type Envelope, type SceneLoadingState, type SceneToPage } from '../engine/protocol'
import { sessionId } from '../lib/analytics'
import { shellRequest } from '../lib/shell'

vi.mock('../lib/shell', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/shell')>(),
  inShell: true,
  shellRequest: vi.fn()
}))

type TelemetryWindow = Window & {
  __onSceneLoading?: (json: string | SceneLoadingState) => void
  __onPlayerReady?: (ready: boolean) => void
  __bevySceneLoading?: SceneLoadingState | null
  __bevyPlayerReady?: boolean | null
  __bevyTelemetry?: unknown
}

function clearTelemetryWindow(): void {
  const w = window as TelemetryWindow
  delete w.__onSceneLoading
  delete w.__onPlayerReady
  delete w.__bevySceneLoading
  delete w.__bevyPlayerReady
  delete w.__bevyTelemetry
}

afterEach(() => {
  clearTelemetryWindow()
  vi.useRealTimers()
})

describe('EngineDriver', () => {
  it('launches with the page analytics session id beside the host options', () => {
    const rpc = new EngineRpc()
    const launch = vi.spyOn(rpc, 'launch').mockImplementation(() => {})
    const driver = new EngineDriver(rpc)
    driver.launch('realm', '1,2', { holdWorld: true })
    driver.launch('realm')
    expect(launch).toHaveBeenNthCalledWith(1, 'realm', '1,2', { holdWorld: true, sessionId: sessionId() })
    expect(launch).toHaveBeenNthCalledWith(2, 'realm', undefined, { sessionId: sessionId() })
    expect(sessionId()).toMatch(/^[0-9a-f-]{36}$/)
    driver.dispose()
  })

  it('returns the signer of the identity the engine accepted for a persistent guest', async () => {
    const rpc = new EngineRpc()
    vi.spyOn(rpc, 'command').mockRejectedValueOnce(new Error('engine refused sign-in')).mockResolvedValue('logged in with identity')
    const address = `0x${'a1'.repeat(20)}`
    const identity = { authChain: [{ type: 'SIGNER', payload: address, signature: '' }] }
    vi.mocked(shellRequest).mockResolvedValue({ identity, wallet: null })
    const driver = new EngineDriver(rpc)
    try {
      await expect(driver.loginPersistentGuest()).rejects.toThrow('engine refused sign-in')
      await expect(driver.loginPersistentGuest()).resolves.toBe(address)
      expect(shellRequest).toHaveBeenLastCalledWith('createGuest', undefined, 30_000)
    } finally {
      driver.dispose()
    }
  })

  it('emits direct sceneLoading and playerReady before bridgeReady and deduplicates bridge replays', async () => {
    const rpc = new EngineRpc()
    rpc.setWindow(window)
    const driver = new EngineDriver(rpc)
    const seen: SceneToPage[] = []
    driver.on((msg) => seen.push(msg))
    const bridge = new BroadcastChannel(bridgeChannelName())

    try {
      const w = window as TelemetryWindow
      const loading: SceneLoadingState = {
        visible: true,
        realmConnected: true,
        title: 'Genesis Plaza',
        pendingAssets: 3
      }
      const loaded: SceneLoadingState = {
        visible: false,
        realmConnected: true,
        title: '',
        pendingAssets: null
      }

      // Direct engine pushes arrive immediately before bridge-scene starts.
      expect(driver.bridgeReady()).toBe(false)
      w.__onSceneLoading?.(JSON.stringify(loading))
      w.__onSceneLoading?.(JSON.stringify(loading)) // duplicate direct push suppressed
      w.__onPlayerReady?.(true)
      w.__onPlayerReady?.(true) // duplicate direct push suppressed
      w.__onSceneLoading?.(JSON.stringify(loaded))

      expect(seen).toEqual([
        { kind: 'sceneLoading', state: loading },
        { kind: 'event', name: 'playerReady' },
        { kind: 'sceneLoading', state: loaded }
      ])

      // When bridge-scene comes up later and replays stale sceneLoading + playerReady, ignore them.
      bridge.postMessage({ to: 'page', msg: { kind: 'bridgeReady' } } satisfies Envelope)
      bridge.postMessage({ to: 'page', msg: { kind: 'sceneLoading', state: loading } } satisfies Envelope)
      bridge.postMessage({ to: 'page', msg: { kind: 'event', name: 'playerReady' } } satisfies Envelope)
      await vi.waitFor(() => expect(driver.bridgeReady()).toBe(true))
      await new Promise((r) => setTimeout(r, 20))

      expect(seen).toEqual([
        { kind: 'sceneLoading', state: loading },
        { kind: 'event', name: 'playerReady' },
        { kind: 'sceneLoading', state: loaded },
        { kind: 'bridgeReady' }
      ])
    } finally {
      bridge.close()
      driver.dispose()
      rpc.setWindow(null)
    }
  })

  it('resets direct playerReady on logout so re-login announces playerReady again', async () => {
    const rpc = new EngineRpc()
    const commands: string[] = []
    const win = window as TelemetryWindow & {
      engine_console_command?: (cmd: string) => Promise<string>
    }
    const prevCommand = win.engine_console_command
    win.engine_console_command = async (cmd: string) => {
      commands.push(cmd)
      return ''
    }
    rpc.setWindow(window)
    const driver = new EngineDriver(rpc)
    const readyEvents: SceneToPage[] = []
    driver.on((msg) => {
      if (msg.kind === 'event' && msg.name === 'playerReady') readyEvents.push(msg)
    })

    try {
      win.__onPlayerReady?.(false)
      expect(readyEvents).toHaveLength(0)

      win.__onPlayerReady?.(true)
      expect(readyEvents).toHaveLength(1)

      // Actual logout clears cached direct telemetry so next login announces again.
      await driver.logout()
      expect(commands).toEqual(['/logout'])
      win.__onPlayerReady?.(true)
      expect(readyEvents).toHaveLength(2)
    } finally {
      driver.dispose()
      rpc.setWindow(null)
      if (prevCommand === undefined) delete win.engine_console_command
      else win.engine_console_command = prevCommand
    }
  })

  it('resets direct sceneLoading dedup on changeRealm and teleport with realm', () => {
    const rpc = new EngineRpc()
    rpc.setWindow(window)
    const driver = new EngineDriver(rpc)
    const loadingEvents: SceneLoadingState[] = []
    driver.on((msg) => {
      if (msg.kind === 'sceneLoading') loadingEvents.push(msg.state)
    })

    try {
      const w = window as TelemetryWindow
      const arrived: SceneLoadingState = {
        visible: false,
        realmConnected: true,
        title: '',
        pendingAssets: null
      }

      w.__onSceneLoading?.(arrived)
      w.__onSceneLoading?.(arrived)
      expect(loadingEvents).toHaveLength(1)

      driver.send({ kind: 'changeRealm', realm: 'https://peer.decentraland.org' })
      w.__onSceneLoading?.(arrived)
      expect(loadingEvents).toHaveLength(2)

      driver.send({ kind: 'teleport', x: 0, y: 0, realm: 'https://worlds.decentraland.org/world/test' })
      w.__onSceneLoading?.(arrived)
      expect(loadingEvents).toHaveLength(3)
    } finally {
      driver.dispose()
      rpc.setWindow(null)
    }
  })

  it('falls back to bridge-scene sceneLoading and playerReady when no direct callbacks fire', async () => {
    const rpc = new EngineRpc()
    rpc.setWindow(window)
    const driver = new EngineDriver(rpc)
    const seen: SceneToPage[] = []
    driver.on((msg) => seen.push(msg))
    const bridge = new BroadcastChannel(bridgeChannelName())

    try {
      const loaded: SceneLoadingState = {
        visible: false,
        realmConnected: true,
        title: '',
        pendingAssets: null
      }
      bridge.postMessage({ to: 'page', msg: { kind: 'sceneLoading', state: loaded } } satisfies Envelope)
      bridge.postMessage({ to: 'page', msg: { kind: 'event', name: 'playerReady' } } satisfies Envelope)
      await vi.waitFor(() => expect(seen).toHaveLength(2))
      expect(seen).toEqual([
        { kind: 'sceneLoading', state: loaded },
        { kind: 'event', name: 'playerReady' }
      ])
    } finally {
      bridge.close()
      driver.dispose()
      rpc.setWindow(null)
    }
  })

  it('still reports bridgeUnavailable via expectBridge even after direct reveal telemetry', async () => {
    vi.useFakeTimers()
    const rpc = new EngineRpc()
    rpc.setWindow(window)
    const driver = new EngineDriver(rpc)
    const seen: SceneToPage[] = []
    driver.on((msg) => seen.push(msg))

    try {
      const w = window as TelemetryWindow
      w.__onPlayerReady?.(true)
      w.__onSceneLoading?.(JSON.stringify({ visible: false, realmConnected: true, title: '', pendingAssets: null }))
      driver.expectBridge()

      await vi.advanceTimersByTimeAsync(31_000)
      expect(seen.some((m) => m.kind === 'bridgeUnavailable')).toBe(true)
    } finally {
      driver.dispose()
      rpc.setWindow(null)
    }
  })
})
