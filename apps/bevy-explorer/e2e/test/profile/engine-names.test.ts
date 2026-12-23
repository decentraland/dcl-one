// The names of an optimized engine's functions: read from the build's file, and refused for another engine.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { gzipSync } from 'node:zlib'
import { checkNamesOfBuild, checkNamesOfVersion, namesCommand, nameStack, readEngineNames } from '../../profile/engine-names.ts'
import { ENGINE_WASM } from '../../driver/dcl-dev.ts'
import { unexplainable } from '../../profile/explain-run.ts'

const REVISION = 'a'.repeat(40)
const ENGINE = 'the optimized engine'
const DIGEST = createHash('sha256').update(ENGINE).digest('hex')

describe("when an engine's function names are read", () => {
  let dir: string
  let file: string

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'names-'))
    file = path.join(dir, 'engine-names.txt.gz')
    await writeFile(file, gzipSync(`engine ${REVISION} ${DIGEST}\n0:a::imported\n1:b\\5b7f\\5d::<impl C>::run\n3:d: e\n`))
  })

  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('should give each by its number, as Rust wrote it', async () => {
    const { revision, digest, names } = await readEngineNames(file)
    assert.deepEqual([revision, digest], [REVISION, DIGEST])
    assert.deepEqual([names[0], names[1], names[2], names[3]], ['a::imported', 'b[7f]::<impl C>::run', undefined, 'd: e'])
  })

  it('should say whose they are without reading them', async () => {
    assert.deepEqual(await readEngineNames(file, { only: 'owner' }), { revision: REVISION, digest: DIGEST, names: [] })
  })

  it('should make the live page explainable', async () => {
    assert.equal(await unexplainable({ names: file }), undefined)
    assert.match((await unexplainable({}))!, /the live page's engine doesn't name its functions\. Give their names with --names/)
  })

  it('should refuse a file that is no list of names', async () => {
    await writeFile(file, 'not packed')
    await assert.rejects(unexplainable({ names: file }), /can't be read as the names of an engine's functions/)
    await writeFile(file, gzipSync('0:a\n'))
    await assert.rejects(readEngineNames(file), /doesn't say which engine's functions it names/)
    await assert.rejects(readEngineNames(path.join(dir, 'none.gz')), /can't be read as the names of an engine's functions/)
  })

  describe('and the engine is the live page', () => {
    it('should accept only the names of its revision', () => {
      checkNamesOfVersion({ revision: REVISION }, `bevy-web-${REVISION}`)
      for (const version of [`bevy-web-${'b'.repeat(40)}`, `bevy-web-${REVISION}-1`, 'bevy-web-local']) {
        assert.throws(() => checkNamesOfVersion({ revision: REVISION }, version), /the names are those of the engine/, version)
      }
    })
  })

  describe('and the engine is a build in a folder', () => {
    let app: string

    beforeEach(async () => {
      app = path.join(dir, 'app')
      await mkdir(path.join(app, 'engine/pkg'), { recursive: true })
      await writeFile(path.join(app, 'index.html'), '')
      await writeFile(path.join(app, 'app.html'), '')
      await writeFile(path.join(app, 'engine/engine.js'), '')
      await writeFile(path.join(app, ENGINE_WASM), ENGINE)
      await writeFile(path.join(app, 'build-info.json'), JSON.stringify({ revision: REVISION, optimized: true }))
    })

    it('should accept the names made with its engine', async () => {
      await checkNamesOfBuild({ revision: REVISION, digest: DIGEST }, app)
      assert.equal(await unexplainable({ app, names: file }), undefined)
    })

    it('should refuse those of another build of the same revision, before a browser opens', async () => {
      await writeFile(path.join(app, ENGINE_WASM), 'built again with a change')
      await assert.rejects(checkNamesOfBuild({ revision: REVISION, digest: DIGEST }, app), /the names are those of another engine/)
      await assert.rejects(unexplainable({ app, names: file }), /the names are those of another engine/)
    })
  })
})

describe('when the page prints a stack', () => {
  it("should name the engine's functions, and no scene's", () => {
    const stack = ['Error', '    at https://dcl.dev/play/engine/pkg/webgpu_build_bg.wasm:wasm-function[1]:0x50ea69e', '    at https://dcl.dev/play/engine/pkg-scene/dcl_scene_wasm_bg.wasm:wasm-function[1]:0x1', '    at https://dcl.dev/play/engine/pkg/webgpu_build_bg.wasm:wasm-function[9]:0x2']
    assert.deepEqual(nameStack(stack.join('\n'), ['a', '<b[baac148a093b7208]::C as d::E>::run']).split('\n'), [stack[0], '    at b::C::run', stack[2], stack[3]])
  })
})

describe('when an engine without names is open', () => {
  it('should say how to get them', () => {
    assert.match(namesCommand(`bevy-web-${REVISION}`)!, /^gh run download --repo decentraland\/dcl-one --name bevy-explorer-names-a{40} /)
  })

  it('should say nothing of one that no revision built', () => {
    assert.equal(namesCommand('bevy-web-local'), undefined)
  })
})
