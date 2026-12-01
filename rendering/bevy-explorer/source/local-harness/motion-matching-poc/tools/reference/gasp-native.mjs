import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { cameraCircle, cameraYawAt } from './camera-circle.mjs'
import { lateralReversals } from './lateral-reversals.mjs'

const HZ = 60
const defaultKeys = {walk: 'LeftControl', sprint: 'LeftShift', jump: 'SpaceBar'}

export function gaspTape(scenario, keys = defaultKeys) {
  assert.equal(scenario.fps, HZ, 'Use the LOCOMOTION 60 Hz input variant')
  assert(Array.isArray(scenario.events) && scenario.events.length > 0)
  const settle = Math.round((scenario.settle ?? 0) * HZ)
  const n = settle + Math.round(scenario.duration * HZ)
  assert(n > 0)
  let edge = 0, control = {}
  const frames = Array.from({length: n}, (_, tick) => {
    const t = (tick - settle) / HZ
    while (edge < scenario.events.length && scenario.events[edge].t <= t + 1e-9) {
      control = {...control, ...scenario.events[edge++]}
    }
    const forward = control.fwd ?? 0, right = control.right ?? 0
    assert([-1, 0, 1].includes(forward) && [-1, 0, 1].includes(right),
      'This keyboard tape needs digital WASD. Use samples with held W plus continuous camera keys for a circle.')
    return {forward, right, walk: Boolean(control.walk), sprint: Boolean(control.sprint),
      jump: Boolean(control.jump), cameraYawDegrees: cameraYawAt(scenario, t),
      ...(control.strafe?{strafe:true}:{}),...(control.aim?{aim:true}:{})}
  })
  const pivot = scenario.tags?.t_switch ?? (scenario.id === cameraCircle.id ? 1.1 : 1.5)
  const captureTimes = scenario.captureTimes ?? (scenario.id === cameraCircle.id
    ? Array.from({length: 8}, (_, i) => pivot + 2.36 * i / 7)
    : [-.1, 0, .1, .2, .3, .45, .6, .8].map(delay => pivot + delay))
  assert(Array.isArray(captureTimes) && captureTimes.every(Number.isFinite), 'Expected capture times in seconds')
  const ticks = [...new Set(captureTimes.map(t => Math.round(settle + t * HZ)))].filter(tick => tick >= 0 && tick < n - 1)
  return {name: scenario.id, settle, hz: HZ, keys: {...defaultKeys, ...keys}, captureTicks: ticks, frames,
    ...(scenario.spawn ? {spawn: scenario.spawn} : {})}
}

export async function validateGaspTrace(path, tape, {selfTest, allowCmc} = {}) {
  const trace = (await readFile(path, 'utf8')).trim()
  assert(trace, 'Unreal produced an empty trace. Inspect ' + path.replace(/\.ndjson$/, '.log'))
  const rows = trace.split(/\r?\n/).map(line => JSON.parse(line))
  const header = rows.shift(), last = rows.pop()
  assert.equal(header.type, 'header')
  assert.equal(header.fps, HZ)
  assert.equal(header.tape.name, tape.name)
  assert.equal(last.type, 'complete')
  assert.equal(last.frames, tape.frames.length)
  assert.equal(rows.length, tape.frames.length)
  if (tape.spawn) {
    const start = header.startActor
    const target = tape.spawn.capsuleCenterCm
    assert(Array.isArray(start) && start.length === 7, 'Missing positioned stock Mover transform')
    assert(Math.hypot(start[0]-target[0],start[1]-target[1]) <= 1 && Math.abs(start[2]-target[2]) <= 5,
      'Stock Mover did not start at the tape spawn')
  }
  let changes = 0, activity = 0, animationFrames = 0, moverInputFrames = 0
  let poseNames = []
  for (const [i, row] of rows.entries()) {
    assert.equal(row.type, 'frame')
    assert.equal(row.tick, i)
    assert(Math.abs(row.dt - (tape.frames[i].deltaSeconds ?? 1 / HZ)) < 1e-6, `Invalid dt on tick ${i}`)
    assert.deepEqual(row.input, tape.frames[i], `Input tape drift on tick ${i}`)
    activity += Number(row.actions.some(input => input.value.some(v => v !== 0)))
    animationFrames += Number(row.blendStackSources?.length > 0)
    if (row.moverInput?.some(v => v !== 0)) moverInputFrames++
    if (i && rows[i - 1]?.boneRevision !== row.boneRevision) changes++
    if (!poseNames.length && row.joints) poseNames = Object.keys(row.joints)
    assert(Array.isArray(row.actor) && row.actor.length === 7)
  }
  const wantsMove = tape.frames.some(row => row.forward !== 0 || row.right !== 0)
  if (wantsMove) assert(activity > 0, 'No mapped Enhanced Input action observed for a movement tape')
  if (!selfTest) {
    assert(allowCmc ? ['Mover','CMC'].includes(header.movement) : header.movement === 'Mover',
      'Expected stock sample Mover / explicitly selected legacy CMC')
    assert(poseNames.length > 0 && changes > Math.min(10, rows.length / 2), 'Visible mesh did not evaluate skeletal poses')
    if (wantsMove && header.movement === 'Mover') assert(moverInputFrames > 0, 'Mover never received a nonzero command')
  }
  return {scenario: tape.name, frames: rows.length, pawn: header.pawn, movement: header.movement,
    poseBones: poseNames.length, animationFrames, moverInputFrames, activity, poseUpdates: changes,
    feet: poseNames.filter(name => /^(ball|toe|foot)_[lr]$/i.test(name))}
}

