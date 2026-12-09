// Builds a scene: its src/index.ts into the file its scene.json names as `main`, and main.crdt.
//
// The bundle is one CommonJS file that exports `onStart` and `onUpdate` and requires nothing but
// `~system/*`. The scene's `main()`, when it exports one, runs at the start of the first update.
//
// Most scenes made with this package only set up entities, so the build plays the bundle (as
// ../play.mjs does, against a fake engine) and looks at what it did. When its first update is
// all it does, and that update depends on nothing the build cannot know (no `~system` call, no
// timer, no `Math.random` or clock, nothing logged, nothing deleted), the build:
// - writes that update to main.crdt, as @dcl/sdk writes a composite's: PUT messages at
//   timestamp 0. A client applies main.crdt before the scene's code runs;
// - writes in place of the bundle the same few bytes for every such scene, which only answer
//   each update with nothing to send. A content server keeps one copy of them.
// Otherwise the bundle is written, `main()` runs in the scene, and main.crdt is empty, as
// sdk-commands writes it for a scene with no composite. `runtime` asks for that always.
// `dev` leaves the bundle unminified, with an inline source map.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import * as esbuild from 'esbuild'
import { play, messages } from './play.mjs'

const PACKAGE = path.dirname(fileURLToPath(import.meta.url))

/** The bundle of a scene whose state is all in main.crdt. */
export const STATIC_RUNTIME =
  '"use strict";const{crdtSendToRenderer:s}=require("~system/EngineApi"),d=new Uint8Array(0);' +
  'exports.onStart=async function(){};exports.onUpdate=async function(){await s({data:d})};\n'

// how many updates the build plays a scene for
const UPDATES = 5

/** Writes src/generated when it is missing. */
export function generate() {
  if (!fs.existsSync(path.join(PACKAGE, 'src/generated/components.ts'))) {
    execFileSync(process.execPath, [path.join(PACKAGE, 'codegen/generate.mjs')], { stdio: 'inherit' })
  }
}

/**
 * Why the scene has to run in the scene runtime; null when its first update is all it does.
 * @param {import('./play.mjs').Played} played
 */
export function whyItRuns(played) {
  const calls = [...new Set(played.calls.filter((call) => call !== 'EngineApi.crdtSendToRenderer'))]
  if (calls.length) return `it calls ${calls.join(', ')}`
  if (played.unknowable.length) return `it reads ${played.unknowable.join(', ')}`
  if (played.logs.length) return `it logs: ${played.logs[0]}`
  if (played.sent.slice(1).some((payload) => payload.length)) return 'it changes its entities after the first update'
  if (messages(played.sent[0] ?? new Uint8Array()).some((message) => message.type !== 1)) {
    return 'its first update deletes'
  }
  return null
}

/**
 * The PUT messages of a payload with their timestamps at 0, as main.crdt holds them.
 * @param {Uint8Array} payload
 */
export function asMainCrdt(payload) {
  const out = new Uint8Array(payload)
  const view = new DataView(out.buffer)
  for (let at = 0; at < out.length; at += view.getUint32(at, true)) view.setUint32(at + 16, 0, true)
  return out
}

/**
 * Builds the scene in `dir`.
 * @param {string} dir
 * @param {{ dev?: boolean, runtime?: boolean }} [options]
 * @returns {Promise<{ bundle: string, mainCrdt: string, runs: string | null }>} the files written,
 *   and why `main()` runs in the scene (null when its state is in main.crdt)
 */
export async function build(dir, { dev = false, runtime = false } = {}) {
  const sceneJson = JSON.parse(fs.readFileSync(path.join(dir, 'scene.json'), 'utf8'))
  if (sceneJson.runtimeVersion !== '7') throw new Error(`${dir}/scene.json: runtimeVersion must be "7"`)
  const entry = path.join(dir, 'src/index.ts')
  const bundle = path.join(dir, sceneJson.main ?? 'bin/index.js')
  const mainCrdt = path.join(dir, 'main.crdt')
  generate()
  const result = await esbuild.build({
    stdin: {
      contents: [
        `import { main } from ${JSON.stringify(entry)}`,
        `import { run } from '@dcl/tiny-sdk7'`,
        `const scene = run(main)`,
        `exports.onStart = scene.onStart`,
        `exports.onUpdate = scene.onUpdate`
      ].join('\n'),
      resolveDir: dir,
      sourcefile: 'scene-entry.ts',
      loader: 'ts'
    },
    bundle: true,
    format: 'cjs',
    platform: 'neutral',
    target: 'es2020',
    outfile: bundle,
    write: false,
    external: ['~system/*'],
    alias: { '@dcl/tiny-sdk7': path.join(PACKAGE, 'src/index.ts') },
    minify: !dev,
    sourcemap: dev ? 'inline' : false,
    treeShaking: true,
    legalComments: 'none',
    logLevel: 'warning',
    logOverride: {
      // a scene with no `main` does its work as its module runs
      'import-is-undefined': 'silent',
      // `exports` is the scene runtime's CommonJS object
      'commonjs-variable-in-esm': 'silent'
    }
  })
  const code = result.outputFiles[0].text

  let runs = runtime ? 'asked to (--runtime)' : null
  let first = new Uint8Array()
  if (!runs) {
    try {
      const played = await play(code, { updates: UPDATES, filename: bundle })
      runs = whyItRuns(played)
      first = played.sent[0] ?? first
    } catch (error) {
      runs = `the build could not play it: ${error instanceof Error ? error.message : String(error)}`
    }
  }
  fs.mkdirSync(path.dirname(bundle), { recursive: true })
  fs.writeFileSync(bundle, runs ? code : STATIC_RUNTIME)
  fs.writeFileSync(mainCrdt, runs ? new Uint8Array() : asMainCrdt(first))
  return { bundle, mainCrdt, runs }
}
