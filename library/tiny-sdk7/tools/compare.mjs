#!/usr/bin/env node
// Builds scenes/simple and scenes/road with @dcl/sdk (sdk-commands build --production) and with
// this package, as is (the entities in main.crdt) and with `--runtime` (`main()` in the bundle),
// and prints what each sends to a client as a Markdown table: the bundle, main.crdt, and both
// together, each file compressed on its own.
//
//   node tools/compare.mjs

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { build } from '../build.mjs'

const PACKAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SDK_COMMANDS = path.join(PACKAGE, 'node_modules/@dcl/sdk-commands/dist/index.js')

function sizes(file) {
  const bytes = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0)
  if (!bytes.length) return { raw: 0, gzip: 0, brotli: 0 }
  return {
    raw: bytes.length,
    gzip: zlib.gzipSync(bytes, { level: 9 }).length,
    brotli: zlib.brotliCompressSync(bytes, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }).length
  }
}

const kb = (bytes) => (bytes ? `${(bytes / 1024).toFixed(1)} KB` : '–')
console.log('| scene | built with | game.js | main.crdt | both | gzip | brotli |')
console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: |')
for (const scene of ['simple', 'road']) {
  const dir = path.join(PACKAGE, 'scenes', scene)
  execFileSync(process.execPath, [SDK_COMMANDS, 'build', '--dir', path.join(dir, 'sdk'), '--production', '--skip-install'], {
    stdio: 'pipe'
  })
  const rows = [['`@dcl/sdk`', sizes(path.join(dir, 'sdk/bin/index.js')), sizes(path.join(dir, 'sdk/main.crdt'))]]
  for (const [name, runtime] of [
    ['`@dcl/tiny-sdk7 --runtime`', true],
    ['`@dcl/tiny-sdk7`', false]
  ]) {
    const built = await build(path.join(dir, 'tiny'), { runtime })
    rows.push([name, sizes(built.bundle), sizes(built.mainCrdt)])
  }
  for (const [name, a, b] of rows) {
    console.log(
      `| ${scene} | ${name} | ${kb(a.raw)} | ${kb(b.raw)} | ${kb(a.raw + b.raw)} | ${kb(a.gzip + b.gzip)} | ${kb(a.brotli + b.brotli)} |`
    )
  }
  // leave the scene built as is
  await build(path.join(dir, 'tiny'))
}
