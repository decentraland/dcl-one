import { describe, it, expect, vi, afterEach } from 'vitest'
import { BridgeClient } from '../engine/bridge'
import type { LoginDriver } from '../engine/driver'
import type { Envelope, RpcMethod } from '../engine/protocol'

type ConsoleWindow = Window & { engine_console_command?: (line: string) => Promise<string> }

afterEach(() => {
  delete (window as ConsoleWindow).engine_console_command
})

/** A bridge scene on `channel` that answers the handshake and the guest rpcs; `kept` is the
 *  session id it holds. Returns its close. */
function guestScene(channel: string, kept: string | null): () => void {
  const scene = new BroadcastChannel(channel)
  const answers: Partial<Record<RpcMethod, unknown>> = {
    guestSession: kept,
    guestLogin: { token: 'token', walletAddress: `0x${'d4'.repeat(20)}` },
    guestSign: '0xsigned'
  }
  scene.onmessage = (e: MessageEvent<Envelope>) => {
    if (e.data.to !== 'scene') return
    const msg = e.data.msg
    if (msg.kind === 'hello') scene.postMessage({ to: 'page', msg: { kind: 'bridgeReady' } } satisfies Envelope)
    if (msg.kind === 'rpc:req') {
      scene.postMessage({ to: 'page', msg: { kind: 'rpc:res', id: msg.id, ok: true, value: answers[msg.method] } } satisfies Envelope)
    }
  }
  return () => scene.close()
}

describe('BridgeClient (desktop)', () => {
  it('reset-profile jump-in asks the engine to fall back to a default profile', async () => {
    const run = vi.fn<(line: string) => Promise<string>>().mockResolvedValue('logged in')
    ;(window as ConsoleWindow).engine_console_command = run
    const client: LoginDriver = new BridgeClient('test-bridge-client')
    await client.jumpIn(true)
    expect(run).toHaveBeenCalledWith('/login_previous --default-on-error')
    client.dispose()
  })

  it('a previous-login query the engine never answers gives up, so the login screen can move on', async () => {
    vi.useFakeTimers()
    const client = new BridgeClient('test-bridge-client')
    const r = client.getPreviousLogin()
    const settled = expect(r).rejects.toThrow(/timed out/)
    await vi.advanceTimersByTimeAsync(15_000)
    await settled
    client.dispose()
    vi.useRealTimers()
  })

  it('disposing fails a pending sign-in instead of leaving it hanging', async () => {
    const client = new BridgeClient('test-bridge-client')
    const r = client.loginNew()
    client.dispose()
    await expect(r).rejects.toThrow(/closed/)
  })

  it.each([
    { kept: null, line: /^\/login_identity \S+ --guest --new-account$/ },
    { kept: 'kept-session', line: /^\/login_identity \S+ --guest$/ }
  ])('a persistent guest signs in as a new account only with no kept session ($kept)', async ({ kept, line }) => {
    const run = vi.fn<(line: string) => Promise<string>>().mockResolvedValue('logged in with identity')
    ;(window as ConsoleWindow).engine_console_command = run
    const channel = `test-bridge-guest-${kept ?? 'none'}`
    const close = guestScene(channel, kept)
    const client = new BridgeClient(channel)
    try {
      await client.loginPersistentGuest()
      expect(run).toHaveBeenCalledTimes(1)
      expect(run).toHaveBeenCalledWith(expect.stringMatching(line))
    } finally {
      client.dispose()
      close()
    }
  })

  it('sends getWelcome without waiting for bridgeReady on native CEF, and queues otherwise', async () => {
    const nativeChannel = 'test-bridge-welcome-native'
    const nativePeer = new BroadcastChannel(nativeChannel)
    const nativeSeen: unknown[] = []
    nativePeer.onmessage = (e: MessageEvent<Envelope>) => {
      if (e.data.to === 'scene' && e.data.msg.kind === 'getWelcome') nativeSeen.push(e.data.msg)
    }
    // native: the CEF bridge has installed the engine console
    ;(window as ConsoleWindow).engine_console_command = vi.fn<(line: string) => Promise<string>>()
    const nativeClient = new BridgeClient(nativeChannel)
    try {
      expect(nativeClient.bridgeReady()).toBe(false)
      nativeClient.send({ kind: 'getWelcome', ask: 2 })
      await vi.waitFor(() => expect(nativeSeen).toEqual([{ kind: 'getWelcome', ask: 2 }]))
    } finally {
      nativeClient.dispose()
      nativePeer.close()
    }

    delete (window as ConsoleWindow).engine_console_command
    const mockChannel = 'test-bridge-welcome-mock'
    const mockPeer = new BroadcastChannel(mockChannel)
    const mockSeen: unknown[] = []
    mockPeer.onmessage = (e: MessageEvent<Envelope>) => {
      if (e.data.to === 'scene' && e.data.msg.kind === 'getWelcome') mockSeen.push(e.data.msg)
    }
    const mockClient = new BridgeClient(mockChannel)
    try {
      mockClient.send({ kind: 'getWelcome', ask: 5 })
      await new Promise((r) => setTimeout(r, 20))
      expect(mockSeen).toEqual([])
      mockPeer.postMessage({ to: 'page', msg: { kind: 'bridgeReady' } } satisfies Envelope)
      await vi.waitFor(() => expect(mockSeen).toEqual([{ kind: 'getWelcome', ask: 5 }]))
    } finally {
      mockClient.dispose()
      mockPeer.close()
    }
  })
})
