import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { appendFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { clips } from '../src/matcher.ts'
import { captureBanks } from './reference/capture-bank.mjs'
import { lateralReversals } from './reference/lateral-reversals.mjs'
import {cameraCircle} from './reference/camera-circle.mjs'
import {assertGaspTraversalOutcome,preflightGaspTraversal} from './reference/gasp-traversal-contract.mjs'
import { locomotionCases, selectCases, checkHeader, auditOracles, trajectoryErrors } from './reference/locomotion-suites.mjs'

const visual = process.argv.includes('--headed')
const baseline = process.argv.includes('--baseline')
const arcade = process.argv.includes('--arcade')
const pivotComparison = process.argv.includes('--dcl-pivot-ab')
const pivotInputs = (process.argv.find(arg => arg.startsWith('--pivot-input='))?.slice(14) ?? 'ws').split(',')
const review = process.argv.includes('--review')
const video = process.argv.includes('--video')
const screenshots = !process.argv.includes('--no-screenshots')
const staged = process.argv.includes('--staged')
const contact = process.argv.includes('--contact')
const simple = process.argv.includes('--simple-study')
const references = process.argv.includes('--references')
const coverage = process.argv.includes('--coverage')
const cmuWalk = process.argv.includes('--cmu-walk')
const fixed = process.argv.includes('--fixed')
const external = process.argv.includes('--external')
const freestyle = process.argv.includes('--freestyle')
const freestyleSelfTest = freestyle && process.env.MM_FREESTYLE_SELF_TEST==='1'
const checkProfile = process.argv.includes('--profile-check')
const nativeRig = process.argv.includes('--native-rig')
const poseAudit = process.argv.includes('--pose-audit')
const groundMotion = process.argv.includes('--ground-motion')
const requireFrameInput = process.argv.includes('--require-frame-input')
const requireLivePlayer = process.argv.includes('--require-live-player')
const rigModes=['simple','classic','learned','ponton','voxell','sousa','orpan','carousel','emm','o3de','itsashn','gasp','gasp-cmc','kinema']
const paritySuite = process.argv.find(arg => arg.startsWith('--suite='))?.slice(8)
const showGizmos = process.argv.includes('--gizmos')
const referenceMode = process.argv.find(arg => arg.startsWith('--reference-mode='))?.slice(17)
const nativeReplay = process.argv.includes('--reference-replay')
const runTag = process.argv.find(arg => arg.startsWith('--tag='))?.slice(6)
let onlyCase = process.argv.find(arg => arg.startsWith('--case='))?.slice(7).split(',')
const caseFiles = process.argv.filter(arg => arg.startsWith('--case-file=')).map(arg => arg.slice(12))
assert(runTag === undefined || /^[a-z0-9-]+$/.test(runTag), 'Use a simple capture tag')
const [checkout, browserOrigin = 'http://localhost:5173'] = process.argv.slice(2)
  .filter(arg => !['--headed', '--baseline', '--arcade', '--dcl-pivot-ab', '--review', '--video', '--no-screenshots', '--staged', '--contact', '--simple-study', '--reference-replay', '--references', '--fixed', '--external', '--gizmos','--profile-check','--native-rig','--pose-audit','--ground-motion','--coverage','--cmu-walk','--require-live-player','--require-frame-input'].includes(arg)
    && arg!=='--freestyle' && !arg.startsWith('--tag=') && !arg.startsWith('--case=') && !arg.startsWith('--case-file=') && !arg.startsWith('--suite=') && !arg.startsWith('--reference-mode=') && !arg.startsWith('--pivot-input='))
assert(!caseFiles.length || references && review && !paritySuite, 'Local cases are for reference review')
assert(!(baseline && arcade), 'Choose one portable')
assert(!review || arcade, 'The transition review requires the arcade portable')
assert(!video || review, 'Canvas video requires --review')
assert(!staged || arcade, 'Staging requires the arcade portable')
assert(!contact || arcade && !staged, 'Contact preview is a separate arcade portable')
assert(!simple || arcade && review && !contact && !staged)
assert(!nativeReplay || simple)
assert(!references || arcade && review && !contact && !staged && !simple)
assert(!coverage || !baseline && !arcade && !simple, 'Coverage runs in the original motion-matching SDK scene')
assert(!cmuWalk || !baseline && !arcade && !simple, 'CMU walk study uses the ground-matcher suite')
assert(!pivotComparison || arcade && review && !references && !simple && !contact && !staged,
  'Use --arcade --review with --dcl-pivot-ab')
assert(!external || (references || pivotComparison) && visual && !fixed)
assert(!freestyle || external && poseAudit && referenceMode==='gasp' && caseFiles.length===1 && !onlyCase,
  'Freestyle needs one GASP pose-audit case and external input in the game window')
assert(!checkProfile || references && referenceMode==='all')
assert(!requireLivePlayer || poseAudit && referenceMode==='gasp')
assert(!requireFrameInput || (groundMotion || poseAudit) && referenceMode==='gasp')
assert(!poseAudit || references && (referenceMode==='all' || rigModes.includes(referenceMode)) && !nativeRig && !paritySuite)
assert(!groundMotion || references && (referenceMode==='all' || rigModes.includes(referenceMode)) &&
  (onlyCase?.length || caseFiles.length) && !external && !poseAudit && !nativeRig && !paritySuite)
assert(!nativeRig || references && (!paritySuite || paritySuite==='anim-horizontal') && rigModes.includes(referenceMode),
  'Select one reference controller for --native-rig and --suite=anim-horizontal or paired --case selections')
assert(onlyCase === undefined || review, 'Selecting a case requires --review')
if (!checkout) throw Error('Pass the DCL-ONE checkout containing the LOCOMOTION driver')

const gaspInputMarker='[mm-gasp-input] '
function parseGaspInput(text) {
  const start=text.indexOf(gaspInputMarker)
  if(start<0)return undefined
  const match=/^(\{.*\})/.exec(text.slice(start+gaspInputMarker.length))
  assert(match,'Incomplete GASP input packet')
  return JSON.parse(match[1])
}

function auditGaspInput(captureName,frames,packets,frozenCount=0) {
  const engineFrames=new Map(frames.filter(row=>Number.isInteger(row.extra?.engine_frame))
    .map(row=>[row.extra.engine_frame,row]))
  const matched=new Set()
  let repeated=0,bad=0,sceneJumpEdges=0
  for(const packet of packets)for(const [frame,delta,buttons,yaw,jump] of packet.samples){
    const expected=engineFrames.get(frame)
    if(!expected)continue
    if(matched.has(frame))repeated++
    matched.add(frame)
    if(jump===1)sceneJumpEdges++
    const angle=((yaw-expected.extra.input_camera_yaw)%360+540)%360-180
    if(!Number.isFinite(angle)||!Number.isFinite(expected.dt)||Math.abs(angle)>.00005||Math.abs(delta-expected.dt)>.000001||
        buttons!==expected.extra.input_buttons)bad++
  }
  let frozenPrefix=0
  for(const [id,row] of engineFrames){
    if(matched.has(id)||frozenPrefix===frozenCount||row.extra.input_buttons||row.in?.jump)break
    frozenPrefix++
  }
  const missing=engineFrames.size-matched.size-frozenPrefix,dropped=packets.at(-1)?.dropped??0
  const engineJumpFrames=frames.filter(row=>row.in?.jump).length
  const passed=engineFrames.size===frames.length&&matched.size>=(engineFrames.size-frozenPrefix)*.97&&matched.size>10&&
    !bad&&!repeated&&!dropped&&(!engineJumpFrames||sceneJumpEdges>0)
  const audit={case:captureName,engineFrames:engineFrames.size,inputPackets:packets.length,
    matched:matched.size,frozenPrefix,missing,repeated,bad,dropped,engineJumpFrames,sceneJumpEdges,passed}
  console.log(JSON.stringify(audit))
  return audit
}
const loco = resolve(checkout, '.agent-work/locomotion')
const suiteCatalog = paritySuite && !nativeRig ? await locomotionCases(loco) : []
if (paritySuite === 'list') {
  for (const [suite, rows] of Object.entries(Object.groupBy(suiteCatalog, row => row.suite))) {
    console.log(suite, rows.length, 'cases,', rows.length*2, 'Unity recordings')
  }
  console.log('Use --suite=flat, geometry, all, a group (h, jump, dj, stairs…) or a listed suite. Select a controller with --reference-mode=classic.')
  process.exit(0)
}
if (paritySuite === 'audit') {
  await auditOracles(suiteCatalog)
  console.log(suiteCatalog.length, 'scenario configurations,', suiteCatalog.length*2, 'matching Unity headers')
  process.exit(0)
}
const parityCases = paritySuite && !nativeRig ? selectCases(suiteCatalog, paritySuite, onlyCase) : []
if (paritySuite) assert(references && referenceMode, 'Select a reference controller for the locomotion suite')
if (nativeRig && !onlyCase) onlyCase = (await readdir(resolve(loco,'scenarios-anim-h')))
  .filter(file=>file.endsWith('__fps60.json')).map(file=>file.slice(0,-'__fps60.json'.length))
const tools = resolve(loco, 'bevy-drive')
const lib = await import(pathToFileURL(resolve(tools, 'lib.mjs')).href)
const { launch } = await import(pathToFileURL(resolve(tools, 'driver-ext.mjs')).href)
const referencePort=Number(process.env.MM_REFERENCE_PORT || (nativeRig ? 8174 : 8132))
const referenceScene=process.env.MM_REFERENCE_SCENE || (nativeRig ? 'references-rig' : 'references-scene')
const pocPort=Number(process.env.MM_POC_PORT || 8127)
assert(Number.isInteger(referencePort) && referencePort>0 && referencePort<65536 && /^[a-z0-9-]+$/.test(referenceScene))
assert(Number.isInteger(pocPort) && pocPort > 0 && pocPort < 65536)
const sceneUrl = baseline ? 'movecontroller.dcl.eth' : `http://localhost:${pivotComparison ? 8234 : references ? referencePort : simple ? 8131 : contact ? 8130 : arcade ? (staged ? 8129 : 8128) : pocPort}`
const outputName = pivotComparison ? `dcl-pivot-ab/${visual ? 'visible' : 'headless'}` : baseline ? (visual ? 'baseline-visual' : 'baseline')
  : arcade ? (visual ? 'arcade-visual' : 'arcade') : (visual ? 'visual' : 'smoke')
const output = new URL(`../.local/${outputName}${runTag ? `-${runTag}` : ''}/`, import.meta.url)
await mkdir(output, { recursive: true })

const build = await (await fetch(`${browserOrigin}/engine/pkg/build-info.json`)).json()
let entityId
let sceneGame
let pinReference
let referenceFiles
if (!baseline) {
  const about = await (await fetch(`${sceneUrl}/about`)).json()
  const content = about.content?.publicUrl || `${sceneUrl}/content`
  const entities = await (await fetch(`${content}/entities/active`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pointers: ['0,0'] }),
  })).json()
  const entity = entities[0]
  assert.equal(entity.metadata.display.title, pivotComparison ? 'DCL Running Pivot Comparison' : references ? 'Motion Matching References' : simple ? 'Simple Motion Study' : arcade ? 'Arcade Motion Matching' : 'Motion Matching PoC')
  const entry = entity.content.find(file => file.file === 'bin/game.js')
  const served = Buffer.from(await (await fetch(`${content}/contents/${entry.hash}`)).arrayBuffer())
  const sha = bytes => createHash('sha256').update(bytes).digest('hex')
  const localScene = pivotComparison ? '../.local/dcl-pivot-ab/scene' : references ? '../.local/'+referenceScene : simple ? '../.local/simple-scene' : arcade ? `../.local/arcade-${contact ? 'contact' : staged ? 'staging' : 'scene'}`
    : cmuWalk ? '../.local/cmu-walk-study' : '..'
  sceneGame=sha(served)
  assert.equal(sceneGame, sha(await readFile(new URL(`${localScene}/bin/game.js`, import.meta.url))))
  if (references) pinReference=captureBanks(sha(served),referenceScene)
  const assets = entity.content.filter(file => file.file.endsWith('.glb'))
  if (references) {
    assert(entity.content.some(file => file.file === 'data/simple.db-0.bin'))
    referenceFiles = new Set(entity.content.map(asset=>asset.file.toLowerCase()))
  }
  else if (simple) assert.equal(assets.length, 7)
  else if (arcade) assert(['idle', 'walk', 'jog', 'run', 'jog_stop'].every(name => assets.some(file => file.file.toLowerCase().endsWith(`/${name}.glb`))))
  else assert.equal(assets.length, clips.length)
  entityId = entity.id
  console.log(JSON.stringify({ build: build.engineVersionSha, scene: entityId, game: sha(served) }))
}

