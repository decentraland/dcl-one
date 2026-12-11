// What a scene built with this package sends against the same scene built with @dcl/sdk
// (sdk-commands build --production):
//
//   scenes/simple, scenes/road            the two scenes of the proof of concept
//   test/fixtures/every-component         one entity per component, in the order @dcl/sdk sends
//   test/fixtures/updates                 changes across ticks: resends, deletes, removed entities
//
// Each has a `tiny` and an `sdk` folder with the same scene; only the imports differ.
//
// - Built with `--runtime`, `main()` runs in the scene: what every update sends must be the same
//   bytes as @dcl/sdk's.
// - Built as is, a scene that only sets up entities has them in main.crdt: @dcl/sdk's first
//   update with its timestamps at 0, as @dcl/sdk writes main.crdt; its bundle is the shared one,
//   which sends nothing, as @dcl/sdk sends nothing after its first update. Any other scene keeps
//   its bundle and an empty main.crdt.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { build, STATIC_RUNTIME } from '../build.mjs'
import { play, messages, describe } from '../play.mjs'

const PACKAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SDK_COMMANDS = path.join(PACKAGE, 'node_modules/@dcl/sdk-commands/dist/index.js')
const UPDATES = 8

// the scenes, and whether a build puts all they do in main.crdt
const SCENES: [string, boolean][] = [
  ['scenes/simple', true],
  ['scenes/road', true],
  ['test/fixtures/every-component', true],
  ['test/fixtures/updates', false]
]

const lines = (payload: Uint8Array) => messages(payload).map(describe)

async function playFile(file: string) {
  return play(fs.readFileSync(file, 'utf8'), { updates: UPDATES, filename: file })
}

// one sdk-commands build of each scene for both tests
const sdkPlays = new Map<string, ReturnType<typeof playFile>>()
function playSdk(scene: string) {
  let played = sdkPlays.get(scene)
  if (!played) {
    const dir = path.join(PACKAGE, scene, 'sdk')
    execFileSync(process.execPath, [SDK_COMMANDS, 'build', '--dir', dir, '--production', '--skip-install'], {
      stdio: 'pipe'
    })
    played = playFile(path.join(dir, 'bin/index.js'))
    sdkPlays.set(scene, played)
  }
  return played
}

for (const [scene, isStatic] of SCENES) {
  test(`${scene}, run in the scene, sends what @dcl/sdk sends`, async () => {
    const sdk = await playSdk(scene)
    const built = await build(path.join(PACKAGE, scene, 'tiny'), { runtime: true })
    const tiny = await playFile(built.bundle)
    assert.deepEqual(tiny.logs, [], 'the tiny scene logged')
    assert.deepEqual(sdk.logs, [], 'the @dcl/sdk scene logged')
    assert.equal(tiny.sent.length, UPDATES)
    assert.equal(sdk.sent.length, UPDATES)
    assert.ok(sdk.sent[0].length > 0, 'the @dcl/sdk scene sent nothing')
    for (let k = 0; k < UPDATES; k++) {
      // the messages one per line first, for a readable failure; then the bytes
      assert.deepEqual(lines(tiny.sent[k]), lines(sdk.sent[k]), `update ${k + 1}`)
      assert.ok(Buffer.from(tiny.sent[k]).equals(Buffer.from(sdk.sent[k])), `update ${k + 1}`)
    }
  })

  test(`${scene}, built as is, ${isStatic ? 'is all in main.crdt' : 'runs in the scene'}`, async () => {
    const sdk = await playSdk(scene)
    const built = await build(path.join(PACKAGE, scene, 'tiny'))
    const mainCrdt = new Uint8Array(fs.readFileSync(built.mainCrdt))
    const tiny = await playFile(built.bundle)
    if (!isStatic) {
      assert.ok(built.runs, 'the build put a scene that keeps changing in main.crdt')
      assert.equal(mainCrdt.length, 0)
      for (let k = 0; k < UPDATES; k++) assert.deepEqual(lines(tiny.sent[k]), lines(sdk.sent[k]), `update ${k + 1}`)
      return
    }
    assert.equal(built.runs, null)
    assert.equal(fs.readFileSync(built.bundle, 'utf8'), STATIC_RUNTIME)
    const expected = messages(sdk.sent[0]).map((message) => describe({ ...message, timestamp: 0 }))
    assert.deepEqual(lines(mainCrdt), expected)
    for (let k = 0; k < UPDATES; k++) {
      assert.equal(tiny.sent[k].length, 0, `the shared bundle sent something in update ${k + 1}`)
      if (k > 0) assert.equal(sdk.sent[k].length, 0, `@dcl/sdk sent something after its first update, in update ${k + 1}`)
    }
  })
}
