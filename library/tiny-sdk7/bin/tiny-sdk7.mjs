#!/usr/bin/env node
// tiny-sdk7 build [--dir <scene>] [--dev] [--runtime]
//
// Builds a scene (see ../build.mjs): a scene that only sets up entities gets them in main.crdt
// and the shared few-byte bundle; any other gets its bundle. Prints which, and the sizes.

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { build } from '../build.mjs'

function usage(message) {
  if (message) console.error(message)
  console.error('usage: tiny-sdk7 build [--dir <scene>] [--dev] [--runtime]')
  process.exit(2)
}

const args = process.argv.slice(2)
if (args[0] !== 'build') usage(args[0] ? `unknown command ${args[0]}` : '')
let dir = process.cwd()
let dev = false
let runtime = false
for (let k = 1; k < args.length; k++) {
  if (args[k] === '--dir') dir = path.resolve(args[++k] ?? usage('--dir takes a folder'))
  else if (args[k] === '--dev') dev = true
  else if (args[k] === '--runtime') runtime = true
  else usage(`unknown option ${args[k]}`)
}

let built
try {
  built = await build(dir, { dev, runtime })
} catch (error) {
  console.error(error.message)
  process.exit(1)
}
function size(file) {
  const bytes = fs.readFileSync(file)
  const gzip = zlib.gzipSync(bytes, { level: 9 }).length
  const brotli = zlib.brotliCompressSync(bytes).length
  return `${path.relative(dir, file)} ${bytes.length} bytes (${gzip} gzip, ${brotli} brotli)`
}
const where = path.relative(process.cwd(), dir) || '.'
if (built.runs) console.log(`${where}: main() runs in the scene, as ${built.runs}; ${size(built.bundle)}`)
else console.log(`${where}: its entities are in ${size(built.mainCrdt)}; ${size(built.bundle)}, the same for every such scene`)
