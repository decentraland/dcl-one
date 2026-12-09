import { describe, it, expect, vi } from 'vitest'
import { EngineDriver } from '../engine/EngineDriver'
import { EngineRpc } from '../engine/engineRpc'
import { bridgeChannelName } from '../engine/protocol'
import { sessionId } from '../lib/analytics'
import { shellRequest } from '../lib/shell'

vi.mock('../lib/shell', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/shell')>(),
  inShell: true,
  shellRequest: vi.fn()
}))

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

  it('passes --new-account only for brand-new guest wallets and reuses prepared guest creation', async () => {
    const rpc = new EngineRpc()
    const command = vi.spyOn(rpc, 'command').mockResolvedValue('logged in with identity')
    const address = `0x${'b2'.repeat(20)}`
    const identity = { authChain: [{ type: 'SIGNER', payload: address, signature: '' }] }
    vi.mocked(shellRequest).mockClear()
    vi.mocked(shellRequest)
      .mockResolvedValueOnce({ identity, wallet: 'new' })
      .mockResolvedValueOnce({ identity, wallet: 'existing' })
    const driver = new EngineDriver(rpc)
    try {
      driver.preparePersistentGuest()
      await driver.loginPersistentGuest()
      expect(shellRequest).toHaveBeenCalledTimes(1)
      expect(command).toHaveBeenNthCalledWith(1, expect.stringMatching(/^\/login_identity \S+ --guest --new-account$/))

      await driver.loginPersistentGuest()
      expect(shellRequest).toHaveBeenCalledTimes(2)
      expect(command).toHaveBeenNthCalledWith(2, expect.stringMatching(/^\/login_identity \S+ --guest$/))
    } finally {
      driver.dispose()
    }
  })

  it('does not hand a guest prepared before a sign-out to the next guest click', async () => {
    const rpc = new EngineRpc()
    const command = vi.spyOn(rpc, 'command').mockResolvedValue('logged in with identity')
    const address = `0x${'c3'.repeat(20)}`
    const identity = { authChain: [{ type: 'SIGNER', payload: address, signature: '' }] }
    vi.mocked(shellRequest).mockClear()
    vi.mocked(shellRequest)
      .mockResolvedValueOnce({ identity, wallet: 'new' })
      .mockResolvedValueOnce({ identity, wallet: 'existing' })
    const driver = new EngineDriver(rpc)
    try {
      driver.preparePersistentGuest()
      await driver.logout()
      await driver.loginPersistentGuest()
      expect(shellRequest).toHaveBeenCalledTimes(2)
      expect(command).toHaveBeenLastCalledWith(expect.stringMatching(/^\/login_identity \S+ --guest$/))
    } finally {
      driver.dispose()
    }
  })

  it('resolves waitReady on the console-ready event, with no timer run', async () => {
    vi.useFakeTimers()
    try {
      const rpc = new EngineRpc()
      const fakeWin = new EventTarget() as unknown as Window & { engine_console_command?: (line: string) => Promise<string> }
      rpc.setWindow(fakeWin)
      const waiting = rpc.waitReady(5_000)
      fakeWin.engine_console_command = vi.fn()
      fakeWin.dispatchEvent(new Event('bevy-console-ready'))
      await expect(waiting).resolves.toBeUndefined()
      // the poll and the deadline are gone with the wait
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('answers getWelcome directly via __bevyGetWelcome while bridge is not ready, falling back on error', async () => {
    const rpc = new EngineRpc()
    const fakeWin = new EventTarget() as unknown as Window & {
      engine_console_command?: (line: string) => Promise<string>
      __bevyGetWelcome?: () => Promise<{ terms: boolean; newProfile: boolean }>
    }
    rpc.setWindow(fakeWin)
    fakeWin.engine_console_command = vi.fn()
    const direct = vi.fn<() => Promise<{ terms: boolean; newProfile: boolean }>>().mockResolvedValueOnce({ terms: true, newProfile: true })
    fakeWin.__bevyGetWelcome = direct

    const driver = new EngineDriver(rpc)
    const received: unknown[] = []
    driver.on((msg) => received.push(msg))
    try {
      expect(driver.bridgeReady()).toBe(false)
      driver.send({ kind: 'getWelcome', ask: 3 })
      await vi.waitFor(() => {
        expect(received).toContainEqual({ kind: 'welcome', terms: true, newProfile: true, ask: 3 })
      })
      expect(direct).toHaveBeenCalledTimes(1)

      // When the direct hook rejects, or answers what is no welcome state (a page and an engine
      // of different builds), the ask falls back to the bridge channel once ready.
      direct
        .mockRejectedValueOnce(new Error('not ready'))
        .mockResolvedValueOnce({ terms: true } as unknown as { terms: boolean; newProfile: boolean })
      const scene = new BroadcastChannel(bridgeChannelName())
      const seenByScene: unknown[] = []
      scene.onmessage = (e: MessageEvent<{ to?: string; msg?: { kind?: string } }>) => {
        if (e.data?.to !== 'scene') return
        if (e.data.msg?.kind === 'getWelcome') seenByScene.push(e.data.msg)
      }
      try {
        driver.send({ kind: 'getWelcome', ask: 4 })
        driver.send({ kind: 'getWelcome', ask: 5 })
        // both asks went to the direct hook first, and neither was answered from it
        await vi.waitFor(() => {
          expect(direct).toHaveBeenCalledTimes(3)
        })
        await Promise.resolve()
        await Promise.resolve()
        scene.postMessage({ to: 'page', msg: { kind: 'bridgeReady' } })
        await vi.waitFor(() => {
          expect(seenByScene).toContainEqual({ kind: 'getWelcome', ask: 4 })
          expect(seenByScene).toContainEqual({ kind: 'getWelcome', ask: 5 })
        })
        expect(received.filter((msg) => (msg as { kind?: string }).kind === 'welcome')).toHaveLength(1)
      } finally {
        scene.close()
      }
    } finally {
      driver.dispose()
    }
  })
})
