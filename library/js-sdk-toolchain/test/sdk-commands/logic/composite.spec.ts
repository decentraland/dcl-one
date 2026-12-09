import { mkdtempSync, rmSync } from 'fs'
import os from 'os'
import path from 'path'
import { Composite } from '../../../packages/@dcl/ecs/dist-cjs'
import { createFsComponent } from '../../../packages/@dcl/sdk-commands/src/components/fs'
import { getAllComposites } from '../../../packages/@dcl/sdk-commands/src/logic/composite'
import { CliError } from '../../../packages/@dcl/sdk-commands/src/logic/error'
import { initLanguage, Language } from '../../../packages/@dcl/sdk-commands/src/logic/lang'

const COMPOSITE = JSON.stringify({ version: 1, components: [] })
const LAST_GOOD_CRDT = Buffer.from('last good build')

describe('getAllComposites', () => {
  let directory: string
  let fs: ReturnType<typeof createFsComponent>
  let logger: { log: jest.Mock; info: jest.Mock; warn: jest.Mock; error: jest.Mock; debug: jest.Mock }

  const components = () => ({ fs, logger }) as any

  beforeAll(async () => {
    await initLanguage(Language.EN)
  })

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
      result = await getAllComposites(components(), directory, { watch: true })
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
      result = await getAllComposites(components(), directory, { watch: true })
    })

    it('should read it once more and then report it', () => {
      expect(readFile.mock.calls.filter(([filePath]) => filePath.endsWith('main.composite'))).toHaveLength(2)
      expect(result.withErrors).toBe(true)
    })
  })

  describe('when every composite builds', () => {
    beforeEach(async () => {
      await fs.writeFile(path.join(directory, 'assets', 'scene', 'main.composite'), COMPOSITE)
      await getAllComposites(components(), directory, { watch: false })
    })

    it('should write main.crdt', async () => {
      expect(await fs.fileExists(path.join(directory, 'main.crdt'))).toBe(true)
    })
  })

  describe('when watching and a composite fails to build while main.crdt holds the last good build', () => {
    let result: Awaited<ReturnType<typeof getAllComposites>>

    beforeEach(async () => {
      await fs.writeFile(path.join(directory, 'main.crdt'), LAST_GOOD_CRDT)
      await fs.writeFile(path.join(directory, 'assets', 'scene', 'main.composite'), '{ not json')
      result = await getAllComposites(components(), directory, { watch: true })
    })

    it('should keep main.crdt as it was', async () => {
      expect(await fs.readFile(path.join(directory, 'main.crdt'))).toEqual(LAST_GOOD_CRDT)
    })

    it('should say that main.crdt was not updated and report the error', () => {
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('main.crdt was not updated'))
      expect(result.withErrors).toBe(true)
    })
  })

  describe('when watching and a composite fails to instance while main.crdt holds the last good build', () => {
    let result: Awaited<ReturnType<typeof getAllComposites>>

    beforeEach(async () => {
      await fs.writeFile(path.join(directory, 'main.crdt'), LAST_GOOD_CRDT)
      await fs.writeFile(path.join(directory, 'assets', 'scene', 'main.composite'), COMPOSITE)
      jest.spyOn(Composite, 'instance').mockImplementation(() => {
        throw new Error('cannot instance')
      })
      result = await getAllComposites(components(), directory, { watch: true })
    })

    it('should keep main.crdt as it was and report the error', async () => {
      expect(await fs.readFile(path.join(directory, 'main.crdt'))).toEqual(LAST_GOOD_CRDT)
      expect(result.withErrors).toBe(true)
    })
  })

  describe('when building once and a secondary composite is broken next to a good main.composite', () => {
    let result: Promise<unknown>

    beforeEach(async () => {
      await fs.writeFile(path.join(directory, 'main.crdt'), LAST_GOOD_CRDT)
      await fs.writeFile(path.join(directory, 'assets', 'scene', 'main.composite'), COMPOSITE)
      await fs.writeFile(path.join(directory, 'assets', 'scene', 'room.composite'), '{ not json')
      result = getAllComposites(components(), directory, { watch: false })
      await result.catch(() => {})
    })

    it('should fail and name the broken composite', async () => {
      await expect(result).rejects.toBeInstanceOf(CliError)
      await expect(result).rejects.toThrow('room.composite')
    })

    it('should not write main.crdt', async () => {
      expect(await fs.readFile(path.join(directory, 'main.crdt'))).toEqual(LAST_GOOD_CRDT)
    })
  })
})