const scenario = JSON.parse(await readFile(resolve(loco, 'scenarios-anim-h/turn180-full-run-W__fps60.json'), 'utf8'))
const browserUrl = new URL(browserOrigin)
browserUrl.search = new URLSearchParams({ baseDomain: 'decentraland.zone', realm: process.env.MM_TEST_REALM || (paritySuite || nativeRig ? 'http://127.0.0.1:8135' : 'sdk7testscenes.dcl.eth'),
  position: visual ? '24,44' : '20,40', portables: sceneUrl, bridgePort: '8110', guest: '1' })
const driver = await launch({ url: browserUrl.href, headless: !visual,
  windowSize: pivotComparison ? [1000, 700] : visual || video ? [1100, 740] : references ? [760, 520] : undefined,
  args: pivotComparison ? ['--force-device-scale-factor=1'] : [] })
const con = (line, timeout = 8000) => driver.console(line, { timeout })
let phase = 'boot'
let capturePrefix = ''
let armReferenceStart
const captureVersions=new Map()

async function tap(key, windowsVirtualKeyCode) {
  const params = { key, code: `Key${key.toUpperCase()}`, windowsVirtualKeyCode }
  await driver.pageSend('Input.dispatchKeyEvent', { ...params, type: 'rawKeyDown' })
  await lib.sleep(200)
  await driver.pageSend('Input.dispatchKeyEvent', { ...params, type: 'keyUp' })
}

async function capture(name, onRunning, minimumMs = 0, manualScenario) {
  const deadline = Date.now() + Math.max(minimumMs, references && fixed ? 100000 : 35000)
  const traceFile=new URL(name+'.jsonl',output)
  let recording = true
  let pictures
  let nextDrain=0, statusTimeouts=0, announced=false
  if(freestyle)await writeFile(traceFile,'')
  try {
    for (;;) {
      let status
      try {
        status=JSON.parse(await con('/movement_trace status',paritySuite ? 60000 : freestyle ? 20000 : 8000))
        statusTimeouts=0
      }catch(error){
        if(!freestyle||!error.message.includes('did not finish within')||++statusTimeouts>2||Date.now()>deadline)throw error
        continue
      }
      if (status.phase === 'failed') {
        if(!manualScenario||!String(status.error).includes('no movement input')||Date.now()>deadline)throw Error(status.error)
        await play(manualScenario)
        continue
      }
      if(manualScenario&&!announced&&(status.phase==='armed'||status.phase==='running')){
        console.log('FREESTYLE READY · start by moving in the game window · '+manualScenario.duration+' seconds')
        announced=true
      }
      if (status.phase === 'running' && visual && screenshots && !video && !pictures) {
        pictures = recordFrames(name, () => recording)
      }
      if (status.phase === 'running' && onRunning) {
        const action = onRunning
        onRunning = undefined
        await action()
      }
      if(freestyle&&status.phase==='running'&&Date.now()>=nextDrain){
        let chunk
        try {
          chunk=(await con('/movement_trace drain',20000)).trim()
        } catch (error) {
          if(error.message!=='no run in progress: fetch the rest of the last trace')throw error
          continue
        }
        if(chunk)await appendFile(traceFile,chunk+'\n')
        nextDrain=Date.now()+2500
      }
      if (status.phase === 'done') break
      if (Date.now() > deadline) throw Error(`${name} trace timed out in ${status.phase}`)
      await lib.sleep(100)
    }
  } finally {
    recording = false
    await pictures
  }
  let trace = await con('/movement_trace fetch', paritySuite ? 120000 : 25000)
  if(freestyle){
    await appendFile(traceFile,trace)
    trace=await readFile(traceFile,'utf8')
  }
  const rows = trace.trim().split('\n').map(line => JSON.parse(line))
  const version=captureVersions.get(name)
  if(version) rows[0].extra.reference_capture={...version,engine:{
    name:build.name,commit:build.engineVersionSha,wasmBytes:build.wasmSize,wasmSha256:build.wasmSha256,
  }}
  if(groundMotion)rows[0].extra.ground_capture={headed:visual,engine:build.wasmSha256,
    portable:referenceScene,bundle:sceneGame}
  const recorded=version||groundMotion?JSON.stringify(rows[0])+trace.slice(trace.indexOf('\n')):trace
  if(!freestyle||recorded!==trace)await writeFile(traceFile,recorded)
  return { header: rows[0], frames: rows.filter(row => row.type === 'frame'), footer: rows.at(-1) }
}

async function startVideo(fps=60) {
  const canvas = await driver.appEval(`(() => {
    const canvas = [...document.querySelectorAll('canvas')].sort((a, b) => b.width * b.height - a.width * a.height)[0];
    if (!canvas || !canvas.width || !canvas.height) throw Error('Explorer canvas unavailable');
    const stream = canvas.captureStream(${fps});
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8', videoBitsPerSecond: 3500000 });
    const chunks = [];
    recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    window.__transitionRecording = { recorder, chunks, stream, startedAt: Date.now() };
    recorder.start(250);
    return [canvas.width, canvas.height];
  })()`)
  assert(canvas[0] > 0 && canvas[1] > 0)
}

async function finishVideo(name) {
  const encoded = await driver.appEval(`new Promise((resolve, reject) => {
    const session = window.__transitionRecording;
    session.recorder.onstop = () => {
      session.stream.getTracks().forEach(track => track.stop());
      delete window.__transitionRecording;
      const reader = new FileReader();
      reader.onerror = reject;
      reader.onload = () => resolve({ data: reader.result.split(',')[1], startedAt: session.startedAt });
      reader.readAsDataURL(new Blob(session.chunks, { type: 'video/webm' }));
    };
    session.recorder.onerror = reject;
    session.recorder.stop();
  })`)
  assert(encoded.data.length > 5000, `${name}: empty canvas video`)
  await writeFile(new URL(`${name}.webm`, output), Buffer.from(encoded.data, 'base64'))
  await writeFile(new URL(`${name}.video.json`, output), JSON.stringify({ startedAt: encoded.startedAt }))
}

async function recordFrames(name, active) {
  const dir = new URL(`${name}/`, output)
  await mkdir(dir, { recursive: true })
  const started = performance.now()
  const frames = []
  while (active()) {
    const file = `${String(frames.length).padStart(3, '0')}.jpg`
    const startedFrame = performance.now()
    const frame = await driver.screenshot()
    const midpoint = (startedFrame + performance.now()) / 2
    frames.push({ file, ms: Math.round(midpoint - started), wallMs: performance.timeOrigin + midpoint })
    await writeFile(new URL(file, dir), frame)
    await lib.sleep(Math.max(0, (arcade ? 65 : 105) - (performance.now() - startedFrame)))
  }
  await writeFile(new URL('frames.json', dir), JSON.stringify(frames, null, 2))
}

async function play(scenario) {
  const fps=groundMotion ? scenario.fps : 60
  const yaw=groundMotion ? scenario.camera_yaw : 0
  const spawn=scenario.bevySpawn??[64,0,64,yaw]
  assert(Array.isArray(spawn)&&spawn.length===4&&spawn.every(Number.isFinite),'Invalid Bevy case spawn')
  const camera=freestyle?' --camera free':''
  const start = JSON.parse(await con(`/movement_trace play --fps ${fps} --dt ${fixed ? 'fixed' : 'real'} ${references ? '--start placed ' : ''}--spawn ${spawn.join(',')} --repeat 1 --input ${external ? 'external' : 'keys'}${camera} ${JSON.stringify(scenario)}`))
  assert.deepEqual(start.base, [20, 40])
}

async function externalKeys(events, duration) {
  await lib.waitFor(async () => JSON.parse(await con('/movement_trace status')).phase === 'armed',
    {timeout: 15000, what:'movement recorder armed'})
  const start = performance.now()
  const held = new Set()
  function send(code,down) {
    if(!code.startsWith('Digit')) return lib.keyEvent(driver,code,down)
    const key=code.slice(5)
    return driver.pageSend('Input.dispatchKeyEvent',{type:down?'keyDown':'keyUp',key,code,windowsVirtualKeyCode:key.charCodeAt(0)})
  }
  try {
    for (const e of events) {
      await lib.sleep(Math.max(0, start + e.t * 1000 - performance.now()))
      const next = new Set([
        e.walk && 'ControlLeft', e.sprint && 'ShiftLeft', e.fwd > 0 && 'KeyW', e.fwd < 0 && 'KeyS',
        e.right > 0 && 'KeyD', e.right < 0 && 'KeyA',
        e.jump && 'Space',
        e.turn > 0 && 'Digit1', e.turn < 0 && 'Digit2',
        e.strafeKey && 'Digit3', e.aimKey && 'Digit4',
      ].filter(Boolean))
      for (const key of held) if (!next.has(key)) {
        await send(key,false)
        held.delete(key)
      }
      for (const key of next) if (!held.has(key)) {
        await send(key,true)
        held.add(key)
      }
    }
    if (held.size) await lib.sleep(Math.max(0, start + duration * 1000 - performance.now()))
  } finally {
    for (const key of held) await send(key,false)
  }
}

