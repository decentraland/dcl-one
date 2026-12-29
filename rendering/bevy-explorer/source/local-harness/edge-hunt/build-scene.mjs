// Rebuilds the committed track/ from scene/index.ts with the movement scene's own SDK pins and exporter.
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const source = join(here, '../..')
const work = join(here, 'build/scene')
const out = join(here, 'track')
for (const path of [work, out]) rmSync(path, { recursive: true, force: true })
mkdirSync(join(work, 'src'), { recursive: true })
for (const name of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.json', '.dclignore']) {
  copyFileSync(join(source, 'movement-scene', name), join(work, name))
}
copyFileSync(join(here, 'scene/index.ts'), join(work, 'src/index.ts'))
const parcels = []
for (let x = 20; x < 36; x++) for (let z = 40; z < 56; z++) parcels.push(`${x},${z}`)
writeFileSync(join(work, 'scene.json'), JSON.stringify({
  ecs7: true, runtimeVersion: '7', main: 'bin/game.js',
  display: { title: 'Edge Hunt Track', description: 'Flat track with switchable load' },
  scene: { base: '20,40', parcels },
  // The load pads of scene/index.ts.
  spawnPoints: [['empty', 98], ['crowd', 118], ['layers', 138], ['both', 158]].map(([name, x]) =>
    ({ name, default: name === 'empty', position: { x, y: 0, z: 8 }, cameraTarget: { x, y: 1.5, z: 40 } })),
  requiredPermissions: [], featureToggles: { portableExperiences: 'enabled' },
}))
writeFileSync(join(work, 'main.crdt'), '')
const run = (command, args) => execFileSync(command, args, { cwd: work, stdio: 'inherit', shell: process.platform === 'win32' && command === 'pnpm' })
run('pnpm', ['install', '--frozen-lockfile'])
run(process.execPath, [join(source, 'scripts/scene-export.mjs'), work, 'track', out, '--baseUrl', '../'])
const [urn] = JSON.parse(readFileSync(join(out, 'track/about'), 'utf8')).configurations.scenesUrn
const cid = /^urn:decentraland:entity:(baf[a-z2-7]+)/.exec(urn)[1]
const entity = JSON.parse(readFileSync(join(out, cid), 'utf8'))
if (!entity.content.some(item => item.file === 'bin/game.js')) throw Error('The track has no compiled entry point')
writeFileSync(join(out, 'cid.txt'), cid)
console.log(`Track ${cid}`)
