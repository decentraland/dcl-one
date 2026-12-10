import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { getFilePathsSync, getPathsSync, getSnippetsfile } from '../../scripts/utils/getFilePathsSync'
import generateTypes from '../../scripts/protocol-buffer-generation/generateExportedTypes'

// A file system lists a folder in an order of its own (one sorts ignoring case, another by a hash of the name):
// here every folder is listed in the reverse of the sorted order.
jest.mock('fs', () => {
  const actual = jest.requireActual('fs')
  return { ...actual, readdirSync: (dir: string) => [...actual.readdirSync(dir)].sort().reverse() }
})

const NAMES = ['Beta', 'Zeta', '_x', 'alpha', 'b.proto', 'b_c.proto', 'delta', 'gamma', 'x.y', 'x_y', 'zeta2', '~z']

describe('the readers of a folder', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'file-paths-'))
    mkdirSync(join(dir, 'folder'))
    for (const name of NAMES) {
      writeFileSync(join(dir, name), '')
      writeFileSync(join(dir, 'folder', name), '')
    }
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  const sorted = [...NAMES].sort()
  const before = sorted.filter((name) => name < 'folder')
  const after = sorted.filter((name) => name > 'folder')
  const inFolder = sorted.map((name) => `folder/${name}`)

  it('getFilePathsSync lists the names of a folder sorted by code unit', () => {
    expect(getFilePathsSync(dir, false)).toEqual(sorted)
    expect(getFilePathsSync(dir)).toEqual([...before, ...inFolder, ...after])
  })

  it('getPathsSync lists them in the same order, each folder before what it holds', () => {
    expect(getPathsSync(dir).map((item) => item.path)).toEqual([...before, 'folder', ...inFolder, ...after])
    expect(getPathsSync(dir, false).map((item) => item.path)).toEqual([...before, 'folder', ...after])
  })

  it('getSnippetsfile lists the folders of a folder sorted by code unit, without dist', () => {
    const folders = ['Zeta', 'alpha', 'dist', 'x_y', 'x.y']
    for (const name of folders) mkdirSync(join(dir, 'snippets', name), { recursive: true })
    writeFileSync(join(dir, 'snippets', 'a-file'), '')
    expect(getSnippetsfile(join(dir, 'snippets'))).toEqual(['Zeta', 'alpha', 'x.y', 'x_y'])
  })

  it('the exported types name the generated files of each folder sorted by code unit', () => {
    const folders = ['pb/decentraland/sdk/components/common', 'pb/decentraland/common']
    for (const folder of folders) {
      mkdirSync(join(dir, folder), { recursive: true })
      for (const name of ['texture', 'Border_rect', 'camera_type', 'id']) {
        writeFileSync(join(dir, folder, `${name}.gen.ts`), '')
      }
    }
    generateTypes(dir)
    const exported = readFileSync(join(dir, 'types.gen.ts'), 'utf-8').match(/(?<=export \* from '\.)[^']+/g)
    expect(exported).toEqual(
      folders.flatMap((folder) => ['Border_rect', 'camera_type', 'texture'].map((name) => `/${folder}/${name}.gen`))
    )
  })
})