async function setMode(mode) {
  const label = `[mm-poc] mode=${mode}`
  const previous = driver.consoleMessages().filter(line => line.text.includes(label)).length
  await tap('e', 69)
  await lib.waitFor(() => driver.consoleMessages().filter(line => line.text.includes(label)).length > previous,
    { timeout: 5000, what: `${mode} mode from E` })
}

async function captureBaseline() {
  for (const sprint of [true, false]) {
    phase = sprint ? 'stock-sprint' : 'stock-jog'
    const input = { ...scenario, events: scenario.events.map(event => ({ ...event, sprint: sprint && event.sprint })) }
    await play(input)
    const { frames, footer } = await capture(phase)
    const reverse = frames.findIndex(row => row.in.fwd < 0)
    const release = frames.findIndex((row, i) => i > reverse && row.in.fwd === 0)
    assert(reverse > 0 && release > reverse, `${phase}: missing input transitions`)
    assert.equal(footer.extra.input_mismatch_frames, 0, `${phase}: keyboard input missed`)
    const returning = frames.slice(reverse, release)
    const newVelocity = returning.find(row => row.vel[2] < 0)
    const originalYaw = frames[reverse - 1].yaw_avatar
    const turned = returning.find(row => Math.abs((row.yaw_avatar - originalYaw + 540) % 360 - 180) >= 150)
    const stopped = frames.slice(release).find(row => Math.abs(row.vel[2]) < 0.1)
    const animation = [...new Set(frames.flatMap(row => row.extra?.anim?.map(clip => clip.clip) ?? []))]
    assert(newVelocity && turned && stopped && animation.length, `${phase}: missing movement or animation feedback`)
    console.log(JSON.stringify({ case: phase, frames: frames.length, dropped: footer.dropped,
      peakMps: Math.max(...frames.slice(0, reverse).map(row => row.vel[2])),
      reverseMs: Math.round(1000 * (newVelocity.t - frames[reverse].t)),
      yaw150Ms: Math.round(1000 * (turned.t - frames[reverse].t)),
      releaseMs: Math.round(1000 * (stopped.t - frames[release].t)), clips: animation }))
  }
}

async function capturePivotComparison(pivotInput) {
  assert(['ws', 'ad', 'ad-gap', 'da-gap'].includes(pivotInput), 'Unknown pivot input')
  const sideways = pivotInput !== 'ws'
  const from = pivotInput === 'da-gap' ? 1 : -1
  const gap = pivotInput.endsWith('-gap') ? .07 : 0
  const input = sideways ? { ...lateralReversals.find(item => item.id === 'side-jog'), id: pivotInput,
    events: [{ t: 0, fwd: 0, right: from }, ...(gap ? [{ t: 1.5, fwd: 0, right: 0 }] : []),
      { t: 1.5 + gap, fwd: 0, right: -from }, { t: 3, fwd: 0, right: 0 }] }
    : JSON.parse(await readFile(resolve(loco, 'scenarios-anim-h', 'turn180-full-jog-W__fps60.json'), 'utf8'))
  const [definition] = (await readFile(new URL('../.local/dcl-pivot-ab/scene/src/turn-data.ts', import.meta.url), 'utf8')).split('\n')
  const modes = JSON.parse(definition.trim().slice('export default '.length, -' as const'.length)).comparison
  const currentMode = () => driver.consoleMessages().map(line => /\[mm-pivot-ab\] variant=([\w-]+)/.exec(line.text)?.[1]).filter(Boolean).at(-1)
  await lib.waitFor(() => currentMode(), { timeout: 10000, what: 'initial comparison mode' })
  const initial = modes.findIndex(mode => mode.id === currentMode())
  assert(initial >= 0, 'Unknown initial comparison mode')
  for (const [index, mode] of [...modes.slice(initial), ...modes.slice(0, initial)].entries()) {
    const variant = mode.id
    const captureName = pivotInputs.length > 1 ? `${pivotInput}-${variant}` : variant
    phase = 'pivot-' + variant
    if (index) {
      await lib.sleep(150)
      await tap('e', 69)
    }
    await lib.waitFor(() => currentMode() === variant, { timeout: 10000, what: variant + ' comparison mode' })
    if (onlyCase && !onlyCase.includes(variant)) continue
    if (video) await startVideo(60)
    let result
    try {
      await play(input)
      if (external) {
        [result] = await Promise.all([capture(captureName), externalKeys(input.events, input.duration)])
      } else result = await capture(captureName)
    } finally {
      if (video) await finishVideo(captureName)
    }
    const { frames, footer } = result
    const edge = frames.findIndex(row => sideways ? row.in?.right === -from : row.in?.fwd < 0)
    assert(edge > 0, `${variant}: missing ${pivotInput} reversal input`)
    const start = frames[edge]
    const before = frames.slice(0, edge).findLast(row => sideways ? row.in?.right === from : row.in?.fwd > 0)
    assert(before, `${variant}: missing approach input`)
    const approach = Math.hypot(before.vel[0], before.vel[2])
    assert(approach > 6, `${variant}: the runner did not reach running speed before reversing`)
    const direction = [before.vel[0] / approach, before.vel[2] / approach]
    const along = (values) => values[0] * direction[0] + values[2] * direction[1]
    const window = frames.slice(edge).filter(row => row.t - start.t < .8)
    const reversed = window.find(row => along(row.vel) < -.1)
    const half = window.find(row => along(row.vel) <= -approach / 2)
    assert(reversed && half, `${variant}: capsule failed to reverse`)
    const clips = window.flatMap(row => row.extra?.anim?.filter(clip => clip.w > .15).map(clip => clip.clip) ?? [])
    const selected = clips.filter(clip => clip.toLowerCase().includes(`dcl_pivot_${variant}_`))
    if (mode.clips) assert(selected.length >= 2, `${variant}: requested clip was not visible in active animation feedback (${[...new Set(clips)]})`)
    else assert(!clips.some(clip => /dcl_pivot_/i.test(clip)), `${variant}: baseline played a comparison clip`)
    console.log(JSON.stringify({ variant, input: pivotInput, frames: frames.length, dropped: footer.dropped,
      reverseMs: Math.round(1000 * (reversed.t - start.t)), halfMs: Math.round(1000 * (half.t - start.t)),
      overshootCm: Math.round(100 * Math.max(...window.map(row => along(row.pos) - along(before.pos)))),
      selected: [...new Set(selected)], activeFrames: selected.length }))
  }
}

async function captureArcade() {
  const jog = { ...scenario, events: scenario.events.map(event => ({ ...event, sprint: false })) }
  const gap = { ...jog, events: [jog.events[0], { ...jog.events[2], t: jog.events[1].t },
    { ...jog.events[1], t: jog.events[1].t + .05 }, jog.events[2]] }
  const modes = visual ? ['pivot', 'loops'] : ['pivot', 'loops', 'gap', 'sprint']
  for (const mode of modes) {
    phase = `arcade-${mode}`
    if (mode === 'loops' || mode === 'gap') {
      const label = `[mm-arcade] mode=${mode === 'loops' ? 'loops' : 'pivot'}`
      const messages = () => driver.consoleMessages().filter(line => line.text.includes(label)).length
      const before = messages()
      await tap('e', 69)
      await lib.waitFor(() => messages() > before,
        { timeout: 5000, what: 'arcade A/B toggle' })
    }
    const input = mode === 'sprint' ? scenario : mode === 'gap' ? gap : jog
    await play(input)
    const { frames, footer } = await capture(phase)
    assert.equal(footer.extra.input_mismatch_frames, 0)
    const reversal = frames.find(row => row.in.fwd < 0)
    const reversed = frames.find(row => row.t >= reversal?.t && row.vel[2] < 0)
    assert(reversal && reversed && reversed.t - reversal.t < .31, `${phase}: response was too slow`)
    const turnClip = mode === 'sprint' ? /^Run_(?:Pivot|Flow)_/ : /^Jog_(?:Pivot|Flow)_/
    const visiblePivot = frames.filter(row => row.extra?.anim?.some(c => turnClip.test(c.clip) && c.w > .4))
    assert(mode === 'loops' ? visiblePivot.length === 0 : visiblePivot.length >= 2, `${phase}: incorrect pivot playback`)
    assert(frames.some(row => row.in.fwd < 0 && row.vel[2] < -7 && Math.abs(row.yaw_avatar) >= 150), `${phase}: return run not observed`)
    console.log(JSON.stringify({ case: phase, frames: frames.length, dropped: footer.dropped,
      reverseMs: Math.round(1000 * (reversed.t - reversal.t)), visiblePivotFrames: visiblePivot.length }))
  }
}

async function captureLocomotionSuite() {
  const { analyze } = await import(pathToFileURL(resolve(tools, 'analyze.mjs')).href)
  const mode = capturePrefix.slice(0, -1)
  assert(mode, 'Select a playable reference mode')
  for (const row of parityCases) {
    // External capture starts on the first consumed key. Use the recorder's
    // keyboard injection for idle lead-ins so those frames are present in the trace.
    const first = row.scenario.events[0]
    const realKeys = external && first?.t === 0 && Boolean(first.fwd || first.right || first.jump)
    const input = realKeys ? 'external' : 'keys'
    for (const [index, oracle] of row.unity.entries()) {
      const repeat = index + 1
      const name = [mode, row.suite.replaceAll('/', '-'), row.stem, 'r'+repeat, fixed ? 'fixed' : 'real', input].join('__')
      phase = name
      const original = await readFile(oracle, 'utf8')
      checkHeader(JSON.parse(original.slice(0, original.indexOf('\n'))), row, repeat)
      if (pinReference) captureVersions.set(name, await pinReference(mode, row.scenario.id))
      if (video) await startVideo()
      let result
      try {
        const command = '/movement_trace play --fps ' + row.scenario.fps + ' --dt ' + (fixed ? 'fixed' : 'real') +
          ' --spawn ' + row.spawn.join(',') + ' --start placed --repeat ' + repeat +
          ' --input ' + input + ' ' + JSON.stringify(row.scenario)
        const reply = JSON.parse(await con(command))
        assert.deepEqual(reply.base, [20, 40])
        if (realKeys) await externalKeys(row.scenario.events, row.scenario.duration)
        result = await capture(name)
      } finally {
        if (video) await finishVideo(name)
      }
      checkHeader(result.header, row, repeat)
      assert.equal(result.header.extra.start, 'placed')
      const spawnOffset = result.header.extra.start_pos.map((v, i) => v - row.spawn[i])
      const firstYaw = result.frames[0].yaw_avatar
      const initialYawError = (firstYaw - row.spawn[3] + 540) % 360 - 180
      const unity = analyze(original)
      const sourceFrames = original.trim().split('\n').map(line => JSON.parse(line)).filter(r => r.type === 'frame')
      const trajectory = trajectoryErrors(sourceFrames, result.frames)
      const bevy = analyze(await readFile(new URL(name+'.jsonl', output), 'utf8'))
      const difference = Object.fromEntries(['firstMoveT','heldDist','stopT','stopDist','peakSpeed','totalDist','airSegments']
        .filter(key => Number.isFinite(unity[key]) && Number.isFinite(bevy[key]))
        .map(key => [key, +(bevy[key]-unity[key]).toFixed(4)]))
      const matched = mode === 'learned' ? null : result.frames.filter(r =>
        r.extra?.anim?.some(a => a.clip.startsWith('mm_'+(mode==='carousel'?'classic':mode)+'_') && a.w>.3)).length
      const timing = { correctInput: bevy.mismatch === 0, meetsFps: bevy.fpsMeasured >= .75 * row.scenario.fps,
        dtMatchesUnity: bevy.dt === unity.dt }
      const report = { mode, oracle, oracleSha256: createHash('sha256').update(original).digest('hex'),
        build: result.header.extra.reference_capture, suite: row.suite, spawn: row.spawn, sourceStart: row.start, timing, trajectory,
        start: result.header.extra.start, spawnOffset, initialYawError, matched, unity, bevy, difference }
      await writeFile(new URL(name+'.parity.json', output), JSON.stringify(report, null, 2))
      console.log(JSON.stringify({ name, frames: bevy.frames, matched, fps: bevy.fpsMeasured, mismatch: bevy.mismatch, difference }))
      assert(bevy.frames > 1 && (mode === 'learned' || matched > 0), name+' has no reference animation on the player')
      if (!realKeys) assert.equal(bevy.mismatch, 0, name+' input mismatch')
    }
  }
}

