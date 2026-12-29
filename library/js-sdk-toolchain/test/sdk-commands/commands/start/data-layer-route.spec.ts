import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { WebSocket } from 'ws'
import { createRecordConfigComponent } from '@well-known-components/env-config-provider'
import { createServerComponent } from '@well-known-components/http-server'
import { createConsoleLogComponent } from '@well-known-components/logger'

import { createFsComponent } from '../../../../packages/@dcl/sdk-commands/src/components/fs'
import { getPort } from '../../../../packages/@dcl/sdk-commands/src/logic/get-free-port'
import { wireRouter } from '../../../../packages/@dcl/sdk-commands/src/commands/start/server/routes'
import { createWsComponent } from '../../../../packages/@dcl/sdk-commands/src/commands/start/server/ws'

// a real package dir where @dcl/sdk resolves, so the static-file routes register
const sdkCommandsDir = path.resolve(__dirname, '../../../../packages/@dcl/sdk-commands')

type Outcome = { opened: boolean; status?: number }

function connect(url: string, origin?: string): Promise<Outcome> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url, origin ? { origin } : {})
    socket.on('open', () => {
      socket.close()
      resolve({ opened: true })
    })
    socket.on('unexpected-response', (_req, res) => {
      socket.terminate()
      resolve({ opened: false, status: res.statusCode })
    })
    socket.on('error', () => resolve({ opened: false }))
  })
}

describe('start/server/routes: /data-layer', () => {
  let projectDir: string
  let stop: () => Promise<void>
  let attachTransport: jest.Mock
  let log: jest.Mock
  let url: string
  let httpUrl: string

  const printed = () => log.mock.calls.map(([message]) => String(message))

  async function startServer(env: Record<string, string>) {
    const port = await getPort(0)
    const config = createRecordConfigComponent({ HTTP_SERVER_PORT: port.toString(), ...env })
    const logs = await createConsoleLogComponent({})
    const ws = await createWsComponent({ logs })
    const server = await createServerComponent<any>({ config, ws: ws.ws, logs }, { cors: {} })
    log = jest.fn()
    const components: any = {
      fs: createFsComponent(),
      fetch: { fetch: jest.fn() },
      logger: { log, info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      logs,
      config,
      rooms: {},
      server,
      ws
    }
    attachTransport = jest.fn()
    const scene = { main: 'bin/index.js', scene: { base: '0,0', parcels: ['0,0'] } }
    const workspace: any = {
      rootWorkingDirectory: sdkCommandsDir,
      projects: [{ kind: 'scene', workingDirectory: projectDir, scene }]
    }
    await wireRouter(components, workspace, { rpcServer: { attachTransport }, context: {} } as any)
    stop = async () => {
      await ws.stop!()
      await server.stop!()
    }
    await server.start!({} as any)
    url = `ws://127.0.0.1:${port}/data-layer`
    httpUrl = `http://127.0.0.1:${port}`
  }

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-layer-route-'))
  })

  afterEach(async () => {
    await stop()
    fs.rmSync(projectDir, { recursive: true, force: true })
  })

  describe('when the server answers only this machine and has no token', () => {
    beforeEach(() => startServer({ HTTP_SERVER_HOST: '127.0.0.1' }))

    it('should open for a program and for a page served from this machine', async () => {
      expect(await connect(url)).toEqual({ opened: true })
      expect(await connect(url, 'http://localhost:8000')).toEqual({ opened: true })
      expect(attachTransport).toHaveBeenCalledTimes(2)
    })

    it('should answer 403 to a page of another origin', async () => {
      expect(await connect(url, 'https://example.org')).toEqual({ opened: false, status: 403 })
      expect(attachTransport).not.toHaveBeenCalled()
    })

    it('should print why it refused, once however many times the page tries', async () => {
      await connect(url, 'https://example.org')
      await connect(url, 'https://example.org')
      const refusals = printed().filter((message) => message.includes('Data layer connection refused'))
      expect(refusals).toHaveLength(1)
      expect(refusals[0]).toContain('DATA_LAYER_ALLOWED_ORIGINS')
    })

    it('should print nothing about refusals when it opens', async () => {
      await connect(url)
      expect(printed().join('\n')).not.toContain('Data layer connection refused')
    })

    it('should answer 404 to /mobile-preview, as no phone can reach it', async () => {
      const response = await fetch(`${httpUrl}/mobile-preview`)
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({ ok: false, error: 'The preview server answers only this machine' })
    })
  })

  describe('when the server has a token', () => {
    beforeEach(() => startServer({ HTTP_SERVER_HOST: '127.0.0.1', DATA_LAYER_TOKEN: 'expected' }))

    it('should open with the token', async () => {
      expect(await connect(`${url}?token=expected`, 'http://localhost:8000')).toEqual({ opened: true })
    })

    it('should answer 401 without the token or with another one', async () => {
      expect(await connect(url, 'http://localhost:8000')).toEqual({ opened: false, status: 401 })
      expect(await connect(`${url}?token=other`)).toEqual({ opened: false, status: 401 })
      expect(attachTransport).not.toHaveBeenCalled()
    })

    it('should print why it refused, without the token', async () => {
      await connect(`${url}?token=other`)
      const refusals = printed().filter((message) => message.includes('Data layer connection refused'))
      expect(refusals).toHaveLength(1)
      expect(refusals[0]).toContain('token query parameter')
      expect(printed().join('\n')).not.toMatch(/expected|other/)
    })
  })

  describe('when the server answers other machines and no token was given', () => {
    beforeEach(() => startServer({ HTTP_SERVER_HOST: '0.0.0.0' }))

    it('should make a token, print it and ask for it', async () => {
      const printed = log.mock.calls.map(([message]) => String(message)).join('\n')
      const token = /\/data-layer\?token=([0-9a-f]{32})/.exec(printed)?.[1]
      expect(token).toBeDefined()
      expect(await connect(url)).toEqual({ opened: false, status: 401 })
      expect(await connect(`${url}?token=${token}`)).toEqual({ opened: true })
    })

    it('should not answer /mobile-preview as a server that only this machine reaches', async () => {
      const response = await fetch(`${httpUrl}/mobile-preview`)
      const body = await response.json()
      // a machine with no LAN address answers 404 too, with its own reason
      if (response.status === 404) expect(body).toEqual({ ok: false, error: 'No LAN IP address found' })
      else
        expect(body).toMatchObject({ ok: true, data: { url: expect.stringContaining('decentraland://open?preview=') } })
    })
  })

  describe('when another origin is listed', () => {
    beforeEach(() => startServer({ HTTP_SERVER_HOST: '127.0.0.1', DATA_LAYER_ALLOWED_ORIGINS: 'https://example.org' }))

    it('should open for a page of that origin', async () => {
      expect(await connect(url, 'https://example.org')).toEqual({ opened: true })
    })
  })
})
