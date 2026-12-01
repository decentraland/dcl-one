import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, readFile, readdir, writeFile, copyFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import esbuild from 'esbuild'
import { cameraCircle, cameraYawAt } from './camera-circle.mjs'
import { lateralReversals } from './lateral-reversals.mjs'

const exec = promisify(execFile)
const HZ = 60
const radians = Math.PI / 180
const at = name => new URL(name, import.meta.url)

export function itsAshnInputs(scenario) {
  assert.equal(scenario.fps, HZ, 'Use the 60 Hz LOCOMOTION input variant')
  const settle = Math.round((scenario.settle ?? 0) * HZ)
  const n = settle + Math.round(scenario.duration * HZ)
  let event = 0, control = {}
  const frames = Array.from({length: n}, (_, i) => {
    const t = (i - settle) / HZ
    while (event < scenario.events.length && scenario.events[event].t <= t + 1e-9) {
      control = {...control, ...scenario.events[event++]}
    }
    assert(!control.jump, 'ItsAshn parity currently covers grounded movement')
    const yaw = cameraYawAt(scenario, t) * radians
    const right = control.right ?? 0, forward = control.fwd ?? 0
    return [right * Math.cos(yaw) + forward * Math.sin(yaw),
      forward * Math.cos(yaw) - right * Math.sin(yaw),
      Boolean(control.walk), Boolean(control.sprint)]
  })
  return {flat: true, frames}
}

export async function runItsAshnOracle({godot, project, output, name, input, timeout = 40_000}) {
  const inputPath = join(output, name + '.input.json')
  const tracePath = join(output, name + '.godot.json')
  await writeFile(inputPath, JSON.stringify(input))
  const args = ['--headless', '--fixed-fps', String(HZ), '--log-file', join(output, name + '.godot.log'),
    '--path', project, '-s', 'itsashn-oracle.gd', '--', 'inputs=' + inputPath, 'out=' + tracePath]
  await exec(godot, args, {windowsHide: true, timeout})
  const native = JSON.parse(await readFile(tracePath, 'utf8'))
  assert.equal(native.version, 1)
  assert.equal(native.frames.length, input.frames.length)
  return native.frames
}

const stats = () => {
  let max = 0, squares = 0, samples = 0
  return {
    push(x) { assert(Number.isFinite(x)); max = Math.max(max, Math.abs(x)); squares += x * x; samples++ },
    result() { return {rms: samples ? Math.sqrt(squares / samples) : 0, max, samples} }
  }
}
const angle = x => Math.atan2(Math.sin(x), Math.cos(x))

export function compareItsAshn(data, rawPort, fullPort, input, native) {
  let sameClip = 0, exactSelection = 0, exactContact = 0
  const root = stats(), yaw = stats(), speed = stats(), phase = stats(), rate = stats(), path = stats()
  const rawJoints = stats(), ikJoints = stats(), fullJoints = stats(), fullRotations = stats(), feet = stats()
  const feetIndices = data.feet.legs.map(leg => leg[2])
  const mismatches = []
  rawPort.reset(input.initialYaw ?? 0)
  fullPort.reset(input.initialYaw ?? 0)
  for (const [i, keys] of input.frames.entries()) {
    const ref = native[i]
    assert.equal(ref.tick, i, 'Godot skipped a fixed tick')
    const raw = rawPort.step(...keys)
    const full = fullPort.step(...keys)
    const debug = fullPort.debug
    root.push(Math.hypot(full[0] - ref.root[0], full[1] - ref.root[1]))
    yaw.push(angle(full[2] - ref.root[2]) / radians)
    speed.push(Math.hypot(full[3] - ref.root[3], full[4] - ref.root[4]))
    rate.push(debug.rate - ref.rate)
    if (full[5] === ref.root[5]) {
      sameClip++
      const clip = data.clips[full[5]], diff = Math.abs(fullPort.clipTime - ref.phase)
      phase.push(1000 * (clip.loop ? Math.min(diff, Math.abs(clip.duration - diff)) : diff))
    } else {
      mismatches.push({tick: i, port: data.clips[full[5]].name, godot: ref.name})
    }
    exactSelection += Number(debug.lastFrame === ref.match && full[6] === ref.root[6])
    exactContact += Number(debug.leftContact === ref.contact[0] && debug.rightContact === ref.contact[1])
    for (let j = 0; j < fullPort.path.length; j += 3) {
      path.push(Math.hypot(fullPort.path[j] - ref.path[j], fullPort.path[j + 2] - ref.path[j + 2]))
    }
    for (let j = 0; j < data.jointCount; j++) {
      const o = 7 + j * 3, n = j * 7, q = j * 4
      const dist = (a, b) => Math.hypot(a[o] - b[n], a[o + 1] - b[n + 1], a[o + 2] - b[n + 2])
      rawJoints.push(dist(raw, ref.raw))
      ikJoints.push(dist(raw, ref.final))
      const fullError = dist(full, ref.final)
      fullJoints.push(fullError)
      if (feetIndices.includes(j)) feet.push(fullError)
      let dot = 0, normA = 0, normB = 0
      for (let k = 0; k < 4; k++) {
        const a = fullPort.orientations[q + k], b = ref.final[n + 3 + k]
        dot += a * b; normA += a * a; normB += b * b
      }
      fullRotations.push(2 * Math.acos(Math.min(1, Math.abs(dot) / Math.sqrt(normA * normB))) / radians)
    }
  }
  return {frames: input.frames.length, sameClip, exactSelection, exactContact, mismatches,
    rootMeters: root.result(), yawDegrees: yaw.result(), speedMetersSec: speed.result(),
    phaseMillis: phase.result(), playbackRate: rate.result(), pathMeters: path.result(),
    rawJointsMeters: rawJoints.result(), nativeFootCorrectionMeters: ikJoints.result(),
    finalJointsMeters: fullJoints.result(), finalRotationsDegrees: fullRotations.result(), feetMeters: feet.result()}
}