async function captureArcadeReview(mode = referenceMode) {
  const referenceMode=mode
  if (groundMotion) {
    const frameFailures=[]
    const localCases = await Promise.all(caseFiles.map(async path => JSON.parse(await readFile(resolve(path),'utf8'))))
    for (const id of onlyCase ?? []) {
      assert(/^[\w.-]+$/.test(id),'Invalid ground case ID')
      const entry = JSON.parse(await readFile(new URL('../.local/ground-parity/cases/'+id+'.json',import.meta.url),'utf8'))
      assert.equal(entry.id,id)
      localCases.push(entry)
    }
    for (const entry of localCases) {
      const {id} = entry
      assert(/^[\w.-]+$/.test(id),'Invalid ground case ID')
      const yaw = entry.camera?.[0]?.yaw ?? entry.camera_yaw ?? 0
      const initial={...entry,id:'ground-prepare',duration:.15,settle:.2,events:[{t:0}],camera:[{t:0,yaw}]}
      await play(initial)
      await lib.waitFor(async()=>JSON.parse(await con('/movement_trace status')).phase==='done',
        {timeout:15000,what:'ground starting camera'})
      await armReferenceStart()
      const captureName=referenceMode+'-'+id
      const batches=new Map()
      const inputPackets=new Map()
      const started=Date.now()
      let incompleteWorkerRecord=false
      function collect() {
        for(const {at,text} of driver.consoleMessages()) {
          if(at<started)continue
          if(text.includes(gaspInputMarker)){
            try { inputPackets.set(at+' '+text,parseGaspInput(text)) }
            catch { incompleteWorkerRecord=true }
          }
          if(!text.includes('[mm-ground-trace] '))continue
          const match=/\[mm-ground-trace\] (\[\d+,\[\[.*\]\]\])/.exec(text)
          if(!match){incompleteWorkerRecord=true;continue}
          try { batches.set(at+' '+match[1],JSON.parse(match[1])) }
          catch { incompleteWorkerRecord=true }
        }
      }
      const timer=setInterval(collect,250)
      let result
      try {
        await play(entry)
        result=await capture(captureName,undefined,(entry.duration+entry.settle+20)*2500)
      } finally {
        clearInterval(timer)
        collect()
      }
      const {frames,footer}=result
      assert(frames.length>10 && footer.type==='footer','Missing grounded run')
      assert(!incompleteWorkerRecord,'Incomplete worker trace. Raw capsule recording was saved for diagnosis.')
      const run=[...batches.values()].at(-1)?.[0]
      const worker=[...batches.values()].filter(([id])=>id===run).flatMap(([,rows])=>rows)
      assert(worker.some(row=>row[2]>0),'No observed scene worker movement')
      await writeFile(new URL(captureName+'.ground.json',output),JSON.stringify(worker))
      const packets=[...inputPackets.values()].filter(packet=>packet.run===run)
      if(packets.length)await writeFile(new URL(captureName+'.input-frames.json',output),JSON.stringify(packets))
      if(requireFrameInput){
        const audit=auditGaspInput(captureName,frames,packets)
        if(!audit.passed)frameFailures.push(audit)
      }
      console.log(JSON.stringify({case:captureName,frames:frames.length,inputMisses:footer.extra.input_mismatch_frames}))
    }
    assert(!frameFailures.length,'Stamped engine delivery deviated '+JSON.stringify(frameFailures))
    return
  }
  if (paritySuite && !nativeRig) return captureLocomotionSuite()
  const key = (t, fwd, right = 0, walk = false, sprint = false) => ({ t, fwd, right, walk, sprint })
  const cases = [
    ...(referenceMode==='sousa' && onlyCase?.includes('reversal-long-stop') ? [{
      id:'reversal-long-stop', duration:8, settle:1, events:[key(0,1),key(1.5,-1),key(3,0)]
    }] : []),
    ...(referenceMode==='emm' && onlyCase?.includes('emm-early-reversal') ?
      [JSON.parse(await readFile(new URL('./reference/emm-early-reversal.json',import.meta.url),'utf8'))] : []),
    ...(referenceMode==='orpan' && onlyCase?.includes('orpan-turn-in-place') ?
      [JSON.parse(await readFile(new URL('./reference/orpan-turn-in-place.json',import.meta.url),'utf8'))] : []),
    ...(referenceMode==='emm' && onlyCase?.includes('emm-square360-posts') ?
      [JSON.parse(await readFile(new URL('../.local/emm-parity/emm-square360-posts.json',import.meta.url),'utf8'))] : []),
    ...(references && onlyCase?.includes('voxell-running-turns') ?
      [JSON.parse(await readFile(new URL('./reference/voxell-running-turns.json',import.meta.url),'utf8'))] : []),
    ...(references && onlyCase?.includes('lateral-heading') ? [{ id: 'lateral-heading', duration: 5.5,
      events: [key(0, 1, 0, false, true), key(1.35, 0, 1, false, true), key(4.75, 0)] }] : []),
    { id: 'gaits', duration: 5, events: [key(0, 1, 0, true), key(1.12, 1), key(2.12, 1, 0, false, true),
      key(3.08, 1), key(3.8, 1, 0, true), key(4.45, 0)] },
    { id: 'reversal', duration: 4.5, events: [key(0, 1), key(1.5, -1), key(3, 0)] },
    { id: 'quarter-turns', duration: 4.6, events: [key(0, 1), key(1.18, 0, 1), key(2, 1), key(2.72, 0, -1), key(3.55, 1), key(4.1, 0)] },
    { id: 'circle-keys', duration: 4.5, events: [key(0, 1), key(1.05, 0, 1), key(1.53, -1), key(2.01, 0, -1), key(2.49, 1), key(3.7, 0)] },
    cameraCircle,
  ]
  const reverse = cases.find(entry => entry.id === 'reversal')
  const comparisons = ['brake', 'quick'].map(mode => ({ ...reverse, id: `reversal-${mode}`, mode }))
  const scenarioFolder = resolve(loco, 'scenarios-anim-h')
  const originalCases = onlyCase ? await Promise.all((await readdir(scenarioFolder))
    .filter(file => file.endsWith('__fps60.json') && onlyCase.includes(file.slice(0,-'__fps60.json'.length)))
    .map(async file => JSON.parse(await readFile(resolve(scenarioFolder,file),'utf8')))) : []
  if (referenceMode==='gasp') {
    const jumps = onlyCase?.filter(id=>id.startsWith('jump-')) ?? []
    originalCases.push(...await Promise.all(jumps.map(async id=>{
      assert(/^[\w.-]+$/.test(id), 'Invalid jump case')
      const filename=id+'.json'
      const input=await readFile(resolve(loco,'scenarios-jump',filename),'utf8').catch(error=>{
        if (error.code!=='ENOENT') throw error
        return readFile(new URL('../.local/night-gasp/cmc-jump-qa/'+filename,import.meta.url),'utf8')
      })
      return JSON.parse(input)
    })))
  }
  const selected = onlyCase === undefined ? caseFiles.length ? [] : cases : [...cases, ...comparisons, ...lateralReversals, ...originalCases].filter(entry => onlyCase.includes(entry.id))
  assert(onlyCase === undefined || selected.length === onlyCase.length, `Unknown or duplicate review case ${onlyCase}`)
  for (const file of caseFiles) {
    const entry=JSON.parse(await readFile(resolve(file),'utf8'))
    assert(/^[\w.-]+$/.test(entry.id) && !selected.some(previous=>previous.id===entry.id), 'Invalid or duplicate local case')
    selected.push(entry)
    originalCases.push(entry)
  }
  const reversalModes = ['flow', 'brake', 'quick']
  if (nativeReplay) {
    await tap('f', 70)
    await lib.waitFor(() => driver.consoleMessages().some(line => line.text.includes('[simple-study] mode=replay')), { timeout: 5000, what: 'native replay enabled' })
  }
  let reversalMode = 'flow'
  for (const entry of selected) {
    phase = entry.id
    const captureName = capturePrefix + phase
    if(!poseAudit && pinReference && capturePrefix) captureVersions.set(captureName,await pinReference(capturePrefix.slice(0,-1),entry.id))
    const paired = armReferenceStart && (poseAudit || originalCases.includes(entry) || ['circle-keys','emm-square360-posts','emm-early-reversal','orpan-turn-in-place'].includes(entry.id)
      || (referenceMode==='sousa' && entry.id==='reversal-long-stop')
      || (['simple','classic','sousa','gasp'].includes(referenceMode) && entry.id==='circle-camera')
      || (referenceMode==='voxell' && entry.id==='voxell-running-turns')
      || lateralReversals.includes(entry))
    const cppReference=referenceMode==='simple'||referenceMode==='classic'
    const captureWorker=paired && (poseAudit || nativeRig || cppReference || ['orpan','emm','ponton','voxell','sousa','carousel','gasp'].includes(referenceMode) || (referenceMode==='o3de' && visual && !fixed))
    const traversalContract=entry.gaspTraversalContract
    const fixture=traversalContract && await preflightGaspTraversal(browserUrl.searchParams.get('realm'),entry.bevySpawn,traversalContract)
    if(traversalContract)assert(referenceMode==='gasp'&&captureWorker,'GASP traversal contracts need the worker trace')
    let workerStart=Infinity
    const packetMarker='[mm-'+(referenceMode==='gasp-cmc' ? 'gasp' : referenceMode)+'-trace] '
    const warmupMarker='[mm-gasp-warmup] '
    const traversalMarker='[mm-gasp-traversal] '
    const rejectedTraversalMarker='[mm-gasp-traversal-rejected] '
    const playerFrameMarker='[mm-gasp-player-frame] '
    const packedRigMarker='[mm-gasp-rig-frame] ',rigBonesMarker='[mm-gasp-rig-bones] '
    const messages=new Map()
    function collect() {
      for(const line of driver.consoleMessages()) {
        if(line.at<workerStart) continue
        if(line.text.includes(packetMarker)||line.text.includes(gaspInputMarker)||line.text.includes(warmupMarker)||
            line.text.includes('[mm-right-rig] ')||line.text.includes(packedRigMarker)||line.text.includes(rigBonesMarker)||
            line.text.includes('[mm-capture-outfit] ')||line.text.includes(traversalMarker)||
            line.text.includes(rejectedTraversalMarker)||line.text.includes(playerFrameMarker))
          messages.set(line.at+' '+line.text,line)
      }
    }
    const workerBatches=()=>[...messages.values()].flatMap(({text,at})=>{
      const start=text.indexOf(packetMarker)
      if(at<workerStart || start<0)return []
      const match=/^(\[\d+,\[\[.*\]\]\])/.exec(text.slice(start+packetMarker.length))
      if(!match)throw Error('Incomplete '+referenceMode+' diagnostic packet. Restage the lab with four-row trace packets.')
      return [JSON.parse(match[1])]
    })
    if (paired) await armReferenceStart()
    assert(!nativeRig || captureWorker, entry.id+' has no paired demo replay')
    workerStart=Date.now()
    const sampler=captureWorker ? setInterval(collect,200) : undefined
    while (entry.mode && entry.mode !== reversalMode) {
      const next = reversalModes[(reversalModes.indexOf(reversalMode) + 1) % reversalModes.length]
      const count = () => driver.consoleMessages().filter(line => line.text.includes(`[mm-arcade] reversal=${next}`)).length
      const previous = count()
      await tap('f', 70)
      await lib.waitFor(() => count() > previous, { timeout: 5000, what: `${next} turn mode from F` })
      reversalMode = next
    }
    let videoStarted=false
    if(video&&!freestyle){await startVideo();videoStarted=true}
    let result
    try {
      const input={...scenario,...entry}
      if(freestyle)delete input.camera
      await play(input)
      if(freestyle&&!freestyleSelfTest){
        result=await capture(captureName,async()=>{
          console.log('FREESTYLE RECORDING')
          if(video){
            try{await startVideo(24);videoStarted=true}
            catch(error){console.warn('Canvas video unavailable:',error.message)}
          }
        },20*60*1000,input)
      }else if (external) {
        const [keys, trace] = await Promise.allSettled([
          externalKeys(entry.events, entry.duration),capture(captureName),
        ])
        if(keys.status==='rejected')throw keys.reason
        if(trace.status==='rejected')throw trace.reason
        result=trace.value
      }else result = await capture(captureName)
    } finally {
      clearInterval(sampler)
      collect()
      if(freestyle){
        const packets=[...messages.values()]
        await writeFile(new URL(captureName+'.telemetry.json',output),JSON.stringify(packets))
        const poses=packets.flatMap(({text})=>{
          const at=text.indexOf(playerFrameMarker)
          if(at<0)return []
          const match=/^(\{.*\})/.exec(text.slice(at+playerFrameMarker.length))
          return match?[JSON.parse(match[1])]:[]
        })
        if(poses.length)await writeFile(new URL(captureName+'.player-frames.json',output),JSON.stringify(poses))
      }
      if(videoStarted){
        if(freestyle)await finishVideo(captureName).catch(error=>console.warn('Canvas video unavailable:',error.message))
        else await finishVideo(captureName)
      }
    }
    const { frames, footer } = result
    if (references && visual) {
      const perf=JSON.parse(await con('/performance_state'))
      await writeFile(new URL(captureName+'.perf.json',output),JSON.stringify(perf))
    }
    if (captureWorker) {
      const expectedFrames=new Set(frames.map(row=>row.extra?.engine_frame))
      const lastEngineFrame=frames.at(-1)?.extra?.engine_frame
      await lib.waitFor(()=>{
        collect()
        const batches=workerBatches()
        if(requireFrameInput){
          const run=batches.at(-1)?.[0]
          const inputs=[...messages.values()].flatMap(({text})=>{
            const packet=parseGaspInput(text)
            return packet&&packet.run===run?[packet]:[]
          })
          if(!inputs.some(packet=>packet.samples.some(([frame])=>frame===lastEngineFrame)))return false
          const published=new Set(batches.flatMap(([id,rows])=>id===run?rows.map(row=>row[16]):[]))
          return inputs.every(packet=>!expectedFrames.has(packet.through)||published.has(packet.through))
        }
        const seconds=traversalContract ? entry.duration-.25 : entry.duration
        return batches.some(([,rows])=>rows.at(-1)[1]>=Math.round(seconds*(referenceMode==='carousel'?50:60)))
      },{timeout:8000,what:referenceMode+' worker replay rows'})
      const all=workerBatches(), run=all.at(-1)[0]
      const outfit=[...messages.values(),...driver.consoleMessages()].flatMap(({text})=>{
        const match=/\[mm-capture-outfit\] (\{.*?\})/.exec(text)
        if(!match)return []
        const item=JSON.parse(match[1])
        return item.run===run?[item]:[]
      }).at(-1)
      if(outfit) await writeFile(new URL(captureName+'.outfit.json',output),JSON.stringify(outfit))
      const byTick=new Map()
      for (const [id,rows] of all)if(id===run)for(const row of rows)byTick.set(row[1],row)
      const sdk=[...byTick.values()].sort((a,b)=>a[1]-b[1])
      await writeFile(new URL(captureName+'.worker.json',output),JSON.stringify(sdk))
      const inputs=[...messages.values()].flatMap(({text})=>{
        const packet=parseGaspInput(text)
        return packet?.run===run?[packet]:[]
      })
      const readTraversal=marker=>[...messages.values()].flatMap(({text})=>{
        const start=text.indexOf(marker)
        if(start<0)return []
        const match=/^(\{.*\})/.exec(text.slice(start+marker.length))
        assert(match,'Incomplete traversal decision')
        const decision=JSON.parse(match[1])
        return decision.run===run || !traversalContract && decision.run===undefined ? [decision] : []
      })
      const traversal=readTraversal(traversalMarker)
      const rejectedTraversal=readTraversal(rejectedTraversalMarker)
      if(traversal.length)await writeFile(new URL(captureName+'.traversal.json',output),JSON.stringify(traversal))
      if(rejectedTraversal.length)await writeFile(new URL(captureName+'.traversal-rejected.json',output),JSON.stringify(rejectedTraversal))
      if(traversalContract){
        const outcome=assertGaspTraversalOutcome(traversalContract,
          {run,worker:sdk,frames,inputs,queued:traversal,rejected:rejectedTraversal})
        const contractResult={case:captureName,fixture,inputPackets:inputs.length,...outcome}
        await writeFile(new URL(captureName+'.traversal-contract.json',output),JSON.stringify(contractResult))
        console.log(JSON.stringify(contractResult))
      }
      if(entry.gaspTraversalExpected===false){
        assert.equal(traversal.length,0,'Unexpected traversal outside stock reach')
      }else if(entry.gaspTraversalExpected){
        const chosen=traversal[0]
        assert.equal(chosen?.action,entry.gaspTraversalExpected.action,'Unexpected live traversal action')
        const {path,phase}=entry.gaspTraversalExpected
        if(path!==undefined)assert.equal(chosen.path,path,'Unexpected live traversal montage')
        const phaseError=phase===undefined?undefined:chosen.time-phase
        if(phaseError!==undefined)assert(Math.abs(phaseError)<1e-6,'Unexpected traversal start phase')
        console.log(JSON.stringify({case:captureName,traversal:chosen,phaseError}))
      }
      if(inputs.length)await writeFile(new URL(captureName+'.input-frames.json',output),JSON.stringify(inputs))
      const warmupChunks=[...messages.values()].flatMap(({text})=>{
        const start=text.indexOf(warmupMarker)
        if(start<0)return []
        const match=/^(\{.*\})/.exec(text.slice(start+warmupMarker.length))
        assert(match,'Incomplete GASP warmup packet')
        const chunk=JSON.parse(match[1])
        return chunk.run===run?[chunk]:[]
      }).sort((a,b)=>a.offset-b.offset)
      if(warmupChunks.length){
        const {initialYaw,initialCameraYaw,frozenCount,total,clockBootFrames}=warmupChunks[0]
        const warmup=[]
        for(const chunk of warmupChunks){
          assert.equal(chunk.offset,warmup.length,'Missing or repeated GASP warmup packet')
          warmup.push(...chunk.warmup)
        }
        assert.equal(warmup.length,total,'Incomplete GASP warmup')
        await writeFile(new URL(captureName+'.warmup.json',output),JSON.stringify({run,initialYaw,initialCameraYaw,frozenCount,clockBootFrames,warmup}))
      }
      if(requireFrameInput && !auditGaspInput(captureName,frames,inputs,warmupChunks[0]?.frozenCount).passed)process.exitCode=1
      if (nativeRig || poseAudit) {
        const marker='[mm-right-rig] '
        const packed=(text,tag)=>{
          const start=text.indexOf(tag)
          if(start<0)return undefined
          const match=/^(\{.*\})/.exec(text.slice(start+tag.length))
          assert(match,'Incomplete packed GASP rig packet')
          return JSON.parse(match[1])
        }
        const names=[...messages.values()].map(({text})=>packed(text,rigBonesMarker)).find(row=>row?.run===run)?.names
        const samples=[...messages.values()].flatMap(({text})=>{
          const compact=packed(text,packedRigMarker)
          if(compact?.run===run){
            const {data,...header}=compact
            const bytes=Buffer.from(data,'base64')
            assert(Array.isArray(names)&&names.length===header.total&&bytes.length===header.total*14,'Invalid packed GASP rig snapshot')
            const joints=names.map((name,bone)=>[name,...Array.from({length:7},(_,i)=>
              bytes.readInt16LE(bone*14+i*2)/(i<3?10000:32767))])
            return [{...header,first:0,joints}]
          }
          const start=text.indexOf(marker)
          if(start<0) return []
          const match=/^(\{.*\})/.exec(text.slice(start+marker.length))
          assert(match,'Incomplete right-rig console packet')
          const sample=JSON.parse(match[1])
          return sample.run===run?[sample]:[]
        })
        if(poseAudit) assert(samples.length, captureName+' has no right-rig telemetry')
        await writeFile(new URL(captureName+'.right-rig.json',output),JSON.stringify(samples))
      }
    }
    if (paired && !poseAudit) {
      const compare = fileURLToPath(new URL('./reference/compare-'+(cppReference?'cpp':referenceMode)+'-player.mjs',import.meta.url))
      const args=cppReference ? [referenceMode,'--require-worker'] : captureWorker ? ['--require-worker'] : []
      if(nativeRig && ['emm','ponton','sousa','o3de'].includes(referenceMode)) args.push('--native-rig')
      const trace=fileURLToPath(new URL(captureName+'.jsonl',output))
      let playerError
      const centralStock=referenceMode==='learned'
      if(!centralStock && referenceMode!=='itsashn') {
        try { execFileSync(process.execPath,[compare,...args,trace],{stdio:'inherit'}) }
        catch(error) { playerError=error }
      }
      if (nativeRig && referenceMode!=='gasp') execFileSync(process.execPath,[fileURLToPath(new URL('./reference/compare-native-rig.mjs',import.meta.url)),
        referenceMode,trace,checkout],{stdio:'inherit'})
      if(nativeRig && referenceMode==='itsashn') {
        try { execFileSync(process.execPath,[compare,trace],{stdio:'inherit'}) }
        catch(error) { playerError=error }
      }
      if(playerError && !nativeRig) throw playerError
      if(nativeRig) {
        const status=centralStock?'not-applicable':playerError?'failed':'passed'
        await writeFile(new URL(captureName+'.player-validation.json',output),JSON.stringify({status,exitCode:playerError?.status}))
        if(playerError) {
          console.warn(captureName+': central avatar validation failed; right-rig report was saved independently')
          if(referenceMode==='gasp') process.exitCode=1
        }
      }
    }
    if (referenceMode==='gasp' && referenceFiles.has('data/gasp-live-manifest.json-0.bin')) {
      const avatar=JSON.parse(await con('/avatar_state --panel'))
      await writeFile(new URL(captureName+'.player-pose.json',output),JSON.stringify(avatar))
      const applied=avatar.movementPose===true || avatar.movementPose?.active===true
      if(requireLivePlayer)assert(applied,'Live GASP pose was not applied to PlayerEntity on this engine')
      console.log(JSON.stringify({gaspLive:true,sourceMannequin:true,playerPoseApplied:applied}))
    } else if (capturePrefix==='learned-') {
      assert(frames.every(row=>(row.extra.anim??[]).every(a=>!a.clip.startsWith('mm_'))),
        'Learned uses the stock player animations: previous controller clips leaked into the player')
    } else if (['all','player','simple','classic','voxell','ponton','sousa','orpan','carousel','emm','o3de','itsashn','gasp','gasp-cmc','kinema'].includes(referenceMode)) {
      const expected = 'mm_'+(capturePrefix==='carousel-' ? 'classic' : capturePrefix.slice(0,-1).replace('-', '_'))+'_'
      const matches = frames.map(row=>(row.extra?.anim ?? []).filter(a=>a.clip.startsWith(expected) && a.w>.3))
      const matchedFrames = matches.filter(active=>active.length).length
      const activeClips = matches.flat()
      const clips = [...new Set(activeClips.map(a=>a.clip))]
      console.log(JSON.stringify({playerClips:clips, matchedFrames, frames:frames.length}))
      assert(matchedFrames>=.95*frames.length && activeClips.some(a=>a.t>.02),
        captureName+': matched animation missing on PlayerEntity')
    }
    if (referenceMode === 'sousa' && phase === 'voxell-running-turns') {
      const facing = frames.filter(row => row.in.right && row.in.right*row.vel[0]>1.2 &&
        Math.abs(row.vel[2])<.4*Math.abs(row.vel[0])).map(row => {
        const yaw = row.yaw_avatar*Math.PI/180
        return (Math.sin(yaw)*row.vel[0]+Math.cos(yaw)*row.vel[2])/Math.hypot(row.vel[0],row.vel[2])
      }).sort((a,b)=>a-b)
      assert(facing.length>5 && facing[Math.floor(facing.length/2)]>.6,
        'Sousa player faces away from its lateral stride')
    }
    if (!external) assert.equal(footer.extra.input_mismatch_frames, 0, `${phase}: keyboard input missed`)
    if (phase === 'lateral-heading' && capturePrefix === 'voxell-') {
      const strides = frames.filter(row => row.in.right && Math.abs(row.vel[0]) > .7
        && Math.abs(row.vel[2]) < .45 * Math.abs(row.vel[0]))
      assert(strides.length >= 6, 'Voxell did not reach a lateral stride')
      const facing = strides.map(({ yaw_avatar: degrees, vel }) => {
        const angle = degrees * Math.PI / 180
        return (Math.sin(angle) * vel[0] + Math.cos(angle) * vel[2]) / Math.hypot(vel[0], vel[2])
      }).sort((a,b) => a-b)
      const median = facing[Math.floor(facing.length / 2)]
      console.log(JSON.stringify({ case: captureName, lateralFrames: facing.length, medianFacingDot: median }))
      assert(median > .75, `Voxell faces away from its lateral stride (${median.toFixed(2)})`)
    }
    const motion = []
    let yaw = 0
    for (let i = 0; i < frames.length; i++) {
      const row = frames[i]
      if (i > 0) yaw += (row.yaw_avatar - frames[i - 1].yaw_avatar + 540) % 360 - 180
      const clip = row.extra?.anim?.[0]?.clip
      if (clip && motion.at(-1)?.clip !== clip) motion.push({ clip, t: Math.round(row.t * 1000) })
    }
    if (phase.startsWith('circle') && !references) assert(Math.abs(yaw) > 330 && Math.abs(yaw) < 390, `${phase}: did not complete a full turn (${yaw}°)`)
    if (phase==='circle-camera' && references) {
      const sweep=frames.filter(r=>r.t>=.5 && r.t<=4.2)
      const angle=key=>sweep.slice(1).reduce((sum,r,i)=>sum+(r[key]-sweep[i][key]+540)%360-180,0)
      const cameraDegrees=angle('yaw_camera')
      assert(Math.abs(cameraDegrees-360)<6,'Camera did not complete its continuous 360°')
      console.log(JSON.stringify({case:captureName,cameraDegrees,avatarDegrees:angle('yaw_avatar'),samples:sweep.length}))
    }
    if (phase==='orpan-turn-in-place') {
      assert(external,'Turning in place needs trusted Digit1 input')
      assert(Math.abs(yaw)>310 && Math.abs(yaw)<415,`Real player turned ${yaw}°`)
    }
    if (contact && phase.startsWith('side-')) {
      const prefix = { 'side-walk': 'Walk', 'side-jog': 'Jog', 'side-sprint': 'Run' }[phase]
      assert(motion.some(row => row.clip.startsWith(`${prefix}_Flow_`)), `${phase}: no dedicated reversal clip reached the player`)
    }
    if (simple && phase.startsWith('side-')) {
      const gait = { 'side-walk': 'Walk', 'side-jog': 'Jog', 'side-sprint': 'Run' }[phase]
      assert(frames.filter(r => r.t > 1.5 && r.t < 2.4).some(r =>
        r.extra?.anim?.some(a => a.clip.startsWith(gait) && a.w > .8)), 'Simple pose missing on avatar')
    }
    let reversal
    const voxellLateralStart = capturePrefix === 'voxell-' && phase.startsWith('side-')
    if ((phase.startsWith('reversal') || phase.startsWith('side-')) && !voxellLateralStart) {
      const lateral = phase.startsWith('side-')
      const axis = lateral ? 0 : 2
      const index = frames.findIndex(row => row.in[lateral ? 'right' : 'fwd'] < 0)
      const turn = frames[index]
      const backwards = frames.slice(index).find(row => row.vel[axis] < -.1)
      assert(turn && backwards, `${phase}: missing velocity reversal`)
      const forward = Math.max(...frames.slice(index).map(row => row.pos[axis])) - frames[Math.max(0, index - 1)].pos[axis]
      const turned = frames.slice(index).find(row => Math.abs((row.yaw_avatar - frames[Math.max(0, index - 1)].yaw_avatar + 540) % 360 - 180) >= 150)
      reversal = { reverseMs: Math.round((backwards.t - turn.t) * 1000), forwardCm: Math.round(forward * 100),
        ...(turned && { yaw150Ms: Math.round((turned.t - turn.t) * 1000) }) }
      if (simple) {
        const approach = frames.slice(0,index).filter(row => row.t > turn.t-.25)
        assert(approach.length && approach.every(row => row.vel[axis] > .35), phase + ': incoming stride missing')
        assert(reversal.reverseMs >= 230 && reversal.reverseMs <= 700, phase + ': native braking step skipped or stalled')
        assert(turned && turned.t-turn.t < 1.2, phase + ': missing visible heading change')
      }
      if (references) {
        const incoming = frames.filter(row => row.t > turn.t-.30 && row.t < turn.t-.02)
        assert(incoming.some(row=>row.vel[axis]>.40), phase + ': no approach toward the incoming input')
        assert(reversal.reverseMs > 0 && reversal.reverseMs < 1200, phase + ': invalid source reversal')
      }
    }
    const lateralPeak = voxellLateralStart ? { lateralPeakCmS: Math.round(100 * Math.max(...frames.map(row => Math.abs(row.vel[0])))) } : {}
    console.log(JSON.stringify({ case: captureName, frames: frames.length, dropped: footer.dropped, netYaw: Math.round(yaw),
      ...reversal, ...lateralPeak, motion }))
  }
}

