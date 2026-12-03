const mockWatcherHandlers = new Map<string, (...args: any[]) => void>()
jest.mock('chokidar', () => {
  const watcher = {
    on: (event: string, handler: (...args: any[]) => void) => {
      mockWatcherHandlers.set(event, handler)
      return watcher
    }
  }
  return { __esModule: true, default: { watch: () => watcher } }
})

import path from 'path'
import ignore from 'ignore'
import { WebSocket } from 'ws'
import {
  dclIgnored,
  wireFileWatcherToWebSockets
} from '../../../../packages/@dcl/sdk-commands/src/commands/start/server/file-watch-notifier'
import { sceneUpdateClients } from '../../../../packages/@dcl/sdk-commands/src/commands/start/server/routes'
import {
  UpdateModelType,
  WsSceneMessage
} from '../../../../packages/@dcl/sdk-commands/src/generated/decentraland/sdk/development/local_development.gen'

describe('dclIgnored', () => {
  const root = path.resolve('/project')
  const ignored = dclIgnored(root, ignore().add(['node_modules/', '*.crdt', '..foo']))
  const folder = { isDirectory: () => true } as any

  it('tests the paths in the project against .dclignore', () => {
    expect(ignored(path.join(root, 'main.crdt'))).toBe(true)
    expect(ignored(path.join(root, 'node_modules'), folder)).toBe(true)
    expect(ignored(path.join(root, 'src/index.ts'))).toBe(false)
  })

  it('tests a project file whose name starts with two dots', () => {
    expect(ignored(path.join(root, '..foo'))).toBe(true)
  })

  it('does not ignore the project root or a path outside it', () => {
    expect(ignored(root, folder)).toBe(false)
    expect(ignored(path.resolve(root, '..'), folder)).toBe(false)
    expect(ignored(path.resolve(root, '../other/main.crdt'))).toBe(false)
  })
})

describe('wireFileWatcherToWebSockets', () => {
  const client = { readyState: WebSocket.OPEN, send: jest.fn() }

  beforeAll(async () => {
    const fs = { readFile: jest.fn().mockRejectedValue(new Error('no .dclignore')) }
    await wireFileWatcherToWebSockets({ fs } as any, path.resolve('/project'), 'scene')
    sceneUpdateClients.add(client as any as WebSocket)
  })

  afterAll(() => {
    sceneUpdateClients.delete(client as any as WebSocket)
  })

  beforeEach(() => {
    jest.useFakeTimers()
    client.send.mockClear()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  // chokidar emits the event itself, then `all` with its name; the `all` listener is debounced
  function emit(event: string, file: string) {
    mockWatcherHandlers.get(event)?.(file)
    mockWatcherHandlers.get('all')!(event, file)
    jest.advanceTimersByTime(800)
  }

  function sceneMessages() {
    return client.send.mock.calls
      .filter(([, options]) => options.binary)
      .map(([data]) => WsSceneMessage.decode(data).message)
  }

  // the legacy protocol sends two text frames per update
  function legacyUpdates() {
    return client.send.mock.calls.filter(([, options]) => !options.binary).length / 2
  }

  it('reports a deleted model as removed, and not as changed', () => {
    emit('unlink', 'assets/model.glb')
    expect(sceneMessages()).toEqual([
      expect.objectContaining({
        $case: 'updateModel',
        updateModel: expect.objectContaining({ src: 'assets/model.glb', type: UpdateModelType.UMT_REMOVE })
      })
    ])
    expect(legacyUpdates()).toBe(1)
  })

  it('reports an edited model as changed', () => {
    emit('change', 'assets/model.gltf')
    expect(sceneMessages()).toEqual([
      expect.objectContaining({
        $case: 'updateModel',
        updateModel: expect.objectContaining({ src: 'assets/model.gltf', type: UpdateModelType.UMT_CHANGE })
      })
    ])
    expect(legacyUpdates()).toBe(1)
  })

  it('still reloads the scene when another file is deleted', () => {
    emit('unlink', 'assets/wood.png')
    expect(sceneMessages()).toEqual([expect.objectContaining({ $case: 'updateScene' })])
    expect(legacyUpdates()).toBe(1)
  })

  it('still reloads the scene when a folder is deleted', () => {
    emit('unlinkDir', 'assets/models')
    expect(sceneMessages()).toEqual([expect.objectContaining({ $case: 'updateScene' })])
    expect(legacyUpdates()).toBe(1)
  })
})
