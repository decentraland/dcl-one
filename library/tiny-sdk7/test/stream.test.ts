// The CRDT stream of a scene built with this package against the same scene built with @dcl/sdk
// (sdk-commands build --production): what every update sends must be the same bytes.
//
//   scenes/simple, scenes/road            the two scenes of the proof of concept
//   test/fixtures/every-component         one entity per component, in the order @dcl/sdk sends
//   test/fixtures/updates                 changes across ticks: resends, deletes, removed entities
//
// Each has a `tiny` and an `sdk` folder with the same scene; only the imports differ.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { build } from '../build.mjs'
import { play, messages, describe } from './harness.ts'

const PACKAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SDK_COMMANDS = path.join(PACKAGE, 'node_modules/@dcl/sdk-commands/dist/index.js')
const UPDATES = 8

const SCENES = ['scenes/simple', 'scenes/road', 'test/fixtures/every-component', 'test/fixtures/updates']

function buildWithSdk(dir: string) {
  execFileSync(process.execPath, [SDK_COMMANDS, 'build', '--dir', dir, '--production', '--skip-install'], {
    stdio: 'pipe'
  })
  return path.join(dir, 'bin/index.js')
}

for (const scene of SCENES) {
  test(`${scene} sends what @dcl/sdk sends`, async () => {
    const dir = path.join(PACKAGE, scene)
    const sdk = await play(buildWithSdk(path.join(dir, 'sdk')), UPDATES)
    const tiny = await play(await build(path.join(dir, 'tiny')), UPDATES)
    assert.deepEqual(tiny.logs, [], 'the tiny scene logged')
    assert.deepEqual(sdk.logs, [], 'the @dcl/sdk scene logged')
    assert.equal(tiny.sent.length, UPDATES)
    assert.equal(sdk.sent.length, UPDATES)
    assert.ok(sdk.sent[0].length > 0, 'the @dcl/sdk scene sent nothing')
    for (let k = 0; k < UPDATES; k++) {
      // the messages one per line first, for a readable failure; then the bytes
      assert.deepEqual(messages(tiny.sent[k]).map(describe), messages(sdk.sent[k]).map(describe), `update ${k + 1}`)
      assert.ok(Buffer.from(tiny.sent[k]).equals(Buffer.from(sdk.sent[k])), `update ${k + 1}`)
    }
  })
}
