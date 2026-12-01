import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { validateGaspTrace } from './gasp-native.mjs'

const [projectArg, tapeArg, prefixArg, ...options] = process.argv.slice(2)
assert(projectArg && tapeArg && prefixArg, 'Pass the probe project, prepared 60 Hz tape and output prefix')
const project = resolve(projectArg)
const tapePath = resolve(tapeArg)
const prefix = resolve(prefixArg)
const ue = process.env.GASP_UE_ROOT ?? 'C:/Program Files/Epic Games/UE_5.8'
const executable = join(ue, 'Engine/Binaries/Win64/UnrealEditor-Cmd.exe')
const rendered = options.includes('--render')
const decodeOnly = options.includes('--decode-only')
const captureOnly = options.includes('--capture-only')
assert(!captureOnly || !decodeOnly, 'Capture-only and decode-only are mutually exclusive')
const footRig = options.includes('--foot-rig') ? ['-GaspFootRig'] : []
const warpTrace = options.includes('--warp-trace') ? ['-GaspWarpTrace'] : []
const shotPath = prefix + '.shots'
const indexPath = prefix + '.index'
const trace = prefix + '.utrace'
const rows = prefix + '.ndjson'
const queries = prefix + '.queries.ndjson'

function run(args) {
  return new Promise((resolve, reject) => {
    const process = spawn(executable, args, { windowsHide: true, stdio: 'ignore' })
    process.on('error', reject)
    process.on('exit', code => code === 0 ? resolve() : reject(new Error('Unreal terminated with ' + code)))
  })
}

await mkdir(dirname(prefix), {recursive: true})
if (!decodeOnly) {
  await mkdir(indexPath, {recursive: true})
  const renderArgs = rendered
    ? ['-RenderOffScreen', '-Windowed', '-ResX=1280', '-ResY=720', '-ForceRes', '-GaspShotsDir=' + shotPath]
    : ['-nullrhi']
  if (rendered) await mkdir(shotPath, {recursive: true})
  const tape = JSON.parse(await readFile(tapePath, 'utf8'))
  await run([project, '-game', '-unattended', '-NoSplash', '-NoSound', '-NoScreenMessages', '-NoP4',
    '-NoLiveCoding', '-Deterministic', '-FPS=60', '-abslog=' + prefix + '.log',
    '-GaspTape=' + tapePath, '-GaspTrace=' + rows, '-GaspBootFrames=60',
    '-GaspPawnContains=SandboxCharacter_Mover', '-GaspSearchDir=' + indexPath,
    '-trace=default,frame,bookmark,object,animation,posesearch,chooser', '-tracefile=' + trace, ...renderArgs, ...footRig])
  const summary = await validateGaspTrace(rows, tape)
  if (footRig.length) {
    const records = (await readFile(rows, 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line))
    const frames = records.filter(record => record.type === 'frame')
    assert(frames.every(({footRig}) => footRig?.rig?.endsWith('CR_Biped_FootPlacement_C') &&
      typeof footRig.variables.LeftPinWeight === 'number' && typeof footRig.variables.RightPinWeight === 'number' &&
      footRig.controlsComponent.animated_toe_target_l_ctrl?.length === 7 &&
      footRig.controlsComponent.calculated_toe_target_r_ctrl?.length === 7), 'Missing live Biped Foot Placement telemetry')
    summary.footRigFrames = frames.length
  }
  if (rendered) {
    await Promise.all(tape.captureTicks.map(tick => access(join(shotPath, 'tick' + String(tick).padStart(6, '0') + '.png'))))
  }
  const chooser = JSON.parse(await readFile(join(indexPath, 'mover-chooser.json'), 'utf8'))
  assert(chooser.tables.length > 0, 'No authored Mover Chooser tables in native capture')
  const blendProfiles = JSON.parse(await readFile(join(indexPath, 'mover-blend-profiles.json'), 'utf8'))
  const times = Object.fromEntries(Object.entries(blendProfiles.profiles)
    .filter(([, profile]) => profile.mode === 'TimeFactor')
    .map(([name, profile]) => {
      assert.equal(profile.scales.length, blendProfiles.bones.length, 'Unexpected bone count for ' + name)
      return [name, profile.scales]
    }))
  await writeFile(join(indexPath, 'blend-profiles.json'), JSON.stringify(times))
  await writeFile(prefix + '.summary.json', JSON.stringify(summary, null, 2))
  console.log(summary)
}
if (!captureOnly) {
  await run([project, '-unattended', '-NoSplash', '-nullrhi', '-NoP4',
    '-abslog=' + prefix + '.decode.log', '-GaspReadSearchTrace=' + trace, '-GaspSearchQueries=' + queries,
    ...warpTrace])
  await access(queries)
}
