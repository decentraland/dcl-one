// Bundle creator code + our glue into one script (what the client would compile inside the sandbox).
import * as esbuild from 'esbuild'
import path from 'node:path'
const root = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const creator = process.argv[2] || path.join(root, 'creator/controller.ts')
const out = process.argv[3] || path.join(root, 'out/cell.js')
const r = await esbuild.build({
  entryPoints: [path.join(root, 'glue/cell-glue.ts')], bundle: true, format: 'iife', target: 'es2020', minify: true,
  outfile: out, alias: { '@creator': creator, '@dcl/sdk/math': '@dcl/ecs-math', '@dcl/sdk/movement': path.join(root, 'sdk/movement.ts') },
  nodePaths: [path.join(root, 'node_modules')], logLevel: 'warning', metafile: true,
})
console.log('bundle', out, Object.values(r.metafile.outputs)[0].bytes, 'bytes')