async function main() {
  const args = process.argv.slice(2)
  function option(name, defaultValue) {
    const i = args.indexOf(name)
    if (i < 0) return defaultValue
    return args.splice(i, 2)[1]
  }
  const work = resolve(option('--work', '.local/night-itsashn'))
  const godot = resolve(option('--godot', join(work, 'godot/Godot_v4.7.2-stable_win64_console.exe')))
  const project = resolve(option('--project', join(work, 'native')))
  const dataDir = resolve(option('--data', join(work, 'data')))
  const output = resolve(option('--out', join(work, 'parity')))
  const suite = option('--suite')
  const assertParity = args.includes('--check')
  const extra = args.includes('--extra') ? [cameraCircle, ...lateralReversals] : []
  const files = args.filter(arg => !arg.startsWith('--'))
  if (suite) {
    for (const file of await readdir(suite)) if (file.endsWith('__fps60.json')) files.push(join(suite, file))
  }
  assert(files.length || extra.length, 'Pass LOCOMOTION scenario files, --suite <directory>, or --extra')
  await mkdir(output, {recursive: true})
  await copyFile(at('./itsashn-oracle.gd'), join(project, 'itsashn-oracle.gd'))
  const result = await esbuild.build({
    entryPoints: [fileURLToPath(at('../../references/itsashn.ts'))],
    bundle: true, write: false, format: 'esm'
  })
  const {itsAshnPlayer} = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'))
  const data = JSON.parse(await readFile(join(dataDir, 'itsashn.json'), 'utf8'))
  const payload = await readFile(join(dataDir, 'itsashn.bin'))
  const jobs = [
    ...files.map(async file => ({name: basename(file, '.json'), scenario: JSON.parse(await readFile(file, 'utf8'))})),
    ...extra.map(scenario => ({name: scenario.id, scenario}))
  ]
  const all = []
  for (const {name, scenario} of await Promise.all(jobs)) {
    const input = itsAshnInputs(scenario)
    const native = await runItsAshnOracle({godot, project, output, name, input})
    const result = compareItsAshn(data, itsAshnPlayer(data, payload, {feet: false}), itsAshnPlayer(data, payload), input, native)
    const report = {scenario: name, ...result}
    all.push(report)
    console.log('%s %d/%d clips | root %s mm | yaw %s° | joints %s mm | feet %s mm', name,
      result.sameClip, result.frames, (1000 * result.rootMeters.rms).toFixed(2),
      result.yawDegrees.rms.toFixed(3), (1000 * result.finalJointsMeters.rms).toFixed(2),
      (1000 * result.feetMeters.rms).toFixed(2))
  }
  await writeFile(join(output, 'comparison.json'), JSON.stringify(all, null, 2))
  if (assertParity) for (const row of all) {
    assert(row.sameClip >= row.frames * .95, row.scenario + ' exceeds 5% clip mismatches')
    assert(row.rootMeters.rms < .002 && row.yawDegrees.rms < .25, row.scenario + ' root diverged')
    assert(row.finalJointsMeters.rms < .015, row.scenario + ' bone positions diverged')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main()
