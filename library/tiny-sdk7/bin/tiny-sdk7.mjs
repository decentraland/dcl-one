#!/usr/bin/env node
// tiny-sdk7 build [--dir <scene>] [--dev]
//
// Bundles a scene (see ../build.mjs) and prints the bundle's size.

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { build } from '../build.mjs'

function usage(message) {
  if (message) console.error(message)
  console.error('usage: tiny-sdk7 build [--dir <scene>] [--dev]')
  process.exit(2)
}

const args = process.argv.slice(2)
if (args[0] !== 'build') usage(args[0] ? `unknown command ${args[0]}` : '')
let dir = process.cwd()
let dev = false
for (let k = 1; k < args.length; k++) {
  if (args[k] === '--dir') dir = path.resolve(args[++k] ?? usage('--dir takes a folder'))
  else if (args[k] === '--dev') dev = true
  else usage(`unknown option ${args[k]}`)
}

let outfile
try {
  outfile = await build(dir, { dev })
} catch (error) {
  console.error(error.message)
  process.exit(1)
}
const code = fs.readFileSync(outfile)
const gzip = zlib.gzipSync(code, { level: 9 }).length
const brotli = zlib.brotliCompressSync(code).length
console.log(`${path.relative(process.cwd(), outfile)}: ${code.length} bytes, ${gzip} gzip, ${brotli} brotli`)
