// Bundles a scene's src/index.ts into the file its scene.json names as `main`: one CommonJS file
// that exports `onStart` and `onUpdate` and requires nothing but `~system/*`. The scene's `main()`,
// when it exports one, runs at the start of the first update. `dev` leaves the bundle unminified,
// with an inline source map.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import * as esbuild from 'esbuild'

const PACKAGE = path.dirname(fileURLToPath(import.meta.url))

/** Writes src/generated when it is missing. */
export function generate() {
  if (!fs.existsSync(path.join(PACKAGE, 'src/generated/components.ts'))) {
    execFileSync(process.execPath, [path.join(PACKAGE, 'codegen/generate.mjs')], { stdio: 'inherit' })
  }
}

/** Builds the scene in `dir`; answers the bundle's path. */
export async function build(dir, { dev = false } = {}) {
  const sceneJson = JSON.parse(fs.readFileSync(path.join(dir, 'scene.json'), 'utf8'))
  if (sceneJson.runtimeVersion !== '7') throw new Error(`${dir}/scene.json: runtimeVersion must be "7"`)
  const entry = path.join(dir, 'src/index.ts')
  const outfile = path.join(dir, sceneJson.main ?? 'bin/index.js')
  generate()
  await esbuild.build({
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
    outfile,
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
  return outfile
}
