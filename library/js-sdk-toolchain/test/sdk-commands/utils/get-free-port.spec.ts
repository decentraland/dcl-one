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

  describe('when a port is taken only on 127.0.0.1', () => {
    let probed: string[]

    // what macOS answers: 0.0.0.0 is free while another program holds 127.0.0.1:8000
    beforeEach(() => {
      probed = []
      jest.spyOn(net, 'createServer').mockImplementation(() => {
        let fail: (error: Error) => void = () => undefined
        let bound = 0
        const server: any = {
          unref: () => server,
          once: (_event: string, listener: (error: Error) => void) => (fail = listener),
          listen: (port: number, host: string, done: () => void) => {
            probed.push(`${host}:${port}`)
            bound = port
            const taken = host === '127.0.0.1' && port === 8000
            process.nextTick(() => (taken ? fail(Object.assign(new Error('in use'), { code: 'EADDRINUSE' })) : done()))
          },
          address: () => ({ port: bound }),
          close: (done: () => void) => done()
        }
        return server
      })
    })

    it('should not return it to a server that binds 127.0.0.1', async () => {
      const result = await getPort(NaN, 123, '127.0.0.1')
      expect(probed.slice(0, 2)).toEqual(['0.0.0.0:8000', '127.0.0.1:8000'])
      expect(result).toBe(8001)
    })

    it('should not return it to a server that binds 0.0.0.0', async () => {
      expect(await getPort(NaN, 123)).toBe(8001)
      expect(probed.slice(0, 3)).toEqual(['0.0.0.0:8000', '127.0.0.1:8000', '0.0.0.0:8001'])
    })

    it('should probe another address the server binds as well', async () => {
      expect(await getPort(NaN, 123, '127.0.0.2')).toBe(8001)
      expect(probed.slice(2)).toEqual(['0.0.0.0:8001', '127.0.0.1:8001', '127.0.0.2:8001'])
    })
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
