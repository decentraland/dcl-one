const mockStop = new Error('stop before the server starts')
let mockConfig: Record<string, string | undefined> | undefined

jest.mock('@well-known-components/env-config-provider', () => ({
  createRecordConfigComponent: (record: Record<string, string>) => {
    mockConfig = record
    throw mockStop
  }
}))
jest.mock('@well-known-components/interfaces', () => ({
  ...jest.requireActual('@well-known-components/interfaces'),
  Lifecycle: { run: async (program: any) => program.initComponents() }
}))
jest.mock('../../../../packages/@dcl/sdk-commands/src/logic/get-free-port', () => ({
  getPort: jest.fn(async () => 8123)
}))
jest.mock('../../../../packages/@dcl/sdk-commands/src/logic/workspace-validations', () => ({
  getValidWorkspace: async (_components: unknown, workingDirectory: string) => ({
    rootWorkingDirectory: workingDirectory,
    projects: [
      { kind: 'scene', workingDirectory, scene: { main: 'bin/index.js', scene: { base: '0,0', parcels: ['0,0'] } } }
    ]
  })
}))

// what the command builds, validates and watches with is not part of this
jest.mock('../../../../packages/@dcl/sdk-commands/src/commands/build', () => ({ buildScene: jest.fn() }))
jest.mock('../../../../packages/@dcl/sdk-commands/src/logic/project-validations', () => ({
  startValidations: jest.fn()
}))
jest.mock('../../../../packages/@dcl/sdk-commands/src/logic/scene-validations', () => ({
  getBaseCoords: () => ({ x: 0, y: 0 })
}))
jest.mock('../../../../packages/@dcl/sdk-commands/src/commands/start/data-layer/rpc', () => ({
  createDataLayer: jest.fn()
}))
jest.mock('../../../../packages/@dcl/sdk-commands/src/commands/start/server/file-watch-notifier', () => ({
  wireFileWatcherToWebSockets: jest.fn()
}))
jest.mock('../../../../packages/@dcl/sdk-commands/src/commands/start/server/rooms', () => ({
  createRoomsComponent: jest.fn(),
  roomsMetrics: {}
}))

import { getPort } from '../../../../packages/@dcl/sdk-commands/src/logic/get-free-port'
import { main } from '../../../../packages/@dcl/sdk-commands/src/commands/start'

describe('start: the address the preview server listens on', () => {
  const givenHost = process.env.HTTP_SERVER_HOST

  async function start(flags: Record<string, boolean>) {
    const components: any = {
      logger: { log: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
      analytics: { track: jest.fn() }
    }
    const args: any = { _: [], '--dir': '.', '--skip-build': true, '--no-watch': true, ...flags }
    await expect(main({ args, components })).rejects.toBe(mockStop)
    return mockConfig!
  }

  beforeEach(() => {
    mockConfig = undefined
    delete process.env.HTTP_SERVER_HOST
    jest.mocked(getPort).mockClear()
  })

  afterAll(() => {
    if (givenHost === undefined) delete process.env.HTTP_SERVER_HOST
    else process.env.HTTP_SERVER_HOST = givenHost
  })

  describe('when it starts with the data layer', () => {
    it('should listen on this machine only and look for a port free there', async () => {
      expect((await start({ '--data-layer': true })).HTTP_SERVER_HOST).toBe('127.0.0.1')
      expect(getPort).toHaveBeenCalledWith(0, undefined, '127.0.0.1')
    })
  })

  describe('when it starts with the data layer for a phone', () => {
    it('should listen on every address', async () => {
      expect((await start({ '--data-layer': true, '--mobile': true })).HTTP_SERVER_HOST).toBe('0.0.0.0')
      expect(getPort).toHaveBeenCalledWith(0, undefined, '0.0.0.0')
    })
  })

  describe('when it starts without the data layer', () => {
    it('should listen on every address', async () => {
      expect((await start({})).HTTP_SERVER_HOST).toBe('0.0.0.0')
    })
  })

  describe('when HTTP_SERVER_HOST names an address', () => {
    it('should listen on it and look for a port free there', async () => {
      process.env.HTTP_SERVER_HOST = '127.0.0.2'
      expect((await start({ '--data-layer': true })).HTTP_SERVER_HOST).toBe('127.0.0.2')
      expect(getPort).toHaveBeenCalledWith(0, undefined, '127.0.0.2')
    })
  })
})