try {
  await driver.ready({ timeout: 90000 })
  phase = 'track arrival'
  const arrival = new URL(browserUrl.href)
  if (references) arrival.searchParams.delete('position')
  await lib.goToUrlDestination(driver, arrival.href, { timeout: references ? 90000 : 60000 })
  const live = await con('/live_scenes')
  assert.match(live, /Locomotion Track/)
  const stockScene = live.split(/\r?\n/).find(line => /^Movement Controller \[/i.test(line) && line.includes('portable') && !line.includes('broken'))
  if (baseline) {
    assert(stockScene && !/^Motion Matching PoC \[/im.test(live), live)
    await writeFile(new URL('scene.txt', output), `${stockScene}\n`)
  } else {
    if (references && live.split(/\r?\n/).some(line => line.includes(entityId) && line.includes('broken'))) {
      await con('/set_scene "Motion Matching References"')
      console.error(await con('/scene_logs'))
    }
    assert(live.split(/\r?\n/).some(line => line.includes(entityId) && line.includes('portable') && !line.includes('broken')), live)
    assert(!/^(?:Basic Controller|Movement Controller) \[/im.test(live), live)
  }
  const perf = JSON.parse(await con('/performance_state'))
  assert(String(perf.version).includes(build.engineVersionSha), String(perf.version))
  console.log(JSON.stringify({ loaded: true, version: perf.version, track: '20,40' }))
  if (references) {
    const modes = [
      ['simple', 'Simple Motion Matching'],
      ['classic', 'Holden Classic'],
      ['learned', 'Holden Learned'],
      ['ponton', 'Ponton · ExampleThirdPerson'],
      ['voxell', 'Voxell · BruteForce KNN'],
      ['sousa', 'Sousa · Godot Motion Matching'],
      ['orpan', 'OrpanAp · Motion Matching Playground'],
      ['carousel','CarouselDancing · Unity'],
      ['emm','Environment-aware Motion Matching'],
      ['o3de','O3DE · Controllable Character'],
    ]
    if (referenceFiles.has('data/itsashn-itsashn.json-0.bin')) modes.push(['itsashn','ItsAshn · Godot Motion Matching'])
    const bothGasp=referenceFiles.has('data/gasp-cmc-motion.json-0.bin')
    const liveGasp=referenceFiles.has('data/gasp-live-manifest.json-0.bin')
    if (referenceFiles.has('data/gasp-motion.json-0.bin')) modes.push(['gasp','Epic · Game Animation Sample 5.8'+
      (liveGasp ? ' Mover · Live experiment' : bothGasp ? ' Mover' : process.env.MM_GASP_VARIANT==='cmc' ? ' CMC' : '')])
    if (bothGasp) modes.push(['gasp-cmc','Epic · Game Animation Sample 5.8 CMC'])
    if (referenceFiles.has('data/kinema-locomotion.bin-0.bin')) modes.push(['kinema','Kinema · Locomotion Demo'])
    const ready = async (title, timeout = 90000) => {
      await lib.waitFor(() => driver.consoleMessages().some(line => line.text.includes('[mm-references] ready: ' + title)), {
        timeout, what: title + ' ready',
      })
    }
    await ready('Simple Motion Matching')
    if (!groundMotion) await lib.waitFor(() => driver.consoleMessages().some(line => line.text.includes('retarget BaseMale ready')), {
      timeout: 18000, what: 'linked BaseMale joints',
    })
    async function inspectorClick(xFromRight, yFromTop) {
      const point = await driver.appEval(`(() => {
        if (document.pointerLockElement) document.exitPointerLock()
        const canvas = [...document.querySelectorAll('canvas')].sort((a,b)=>b.width*b.height-a.width*a.height)[0]
        const r = canvas.getBoundingClientRect()
        const frame = window.frameElement?.getBoundingClientRect()
        const uiScale = Math.min(r.width/1920, r.height/1080)
        return { x: r.right + (frame?.left ?? 0) - ${xFromRight}*uiScale,
          y: r.top + (frame?.top ?? 0) + ${yFromTop}*uiScale }
      })()`)
      await driver.pageSend('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
      await lib.sleep(240)
      await driver.pageSend('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 })
      await lib.sleep(250)
      await driver.pageSend('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 })
    }
    const expanded=()=>driver.consoleMessages().filter(m=>m.text.includes('[mm-references] inspector ')).at(-1)?.text.includes('inspector expanded')
    async function openInspector() {
      for(let attempt=0;attempt<3 && !expanded();attempt++) {
        await inspectorClick(328,64)
        try {await lib.waitFor(expanded,{timeout:2000,what:'expanded DEBUG inspector'})}
        catch { /* A slow renderer may miss a pointer edge. */ }
      }
      return expanded()
    }
    function armFor(mode) {
      const name=({simple:'Simple',classic:'Classic',learned:'Learned',ponton:'Ponton',voxell:'Voxell',sousa:'Sousa',orpan:'OrpanAp',carousel:'Carousel',emm:'EMM',o3de:'O3DE',itsashn:'ItsAshn',gasp:'GASP','gasp-cmc':'GASP',kinema:'Kinema'})[mode]
      return async ()=>{
        async function resetAndWait() {
          const armedAt=Date.now()
          await tap('f',70)
          await lib.waitFor(() => driver.consoleMessages().some(line=>line.at>=armedAt &&
            line.text.includes(name+' parity start armed')), {timeout:12000, what:name+' native settle'})
        }
        // The browser can go idle between runs. Start each capture after a fresh reset.
        try { await resetAndWait() }
        catch (error) { console.warn('Retrying '+name+' reset:',error.message); await resetAndWait() }
      }
    }
    if (rigModes.includes(referenceMode) && (nativeRig || poseAudit || groundMotion || referenceMode!=='learned')) {
      const selectStartedAt=Date.now()
      const idx=modes.findIndex(([id])=>id===referenceMode)
      assert(idx>=0, 'Reference mode is unavailable in the served scene: '+referenceMode)
      // Simple is the initial mode. E reaches Classic through the same selector
      // and stays reliable when rendering takes longer than a pointer click.
      const directCpp = !showGizmos && (referenceMode==='simple' || referenceMode==='classic')
      if (directCpp) {
        if (referenceMode==='classic') await tap('e',69)
      } else if(await openInspector()) {
        await inspectorClick(415,154+36*idx)
      } else {
        for(let step=1;step<=idx;step++){await tap('e',69);await ready(modes[step][1])}
      }
      await ready(modes[idx][1])
      const marker=({simple:'Simple original octahedra ready',classic:'original Holden skin ready',learned:'original Holden skin ready',ponton:'Ponton original Joe ready',voxell:'original Voxell skin ready',emm:'EMM original Bryce ready',carousel:'original Carousel Ch24 skin ready',sousa:'Sousa original VRM ready',o3de:'O3DE original Rin ready',itsashn:'original ItsAshn skin ready',gasp:'original GASP skin ready','gasp-cmc':'original GASP skin ready',kinema:'original Kinema skin ready'})[referenceMode]
      if (marker && !groundMotion) {
        await lib.waitFor(()=>driver.consoleMessages().some(line=>line.text.includes(marker)),{timeout:60000,what:marker})
      }
      if (visual && (referenceMode==='simple' || referenceMode==='classic')) {
        const afterSelect=JSON.parse(await con('/performance_state'))
        await writeFile(new URL('selection.perf.json',output),JSON.stringify({
          mode:referenceMode,selectStartedAt,readyAt:Date.now(),beforeSelect:perf,afterSelect,
        }))
      }
      if (referenceMode==='carousel' && process.env.MM_TEST_CAROUSEL_CONTROL!==undefined) {
        const initial=Number(process.env.MM_TEST_CAROUSEL_CONTROL)
        assert(initial===0 || initial===1,'Pass the expected initial Carousel setting, 0 or 1')
        const observe=(since,value)=>lib.waitFor(()=>driver.consoleMessages().some(m=>m.at>=since &&
          m.text.includes('2 · Exact player clip time = '+value)),{timeout:10000,what:'Carousel clip time '+value})
        if(!expanded()) assert(await openInspector(),'Could not open Carousel controller settings')
        const settingsY=407+36*(modes.length-6)
        await inspectorClick(415,settingsY)
        const clickedAt=Date.now()
        await inspectorClick(415,settingsY+36+5*32)
        await observe(clickedAt,1-initial)
        await writeFile(new URL('carousel-clip-time-toggle.jpg',output),await driver.screenshot())
        await inspectorClick(328,64)
        const keyedAt=Date.now(),key={key:'2',code:'Digit2',windowsVirtualKeyCode:50}
        await driver.pageSend('Input.dispatchKeyEvent',{...key,type:'rawKeyDown'})
        await lib.sleep(250)
        await driver.pageSend('Input.dispatchKeyEvent',{...key,type:'keyUp'})
        await observe(keyedAt,initial)
        await writeFile(new URL('carousel-controls.json',output),JSON.stringify({initial,afterClick:1-initial,afterKey:initial}))
      }
      if (showGizmos) {
        if(!expanded())assert(await openInspector(),'Could not open the DEBUG inspector for gizmos')
        await inspectorClick(415,371 + 36*(modes.length-6))
        await lib.waitFor(()=>driver.consoleMessages().some(line=>line.text.includes('gizmos on')),
          {timeout:8000,what:'Reference gizmos enabled'})
      }
      if (expanded()) await inspectorClick(328,64)
      armReferenceStart = armFor(referenceMode)
      capturePrefix = referenceMode+'-'
    } else if (referenceMode === 'player') {
      const active=modes.filter(([key])=>!['learned','itsashn','gasp'].includes(key))
      for (const [i,[key,title]] of active.entries()) {
        if (i) {
          await inspectorClick(328,64)
          await inspectorClick(415,154+36*modes.findIndex(([mode])=>mode===key))
          await ready(title)
          await inspectorClick(328,64)
        }
        capturePrefix=key+'-'
        if (i<active.length-1) await captureArcadeReview()
      }
    } else if (referenceMode === 'catalog') {
      assert(await openInspector(),'Could not open the controller catalog')
      const selected=[]
      for (const [index, [key,title]] of modes.entries()) {
        if (index) {
          await inspectorClick(415,154+36*index)
          await ready(title)
        }
        selected.push({key,title})
        console.log(JSON.stringify({selected:key,title}))
      }
      if (visual) await writeFile(new URL('catalog.jpg',output), await driver.screenshot())
      await writeFile(new URL('catalog.json',output),JSON.stringify({selected},null,2))
    } else if (referenceMode === 'all') {
        const playerReport=async()=>JSON.parse(await con('/avatar_state --panel'))
        const appearance=({kind,selected,rendered})=>({
          kind,selectedBody:selected.bodyShape,selectedWearables:[...selected.wearables].sort(),
          equippedEmotes:selected.emotes,fromScene:selected.fromScene,body:rendered.bodyShape,
          wearables:rendered.wearables.map(w=>w.category+' '+w.urn).sort(),
        })
        let initial
        if(checkProfile) {
          await lib.waitFor(async()=>(await playerReport()).rendered?.processed,{timeout:15000,what:'equipped player model'})
          initial=appearance(await playerReport())
          assert(initial.kind==='player' && !initial.fromScene && initial.wearables.length>0)
          const urn='urn:decentraland:off-chain:base-emotes:wave'
          await con('/emote '+urn)
          let observed
          await lib.waitFor(async()=>{
            const state=await playerReport()
            observed=[state.emote,state.upperBodyEmote].find(e=>e?.urn===urn && e.source==='triggeredEmote' && !e.finished)
            return Boolean(observed)
          },{timeout:12000,what:'wave on the matched player'})
          await writeFile(new URL('player-profile.json',output),JSON.stringify({appearance:initial,wave:observed}))
        }
      for (const [index, [key, title]] of modes.entries()) {
        if (index > 0) {
          await tap('e', 69)
          try {
            await ready(title, 15000)
          } catch (error) {
            if (!await openInspector()) throw error
            await inspectorClick(415,154+36*index)
            await ready(title)
            if (expanded()) await inspectorClick(328,64)
          }
        }
        capturePrefix = key + '-'
          if(checkProfile) assert.deepEqual(appearance(await playerReport()),initial,key+': player appearance or equipped emotes changed')
        if (poseAudit || groundMotion) {
          armReferenceStart=armFor(key)
          await captureArcadeReview(key)
        } else if (index < modes.length - 1) await captureArcadeReview()
      }
    } else if (referenceMode === 'debug') {
      const log = message => driver.consoleMessages().some(line => line.text.includes(message))
      assert(log('inspector collapsed') && !log('inspector expanded'), 'Inspector default state')
      await writeFile(new URL('debug-closed.jpg', output), await driver.screenshot())
      await inspectorClick(328,64)
      await lib.waitFor(() => log('inspector expanded'), {timeout:8000,what:'DEBUG button click'})
      await writeFile(new URL('debug-open.jpg', output), await driver.screenshot())
      assert(!log('ready: Voxell'))
      await inspectorClick(415,298)
      await ready('Voxell · BruteForce KNN')
      await lib.waitFor(() => log('original Voxell skin ready'), {timeout:12000,what:'original Voxell model'})
      await inspectorClick(415,371 + 36*(modes.length-6))
      await lib.waitFor(() => log('gizmos on'), {timeout:8000,what:'Gizmos button click'})
      await inspectorClick(415,407 + 36*(modes.length-6))
      await inspectorClick(306,443 + 36*(modes.length-6))
      await lib.waitFor(() => log('Walk (m/s) = 2.25'), {timeout:8000,what:'Voxell walk speed control'})
      await writeFile(new URL('voxell-settings.jpg', output), await driver.screenshot())
      await inspectorClick(523,443 + 36*(modes.length-6))
      await lib.waitFor(() => driver.consoleMessages().some(line=>/Walk \(m\/s\) = 2(?![\d.])/.test(line.text)), {timeout:8000,what:'restore Voxell walk speed'})
      await inspectorClick(415,407 + 36*(modes.length-6))
      await inspectorClick(415,587 + 36*(modes.length-6))
      await lib.waitFor(() => log('SDK profile shape'), {timeout:12000,what:'SDK profile avatar'})
      await lib.sleep(2200)
      await writeFile(new URL('sdk-profile.jpg', output), await driver.screenshot())
      await inspectorClick(415,587 + 36*(modes.length-6))
      await inspectorClick(415,623 + 36*(modes.length-6))
      if (onlyCase?.includes('voxell-running-turns')) {
        const native = JSON.parse(await readFile(new URL('../.local/voxell-running-warm/trace.json',import.meta.url),'utf8')).frames
        if (video) await startVideo()
        await inspectorClick(415,659 + 36*(modes.length-6))
        await lib.waitFor(()=>log('Voxell reference replay complete'),{timeout:60000,what:'rendered Voxell reference replay'})
        if (video) await finishVideo('reference-replay')
        const capturedAt = []
        const rows = driver.consoleMessages().flatMap(({text,at})=>{
          const found = /\[mm-voxell-pose\] (\[[^\]]+\])/.exec(text)
          if (found) capturedAt.push(at)
          return found ? [JSON.parse(found[1])] : []
        })
        let maxToeErrorM=0, clipMatches=0
        const c=Math.cos(Math.PI/6), s=Math.sin(Math.PI/6)
        for (const [tick,clip,rootX,rootZ,...toes] of rows) {
          const reference = native[tick]
          if (clip === reference.pose_chunk) clipMatches++
          for (const [i,point] of [reference.left_toe,reference.right_toe].entries()) {
            const x=rootX+toes[3*i], z=rootZ-toes[3*i+2]
            maxToeErrorM=Math.max(maxToeErrorM,Math.hypot(c*x+s*z-point[0],toes[3*i+1]-point[1],c*z-s*x-point[2]))
          }
        }
        const result={sampledSceneFrames:rows.length,clipMatches,maxToeErrorM,rows,capturedAt}
        await writeFile(new URL('voxell-rendered-pose-parity.json',output),JSON.stringify(result))
        console.log(JSON.stringify({sampledSceneFrames:rows.length,clipMatches,maxToeErrorM}))
        assert(rows.length>25 && rows.at(-1)[0]===native.length-1 && clipMatches===rows.length && maxToeErrorM<.005,
          'Rendered reference joint transforms differ from native trace')
      }
      capturePrefix = 'voxell-'
    } else if (referenceMode) {
      const target = modes.findIndex(([key]) => key === referenceMode)
      assert(target >= 0, 'Unknown reference mode ' + referenceMode)
      if (target > 0) {
        await inspectorClick(328,64)
        await inspectorClick(415,154+36*target)
        await ready(modes[target][1])
        if (referenceMode==='ponton') await lib.waitFor(
          ()=>driver.consoleMessages().some(line=>line.text.includes('Ponton original Joe ready')),
          {timeout:60000,what:'original Joe and linked toes'})
        await inspectorClick(328,64)
      }
      capturePrefix = referenceMode + '-'
    }
  }

  if (baseline) await captureBaseline()
  if (pivotComparison) {
    for (const input of pivotInputs) await capturePivotComparison(input)
  }
  else if (review) {
    if (referenceMode!=='catalog' && ((!poseAudit && !groundMotion) || referenceMode!=='all')) await captureArcadeReview()
  } else if (arcade) await captureArcade()

  for (const mode of baseline || arcade ? [] : ['matching', 'simple']) {
    phase = mode
    if (mode === 'simple') await setMode(mode)
    if (coverage && mode === 'matching') {
      await lib.keyEvent(driver, 'ShiftLeft', true)
      try { await tap('f', 70) } finally { await lib.keyEvent(driver, 'ShiftLeft', false) }
      await lib.waitFor(() => driver.consoleMessages().some(line => line.text.includes('[mm-coverage] on')),
        { timeout: 5000, what: 'the coverage inspector toggle' })
    }
    await play(scenario)
    const { frames, footer } = await capture(mode)
    const pivot = frames.flatMap(row => row.extra?.anim?.filter(clip => clip.clip.startsWith('accad_pivot')) ?? [])
    const reversedInput = frames.find(row => row.in.fwd === -1)
    const reversedVelocity = frames.find(row => row.t >= reversedInput?.t && row.vel[2] < 0)
    const facingBack = frames.some(row => row.in.fwd === -1 && row.vel[2] < -3 && Math.abs(row.yaw_avatar) > 150)
    assert(pivot.length > 0 && reversedVelocity, `${mode} did not play a pivot and reverse on the avatar`)
    assert(facingBack, `${mode} did not face the new direction during the return run`)
    assert(pivot[0].t > (mode === 'simple' ? 0 : 0.045), `${mode} did not enter the pivot at the expected phase`)
    console.log(JSON.stringify({ mode, frames: frames.length, dropped: footer.dropped, pivotFrames: pivot.length,
      pivotPhase: pivot[0].t, velocityReversedIn: reversedVelocity.t - reversedInput.t }))
    if (coverage && mode === 'matching') {
      const marker = '[mm-coverage] {'
      const samples = driver.consoleMessages().flatMap(line => {
        const start = line.text.indexOf(marker)
        if (start < 0) return []
        const json = /^\{[^}]*\}/.exec(line.text.slice(start + marker.length - 1))
        assert(json, 'Incomplete motion coverage packet')
        return [JSON.parse(json[0])]
      })
      const turn = samples.find(row => row.kind === 'pivot' && row.cause === 'turn')
      assert(turn?.candidates > 0 && Number.isFinite(turn.poseCost) && Number.isFinite(turn.trajectoryCost),
        'The matching worker did not measure a real avatar pivot')
      await writeFile(new URL('motion-coverage.json', output), JSON.stringify(samples, null, 2)+'\n')
      console.log(JSON.stringify({ coverageSearches: samples.length, pivot: turn }))
      await lib.keyEvent(driver, 'ShiftLeft', true)
      try { await tap('f', 70) } finally { await lib.keyEvent(driver, 'ShiftLeft', false) }
      await lib.waitFor(() => driver.consoleMessages().some(line => line.text.includes('[mm-coverage] off')),
        { timeout: 5000, what: 'coverage collection off' })
    }
  }

  if ((visual || cmuWalk) && !baseline && !arcade) {
    await setMode('matching')
    const variations = [
      { name: 'run-turn-right', right: 1, back: 0, walk: false, turnClip: 'accad_run_turn_left' },
      { name: 'run-turn-left', right: -1, back: 0, walk: false, turnClip: 'accad_run_turn_right' },
      { name: 'walk-turn-left', right: -1, back: 0, walk: true, turnClip: 'accad_walk_turn_right' },
      { name: 'walk-turn-right', right: 1, back: 0, walk: true, turnClip: 'accad_walk_turn_left' },
      { name: 'walk-reverse', right: 0, back: -1, walk: true, turnClip: cmuWalk ? 'cmu_walk_pivot' : 'accad_walk_pivot' },
    ]
    for (const variation of visual ? variations : variations.slice(-1)) {
      phase = variation.name
      const speedMode = { walk: variation.walk, sprint: false }
      const motion = { ...scenario, id: phase, duration: 5.2, events: [
        { t: 0, fwd: 1, right: 0, ...speedMode },
        { t: 2, fwd: variation.back, right: variation.right, ...speedMode },
        { t: 3.8, fwd: 0, right: 0, ...speedMode },
      ] }
      await play(motion)
      const { frames, footer } = await capture(phase)
      const names = [...new Set(frames.flatMap(row => row.extra?.anim?.map(clip => clip.clip) ?? []))]
      assert(names.some(name => name === variation.turnClip || name === `${variation.turnClip}_mirror`),
        `${phase}: missing expected turn. Rendered ${names.join(', ')}`)
      const targetVelocity = row => variation.right ? row.vel[0] * variation.right : -row.vel[2]
      assert(frames.some(row => row.t > 2.4 && row.t < 3.8 && targetVelocity(row) > (variation.walk ? 0.8 : 2.5)),
        `${phase}: capsule did not move in the new direction`)
      assert(names.includes(variation.walk ? 'accad_walk_stop' : 'accad_stop'), `${phase}: missing stop clip`)
      console.log(JSON.stringify({ case: phase, frames: frames.length, dropped: footer.dropped, clips: names }))
    }
    if (visual) console.log('Saved rendered frames for inspection')
  } else if (!baseline && !arcade) {
    phase = 'same-source seek'
    const idle = { ...scenario, id: 'motion-matching-idle-seek', duration: 1.6, events: [{ t: 0, fwd: 0, right: 0, walk: false, sprint: false }] }
    await play(idle)
    const { frames } = await capture('same-source-seek', () => tap('f', 70))
    const cursors = frames.flatMap(row => row.extra?.anim?.find(clip => clip.clip === 'accad_idle')?.t ?? [])
    const jump = cursors.findIndex((position, i) => i > 0 && Math.abs(Math.abs(position - cursors[i - 1]) - 0.5) < 0.16)
    assert(jump >= 0 && cursors.slice(jump + 1, jump + 8).some(position => {
      const advancement = (position - cursors[jump] + 1) % 1
      return advancement > 0.025 && advancement < 0.33
    }), 'Same-source seek must jump to the requested phase and continue playing')
    console.log(JSON.stringify({ sameSourceSeek: true, from: cursors[jump - 1], to: cursors[jump] }))
  }
} catch (error) {
  const messages = driver.consoleMessages()
  const log = references ? messages.filter(line => /mm-references|scene runtime|simple|referenceerror|typeerror|rangeerror|unhandled|exception|panic|memory/i.test(line.text)).slice(-60)
    : messages.slice(-45)
  await writeFile(new URL('console.json', output), JSON.stringify({ phase, error: error.message, log }, null, 2))
  throw error
} finally {
  await driver.close()
}
