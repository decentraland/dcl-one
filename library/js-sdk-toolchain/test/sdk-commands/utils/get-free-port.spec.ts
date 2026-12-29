jest.mock('net', () => ({ __esModule: true, ...jest.requireActual('net') }))

import * as net from 'net'
import { getPort } from '../../../packages/@dcl/sdk-commands/src/logic/get-free-port'

afterEach(() => {
  jest.clearAllMocks()
  jest.restoreAllMocks()
})

describe('utils/get-free-port', () => {
  it('should return the same port provided', async () => {
    const result = await getPort(8, 123)
    expect(result).toBe(8)
  })

  it('should return a free port from the OS when none is provided', async () => {
    const result = await getPort(NaN, 123)
    expect(result).toBeGreaterThan(0)
    expect(result).toBeLessThan(65536)
  })

  it('never returns a port that is taken on 0.0.0.0, the address the preview server binds', async () => {
    // occupy the base port (8000) with an IPv4-only listener, like a leftover preview server;
    // a hostless probe binds the IPv6 wildcard and, on macOS, misses this listener entirely
    const blocker = net.createServer()
    blocker.unref()
    const blocked = await new Promise<boolean>((resolve) => {
      blocker.once('error', () => resolve(false))
      blocker.listen(8000, '0.0.0.0', () => resolve(true))
    })
    try {
      const result = await getPort(NaN, 123)
      if (blocked) expect(result).not.toBe(8000)
      // the returned port must be bindable on 0.0.0.0, exactly like the real server binds it
      const server = net.createServer()
      server.unref()
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(result, '0.0.0.0', () => resolve())
      })
      await new Promise((resolve) => server.close(resolve))
    } finally {
      if (blocked) await new Promise((resolve) => blocker.close(resolve))
    }
  })

  it('never returns a port that is taken on the address the server binds', async () => {
    // occupy the base port (8000) on 127.0.0.1 only, like a preview server with the data layer;
    // on macOS a probe of 0.0.0.0 alone still finds the port free
    const blocker = net.createServer()
    blocker.unref()
    const blocked = await new Promise<boolean>((resolve) => {
      blocker.once('error', () => resolve(false))
      blocker.listen(8000, '127.0.0.1', () => resolve(true))
    })
    try {
      const result = await getPort(NaN, 123, '127.0.0.1')
      if (blocked) expect(result).not.toBe(8000)
      const server = net.createServer()
      server.unref()
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(result, '127.0.0.1', () => resolve())
      })
      await new Promise((resolve) => server.close(resolve))
    } finally {
      if (blocked) await new Promise((resolve) => blocker.close(resolve))
    }
  })

  it('should leave an address this machine does not have for the server to report', async () => {
    // 192.0.2.1 is reserved for documentation: no interface has it
    const result = await getPort(NaN, 123, '192.0.2.1')
    expect(result).toBeGreaterThanOrEqual(8000)
    expect(result).not.toBe(123)
  })

  it('should return the fail-over port when probing fails', async () => {
    jest.spyOn(net, 'createServer').mockImplementation(() => {
      throw new Error('probe failed')
    })
    const result = await getPort(NaN, 123)
    expect(result).toBe(123)
  })
})
