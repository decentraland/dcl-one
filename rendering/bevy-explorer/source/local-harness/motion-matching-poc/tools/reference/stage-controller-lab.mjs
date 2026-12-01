import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { copyFile, cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '../..')
const local = join(root, '.local')
const name = process.env.MM_CONTROLLER_SCENE ?? 'ground-controller-lab'
const port = process.argv[2]
assert(/^[a-z0-9-]+$/.test(name))
assert(port === undefined || /^\d+$/.test(port) && +port > 1023 && +port < 65536)

const banks = [
  { id: 'emm', directory: 'emm-port-data', files: ['meta.json', 'poses.bin', 'features.bin'] },
  { id: 'kinema', directory: 'ground-parity/kinema-build', files: ['locomotion.bin'] },
]
const scene = join(local, name), src = join(scene, 'src')
const controllers = join(src, 'controllers'), data = join(scene, 'data')
await Promise.all([mkdir(controllers, { recursive: true }), mkdir(data, { recursive: true })])

const config = JSON.parse(await readFile(join(root, 'tsconfig.json'), 'utf8'))
config.compilerOptions.skipLibCheck = true
const meta = JSON.parse(await readFile(join(root, 'scene.json'), 'utf8'))
meta.display = { title: 'Ground Controller Lab', description: 'Interactive comparison of native grounded controller ports' }
await Promise.all([
  ...['main.crdt', 'package.json', '.dclignore'].map(file => copyFile(join(root, file), join(scene, file))),
  ...['ponton.ts', 'emm.ts'].map(file => copyFile(join(root, 'references', file), join(src, file))),
  ...['contract', 'registry', 'scene', 'ponton', 'emm', 'kinema'].map(file =>
    copyFile(join(root, 'references', 'controllers', file + '.ts'), join(controllers, file + '.ts'))),
  cp(join(root, 'references', 'controllers', 'kinema'), join(controllers, 'kinema'), { recursive: true }),
  writeFile(join(src, 'index.ts'), "export { main } from './controllers/scene.ts'\n"),
  writeFile(join(scene, 'tsconfig.json'), JSON.stringify(config)),
  writeFile(join(scene, 'scene.json'), JSON.stringify(meta)),
])

const chunkBytes = 1024 * 1024
const assets = []
for (const bank of banks) {
  for (const file of bank.files) {
    const bytes = await readFile(join(local, bank.directory, file))
    const base = bank.id + '-' + file
    const chunks = Math.ceil(bytes.length / chunkBytes)
    for (let i = 0; i < chunks; i++) {
      await writeFile(join(data, base + '-' + i + '.bin'), bytes.subarray(i * chunkBytes, (i + 1) * chunkBytes))
    }
    assets.push({ port: bank.id, name: file, base, chunks, chunkBytes, bytes: bytes.length })
  }
}
await writeFile(join(controllers, 'scene-assets.ts'),
  'export const assets = ' + JSON.stringify(assets) +
  '\nexport const traceMovement = ' + (process.env.MM_CONTROLLER_TRACE === '1') + '\n')

const sdk = join(root, 'node_modules', '@dcl', 'sdk-commands')
const pkg = JSON.parse(await readFile(join(sdk, 'package.json'), 'utf8'))
const cli = join(sdk, typeof pkg.bin === 'string' ? pkg.bin : pkg.bin['sdk-commands'])
function run(...args) {
  return new Promise((ok, fail) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: scene, stdio: 'inherit', windowsHide: true })
    child.once('error', fail)
    child.once('exit', code => code === 0 ? ok() : fail(Error('SDK ' + args[0] + ' exited ' + code)))
  })
}
await run('build', '--skip-install', '--production')
if (port) await run('start', '--port', port, '--no-browser', '--no-client', '--skip-build', '--no-watch')
