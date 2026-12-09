#!/usr/bin/env node
// Builds scenes/simple and scenes/road with this package and with @dcl/sdk (sdk-commands build
// --production), and prints the size of each bundle as a Markdown table.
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
  const code = fs.readFileSync(file)
  return {
    raw: code.length,
    gzip: zlib.gzipSync(code, { level: 9 }).length,
    brotli: zlib.brotliCompressSync(code, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }).length
  }
}

const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`
const rows = []
for (const scene of ['simple', 'road']) {
  const dir = path.join(PACKAGE, 'scenes', scene)
  execFileSync(process.execPath, [SDK_COMMANDS, 'build', '--dir', path.join(dir, 'sdk'), '--production', '--skip-install'], {
    stdio: 'pipe'
  })
  const sdk = sizes(path.join(dir, 'sdk/bin/index.js'))
  const tiny = sizes(await build(path.join(dir, 'tiny')))
  for (const [name, size] of [
    ['@dcl/sdk', sdk],
    ['@dcl/tiny-sdk7', tiny]
  ]) {
    rows.push(`| ${scene} | ${name} | ${kb(size.raw)} | ${kb(size.gzip)} | ${kb(size.brotli)} |`)
  }
  rows.push(
    `| ${scene} | ratio | ${(sdk.raw / tiny.raw).toFixed(0)}× smaller | ${(sdk.gzip / tiny.gzip).toFixed(0)}× | ${(sdk.brotli / tiny.brotli).toFixed(0)}× |`
  )
}
console.log('| scene | built with | game.js | gzip | brotli |')
console.log('| --- | --- | ---: | ---: | ---: |')
for (const row of rows) console.log(row)
