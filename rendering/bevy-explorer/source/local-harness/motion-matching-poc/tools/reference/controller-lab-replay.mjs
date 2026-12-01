import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { groundInputs } from './ground-cases.mjs'
import { measureGround, oracleFailures } from './ground-motion-report.mjs'

const [mode, bank, output, ...oracles] = process.argv.slice(2)
assert(mode && bank && output && oracles.length,
  'Use <mode> <bank directory> <output directory> <native comparison JSON files...>')
const root = resolve(import.meta.dirname, '../..')
const require = createRequire(import.meta.url)
const { outputFiles } = await build({
  entryPoints: [join(root, 'references', 'controllers', 'registry.ts')],
  bundle: true, write: false, format: 'esm', platform: 'node',
  plugins: [{ name: 'local-sdk', setup(builder) {
    builder.onResolve({ filter: /^@dcl\/(?:sdk\/(?:math|text-codec)|ecs-math)$/ },
      args => ({ path: require.resolve(args.path) }))
  } }],
})
const { controllerPorts } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
const port = controllerPorts.find(port => port.id === mode)
assert(port, 'Unknown ground controller ' + mode)
const player = await port.create(name => readFile(join(bank, name)))
await mkdir(output, { recursive: true })
const json = async file => JSON.parse(await readFile(file, 'utf8'))
let passed = 0
for (const file of oracles) {
  const { mode: source, scenario, native: recorded, firstSampleAfterStep = false } = await json(file)
  assert.equal(source, mode)
  assert(/^[\w.-]+$/.test(scenario))
  const fixture = await json(join(root, '.local', 'ground-parity', 'cases', scenario + '.json'))
  const warmup = Math.round(fixture.settle * port.hz)
  const inputs = groundInputs(fixture, port.hz)
  const originStep = warmup + Number(firstSampleAfterStep)
  assert(warmup >= 1 && [inputs.length - warmup, inputs.length - originStep + 1].includes(recorded.length))
  const nativeOrigin = { x: recorded[0].x, z: recorded[0].z }
  const native = recorded.map(row => ({ ...row, x: row.x - nativeOrigin.x, z: row.z - nativeOrigin.z }))
  const step = ({ right, fwd: forward, yaw: cameraYaw, walk, sprint }) => player.step({ right, forward, cameraYaw, walk, sprint })
  let state = player.reset(fixture.camera_yaw)
  for (const input of inputs.slice(0, originStep)) state = step(input)
  const originX = state.x, originZ = state.z
  const synthetic = Array.from({ length: native.length }, (_, tick) => {
    if (tick) state = step(inputs[originStep + tick - 1])
    const hasStepVelocity = firstSampleAfterStep || tick > 0
    return { tick, t: tick / port.hz, x: state.x - originX, z: state.z - originZ,
      vx: hasStepVelocity ? state.vx : 0, vz: hasStepVelocity ? state.vz : 0, yaw: state.yaw }
  })
  const summary = measureGround(native, synthetic)
  const failures = oracleFailures(summary)
  if (!failures.length) passed++
  await writeFile(join(output, scenario + '.json'), JSON.stringify({
    mode, scenario, clockHz: port.hz, native, synthetic, nativeOrigin, syntheticOrigin: { x: originX, z: originZ }, summary, failures,
  }) + '\n')
  if (failures.length) console.log(JSON.stringify({ scenario, failures }))
}
console.log(JSON.stringify({ mode, passed, tested: oracles.length }))
if (passed !== oracles.length) process.exitCode = 1
