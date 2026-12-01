import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '../..')
const course = resolve(root, '.local/gasp-contract-gap-track')
const tape = JSON.parse(await readFile(resolve(import.meta.dirname, 'gasp-hurdle-gap-contract.json'), 'utf8'))
const [x, y, z] = tape.bevySpawn
const parcels = Array.from({ length: 80 }, (_, i) => (20 + Math.floor(i / 8)) + ',' + (40 + i % 8))
await mkdir(resolve(course, 'src'), { recursive: true })
await Promise.all([
  copyFile(resolve(import.meta.dirname, 'gasp-hurdle-gap-track.ts'), resolve(course, 'src/index.ts')),
  copyFile(resolve(root, 'package.json'), resolve(course, 'package.json')),
  writeFile(resolve(course, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { module: 'ESNext', moduleResolution: 'bundler', target: 'ES2020', skipLibCheck: true },
    include: ['src'],
  })),
  writeFile(resolve(course, '.dclignore'), '.dclignore\nnode_modules\nsrc\n*.json\nbin/*.map\n'),
  writeFile(resolve(course, 'scene.json'), JSON.stringify({
    ecs7: true, runtimeVersion: '7', main: 'bin/game.js',
    display: { title: 'Locomotion Track' }, contact: { name: '', email: '' },
    scene: { base: '20,40', parcels },
    spawnPoints: [{ name: tape.gaspTraversalContract.spawn, default: true,
      position: { x, y, z }, cameraTarget: { x, y: y + 1.5, z: z + 4 } }],
  })),
])
console.log(course)