function run(executable, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {cwd, windowsHide: true, stdio: 'inherit'})
    child.on('error', reject)
    child.on('exit', code => code === 0 ? resolve() : reject(Error(`Unreal exited with ${code}`)))
  })
}

async function main() {
  const args = process.argv.slice(2)
  function value(flag, defaultValue) {
    const index = args.indexOf(flag)
    if (index < 0) return defaultValue
    const [, v] = args.splice(index, 2)
    assert(v && !v.startsWith('--'), 'Missing value for ' + flag)
    return v
  }
  const ue = resolve(value('--ue', 'C:/Program Files/Epic Games/UE_5.8'))
  const output = resolve(value('--out', '.local/night-gasp/capture'))
  const project = value('--project')
  const level = value('--level')
  const walkKey = value('--walk-key', defaultKeys.walk)
  const sprintKey = value('--sprint-key', defaultKeys.sprint)
  const jumpKey = value('--jump-key', defaultKeys.jump)
  const pawn = value('--require-pawn')
  const cycle = args.includes('--cycle-stock-pawn')
  assert(!cycle || pawn, '--cycle-stock-pawn requires an explicit --require-pawn')
  const mesh = value('--mesh')
  const indexDirectory = value('--export-index')
  const exportQueries = args.includes('--export-queries')
  assert(!exportQueries || indexDirectory, '--export-queries requires --export-index')
  const traversalIndexes = args.includes('--export-traversal-indexes')
  assert(!traversalIndexes || indexDirectory, '--export-traversal-indexes requires --export-index')
  const bootFrames = value('--boot-frames', '60')
  const offscreen = args.includes('--offscreen')
  const render = args.includes('--render') || offscreen
  const allowCmc = args.includes('--allow-cmc')
  const selfTest = args.includes('--self-test')
  const traversalLog = args.includes('--traversal-warp-log')
  const traversalCheckInputs = args.includes('--traversal-check-inputs')
  const prepareOnly = args.includes('--prepare-only')
  const literal = args.includes('--literal')
  assert(!literal || !args.includes('--extra'), 'Literal tapes cannot be mixed with generated scenarios')
  const paths = args.filter(arg => !arg.startsWith('--'))
  assert(paths.length || args.includes('--extra'), 'Supply 60 Hz LOCOMOTION input tapes or --extra')
  assert(prepareOnly || project, 'Pass the instrumented project .uproject or --prepare-only')
  await mkdir(output, {recursive: true})
  const cases = await Promise.all(paths.map(async file => JSON.parse(await readFile(file, 'utf8'))))
  if (args.includes('--extra')) cases.push(...lateralReversals, cameraCircle)
  for (const scenario of cases) {
    const tape = literal ? scenario : gaspTape(scenario, {walk: walkKey, sprint: sprintKey, jump: jumpKey,
      walkToggle: args.includes('--walk-toggle')})
    assert(typeof tape.name === 'string' && /^[\w.-]+$/.test(tape.name), 'Invalid scenario filename')
    assert(Array.isArray(tape.frames) && tape.frames.length>0 && Array.isArray(tape.captureTicks), 'Invalid replay tape')
    if (tape.spawn) {
      const {capsuleCenterCm, yawDegrees} = tape.spawn
      assert(Array.isArray(capsuleCenterCm) && capsuleCenterCm.length === 3 &&
        capsuleCenterCm.every(Number.isFinite) && Number.isFinite(yawDegrees), 'Invalid native Mover capsule spawn')
    }
    assert(!(traversalLog||traversalIndexes) || tape.spawn, 'Traversal diagnostics require a positioned tape')
    const tapePath = join(output, tape.name + '.tape.json')
    await writeFile(tapePath, JSON.stringify(tape, null, 2))
    if (prepareOnly) continue
    const prefix = join(output, tape.name + (render ? '.render' : '.headless'))
    const trace = prefix + '.ndjson'
    const shots = prefix + '.shots'
    if (render) await mkdir(shots, {recursive: true})
    const opts = [resolve(project)]
    if (level) {
      assert(level.startsWith('/Game/') || level.startsWith('/Engine/'), 'Use an Unreal package path for --level')
      opts.push(level)
    }
    opts.push('-game', '-unattended', '-NoSplash', '-NoSound', '-NoScreenMessages', '-NoP4',
      '-NoLiveCoding', '-Deterministic', '-FPS=60', '-stdout', '-FullStdOutLogOutput',
      '-abslog=' + prefix + '.log', '-GaspTape=' + tapePath, '-GaspTrace=' + trace,
      '-GaspBootFrames=' + bootFrames, '-trace=default,frame,bookmark,object,animation,posesearch'+
        (traversalIndexes?',chooser':''),
      '-tracefile=' + prefix + '.utrace')
    if (render) opts.push('-Windowed', '-ResX=1280', '-ResY=720', '-ForceRes', '-GaspShotsDir=' + shots)
    else opts.push('-nullrhi')
    if (offscreen) opts.push('-RenderOffScreen')
    if (pawn) opts.push('-GaspPawnContains=' + pawn)
    if (cycle) opts.push('-GaspCycleStockPawn')
    if (mesh) opts.push('-GaspMeshComponent=' + mesh)
    if (indexDirectory) opts.push('-GaspSearchDir=' + resolve(indexDirectory))
    if (traversalIndexes) opts.push('-GaspTraversalIndexes')
    if (traversalCheckInputs) opts.push('-GaspTraversalCheckInputs')
    if (allowCmc) opts.push('-GaspAllowCmc')
    if (selfTest) opts.push('-GaspSelfTest')
    if (traversalLog) opts.push('-ExecCmds=mover.debug.LogAnimRootMotionSteps 1,a.MotionWarping.Debug 1')
    const executable = join(ue, 'Engine/Binaries/Win64/UnrealEditor-Cmd.exe')
    await run(executable, opts, isAbsolute(project) ? undefined : process.cwd())
    const summary = await validateGaspTrace(trace, tape, {selfTest, allowCmc})
    if (render) {
      await Promise.all(tape.captureTicks.map(tick => access(join(shots, `tick${String(tick).padStart(6, '0')}.png`))))
      summary.screenshots = tape.captureTicks.length
    }
    await writeFile(prefix + '.summary.json', JSON.stringify(summary, null, 2))
    console.log(summary)
    if (exportQueries) {
      const queries = prefix + '.queries.ndjson'
      await run(executable, [resolve(project), '-unattended', '-NoSplash', '-nullrhi', '-NoP4',
        '-GaspReadSearchTrace=' + prefix + '.utrace', '-GaspSearchQueries=' + queries])
      await access(queries)
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main()
