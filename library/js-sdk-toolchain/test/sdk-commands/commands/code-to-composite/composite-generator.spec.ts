import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'fs'
import os from 'os'
import path from 'path'

// the engine dumps are not part of this: only where the three files are written
jest.mock('../../../../packages/@dcl/ecs/dist-cjs', () => ({
  Composite: { toJson: (composite: unknown) => composite }
}))
jest.mock('@dcl/inspector', () => ({
  ...jest.requireActual('@dcl/inspector'),
  dumpEngineToComposite: () => ({ version: 1, components: [] }),
  dumpEngineToCrdtCommands: () => new Uint8Array([1, 2, 3])
}))

import { generateCompositeFiles } from '../../../../packages/@dcl/sdk-commands/src/commands/code-to-composite/composite-generator'
import { createFsComponent } from '../../../../packages/@dcl/sdk-commands/src/components/fs'

describe('code-to-composite: generateCompositeFiles', () => {
  let project: string

  // the engine as generateEntityNamesType reads it: one component with the names of the entities
  const engine: any = {
    getComponentOrNull: () => ({ componentId: 1 }),
    getEntitiesWith: () => [
      [512, { value: 'Door' }],
      [513, { value: 'Lamp' }]
    ]
  }

  // the names are written once for each set of them, so the files are generated once
  beforeAll(() => {
    project = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'code-to-composite-')))
  })

  afterAll(() => {
    rmSync(project, { recursive: true, force: true })
  })

  describe('when the files go where the command puts them in the project', () => {
    beforeAll(async () => {
      const logger: any = { log: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
      await generateCompositeFiles(
        { fs: createFsComponent(), logger },
        engine,
        project,
        path.join(project, 'assets', 'scene', 'main.composite'),
        path.join(project, 'main.crdt'),
        path.join(project, 'src', 'entity-names.ts')
      )
    })

    it('should write the composite and the crdt', () => {
      expect(JSON.parse(readFileSync(path.join(project, 'assets', 'scene', 'main.composite'), 'utf8'))).toEqual({
        version: 1,
        components: []
      })
      expect(Array.from(readFileSync(path.join(project, 'main.crdt')))).toEqual([1, 2, 3])
    })

    it('should write the entity names in the src folder of the project', () => {
      const file = path.join(project, 'src', 'entity-names.ts')
      expect(existsSync(file)).toBe(true)
      const content = readFileSync(file, 'utf8')
      expect(content).toContain('EntityNames')
      expect(content).toContain('Door')
      expect(content).toContain('Lamp')
    })
  })
})
