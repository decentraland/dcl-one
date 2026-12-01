import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const args = process.argv.slice(2)
const values = flag => args.filter(arg => arg.startsWith(flag + '=')).map(arg => arg.slice(flag.length + 1))
const banks = values('--bank')
const calibrationPaths = values('--calibration')
const holdoutPaths = values('--holdout')
assert(calibrationPaths.length && holdoutPaths.length && banks.length < 2 &&
  args.length === banks.length + calibrationPaths.length + holdoutPaths.length,
  'Use [--bank=motion.json] --calibration=<tape or directory> --holdout=<tape or directory>')

const hash = data => createHash('sha256').update(data).digest('hex')
const wrap = degrees => ((degrees % 360 + 540) % 360) - 180
const moving = ({forward, right, jump}) => forward !== 0 || right !== 0 || jump

async function load(paths) {
  const files = []
  for (const path of paths) {
    if ((await stat(path)).isDirectory()) {
      files.push(...(await readdir(path)).filter(name => name.endsWith('.tape.json')).map(name => resolve(path, name)))
    } else files.push(resolve(path))
  }
  assert(files.length, 'Expected one or more 60 Hz native input tapes')
  return Promise.all([...new Set(files)].map(async file => {
    const raw = await readFile(file, 'utf8')
    const {name, hz, settle, frames} = JSON.parse(raw)
    assert(typeof name === 'string' && hz === 60 && Array.isArray(frames) &&
      Number.isInteger(settle) && settle >= 0 && settle < frames.length, 'Invalid native input tape: ' + file)
    assert(frames.every(({forward, right, cameraYawDegrees, walk, sprint, jump}) =>
      [-1, 0, 1].includes(forward) && [-1, 0, 1].includes(right) && Number.isFinite(cameraYawDegrees) &&
      [walk, sprint, jump].every(value => typeof value === 'boolean')), 'Invalid tape frame: ' + file)

    // Drop idle padding and absolute spawn yaw. Renamed or mirrored versions of
    // an identical maneuver are useful regressions but cannot certify a holdout.
    const first = frames.findIndex(moving)
    assert(first >= 0, 'Tape has no motion: ' + file)
    const sequence = frames.slice(first, frames.findLastIndex(moving) + 2)
    const yaw = sequence[0].cameraYawDegrees
    const representations = [1, -1].map(side => hash(JSON.stringify(sequence.map(frame => [
      frame.forward, side * frame.right, frame.walk, frame.sprint, frame.jump,
      Math.round(1000 * wrap(side * (frame.cameraYawDegrees - yaw))),
    ]))))
    return {name, file, tapeHash: hash(raw), maneuver: representations.sort()[0]}
  }))
}

const [calibration, holdout] = await Promise.all([load(calibrationPaths), load(holdoutPaths)])
const failures = []
let verifiedSegments = 0
let bankHash
if (banks.length) {
  const raw = await readFile(banks[0])
  bankHash = hash(raw)
  const {segments} = JSON.parse(raw)
  const calibrationNames = new Set(calibration.map(({name}) => name))
  assert(Array.isArray(segments) && segments.length, 'Expected source labels in the recorded segment bank')
  for (const {id, kind} of segments) {
    assert(typeof id === 'string' && typeof kind === 'string', 'Missing recorded source segment label')
    if (id === 'idle' && kind === 'idle') continue // Captured at the start of the first tape.
    let source = id
    const edge = /-(start|stop|turn|gait)-\d+$/.exec(id)
    if (edge?.[1] === kind) source = id.slice(0, edge.index)
    if (kind === 'land' && id.endsWith('-land')) source = id.slice(0, -5)
    if (calibrationNames.has(source)) verifiedSegments++
    else failures.push({unmappedSegment: id})
  }
}
for (const tape of holdout) {
  for (const fit of calibration) {
    if (fit.name === tape.name || fit.maneuver === tape.maneuver) {
      failures.push({holdout: tape.name, calibration: fit.name, sameManeuver: fit.maneuver === tape.maneuver})
    }
  }
}

const pass = failures.length === 0
console.log(JSON.stringify({pass, bankHash, verifiedSegments, calibration, holdout, failures}))
if (!pass) process.exitCode = 1
