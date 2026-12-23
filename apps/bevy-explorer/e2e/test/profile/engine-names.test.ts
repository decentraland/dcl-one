// The names of an optimized engine's functions: read from the build's file, and refused for another engine.
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { gzipSync } from 'node:zlib'
import { checkNames, namesCommand, nameStack, readEngineNames } from '../../profile/engine-names.ts'
import { unexplainable } from '../../profile/explain-run.ts'

const REVISION = 'a'.repeat(40)

describe("when an engine's function names are read", () => {
  let dir: string
  let file: string

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'names-'))
    file = path.join(dir, 'engine-names.txt.gz')
    await writeFile(file, gzipSync(`engine ${REVISION}\n0:a::imported\n1:b\\5b7f\\5d::<impl C>::run\n3:d: e\n`))
  })

  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('should give each by its number, as Rust wrote it', async () => {
    const { revision, names } = await readEngineNames(file)
    assert.equal(revision, REVISION)
    assert.deepEqual([names[0], names[1], names[2], names[3]], ['a::imported', 'b[7f]::<impl C>::run', undefined, 'd: e'])
  })

  it('should say whose they are without reading them', async () => {
    assert.deepEqual(await readEngineNames(file, { only: 'revision' }), { revision: REVISION, names: [] })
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
  })

  it('should refuse the names of another engine', () => {
    checkNames({ revision: REVISION }, `bevy-web-${REVISION}`)
    assert.throws(() => checkNames({ revision: REVISION }, `bevy-web-${'b'.repeat(40)}`), /the names are those of the engine a{40}, and this is bevy-web-b{40}/)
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
    assert.match(namesCommand(`bevy-web-${REVISION}`)!, /gh run download .* --name bevy-explorer-names-a{40}$/)
  })

  it('should say nothing of one that no revision built', () => {
    assert.equal(namesCommand('bevy-web-local'), undefined)
  })
})
