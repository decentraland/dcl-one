import { mkdtempSync, rmSync } from 'fs'
import os from 'os'
import path from 'path'
import { createFsComponent } from '../../../packages/@dcl/sdk-commands/src/components/fs'
import { getAllComposites } from '../../../packages/@dcl/sdk-commands/src/logic/composite'

const COMPOSITE = JSON.stringify({ version: 1, components: [] })

describe('getAllComposites', () => {
  let directory: string
  let fs: ReturnType<typeof createFsComponent>
  let logger: { log: jest.Mock; info: jest.Mock; warn: jest.Mock; error: jest.Mock; debug: jest.Mock }

  const components = () => ({ fs, logger }) as any

  beforeEach(async () => {
    directory = mkdtempSync(path.join(os.tmpdir(), 'composites-'))
    fs = createFsComponent()
    logger = { log: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
    await fs.mkdir(path.join(directory, 'assets', 'scene'), { recursive: true })
  })

  afterEach(() => {
    jest.restoreAllMocks()
    rmSync(directory, { recursive: true, force: true })
  })

  describe('when a composite is read while it is still being written', () => {
    let readFile: jest.SpyInstance
    let result: Awaited<ReturnType<typeof getAllComposites>>

    beforeEach(async () => {
      const file = path.join(directory, 'assets', 'scene', 'main.composite')
      await fs.writeFile(file, COMPOSITE)
      const realRead = fs.readFile.bind(fs)
      let reads = 0
      readFile = jest
        .spyOn(fs, 'readFile')
        .mockImplementation(async (filePath: string) =>
          filePath === file && reads++ === 0 ? Buffer.from(COMPOSITE.slice(0, 10)) : realRead(filePath)
        )
      result = await getAllComposites(components(), directory)
    })

    it('should read it again and keep it', () => {
      expect(readFile.mock.calls.filter(([filePath]) => filePath.endsWith('main.composite'))).toHaveLength(2)
      expect(result.withErrors).toBe(false)
    })
  })

  describe('when a composite stays unreadable', () => {
    let readFile: jest.SpyInstance
    let result: Awaited<ReturnType<typeof getAllComposites>>

    beforeEach(async () => {
      await fs.writeFile(path.join(directory, 'assets', 'scene', 'main.composite'), '{ not json')
      readFile = jest.spyOn(fs, 'readFile')
      result = await getAllComposites(components(), directory)
    })

    it('should read it once more and then report it', () => {
      expect(readFile.mock.calls.filter(([filePath]) => filePath.endsWith('main.composite'))).toHaveLength(2)
      expect(result.withErrors).toBe(true)
    })
  })

  describe('when every composite builds', () => {
    beforeEach(async () => {
      await fs.writeFile(path.join(directory, 'assets', 'scene', 'main.composite'), COMPOSITE)
      await getAllComposites(components(), directory)
    })

    it('should write main.crdt', async () => {
      expect(await fs.fileExists(path.join(directory, 'main.crdt'))).toBe(true)
    })
  })

  describe('when a composite fails to build and main.crdt holds the last good build', () => {
    const LAST_GOOD_CRDT = Buffer.from('last good build')

    beforeEach(async () => {
      await fs.writeFile(path.join(directory, 'main.crdt'), LAST_GOOD_CRDT)
      await fs.writeFile(path.join(directory, 'assets', 'scene', 'main.composite'), '{ not json')
      await getAllComposites(components(), directory)
    })

    it('should keep main.crdt as it was', async () => {
      expect(await fs.readFile(path.join(directory, 'main.crdt'))).toEqual(LAST_GOOD_CRDT)
    })

    it('should say that main.crdt was not updated', () => {
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('main.crdt was not updated'))
    })
  })
})
