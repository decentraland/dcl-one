import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { cameraYawAt } from './camera-circle.mjs'
import { groundInputs } from './ground-cases.mjs'

const root = resolve(import.meta.dirname, '../..')
const local = join(root, '.local')
const json = async file => JSON.parse(await readFile(file, 'utf8'))
const deg = 180 / Math.PI
const wrap = n => ((n % 360) + 540) % 360 - 180
const rotate = (x, z, yaw) => {
  const a = yaw / deg, c = Math.cos(a), s = Math.sin(a)
  return [x * c + z * s, z * c - x * s]
}
const floatArray = buffer => new Float32Array(buffer.buffer, buffer.byteOffset, buffer.length / 4)
const require = createRequire(import.meta.url)

function deliveredInputs(rows, fps) {
  let previous = 0
  return rows.flatMap(row=>{
    const [,end,count] = row
    assert(Number.isSafeInteger(count) && count>=0 && end===previous+count,'Discontinuous delivered input')
    const consumed = row[16]
    if (count) assert(Array.isArray(consumed) && consumed.length===count,
      'This capture lacks exact per-step consumed input')
    const inputs = (consumed ?? []).map(([right,fwd,walk,sprint,yaw],i)=>{
      assert([right,fwd,walk,sprint,yaw].every(Number.isFinite),'Invalid delivered input')
      return {t:(previous+i)/fps,right,fwd,walk:!!walk,sprint:!!sprint,yaw}
    })
    previous=end
    return inputs
  })
}

function inputTape(scenario, fps, mode, delivered, flat) {
  assert(/^[\w.-]+$/.test(scenario.id), 'Invalid scenario id')
  assert(scenario.events.every(input => !input.jump), scenario.id + ' has jump input')
  const settle = Math.round(scenario.settle * fps)
  const inputs = delivered ? deliveredInputs(delivered,fps) : groundInputs(scenario,fps).slice(settle)
  const count = inputs.length
  const spawnYaw = cameraYawAt(scenario,0)
  let last
  const events = [], frames = []
  for (const {t,right,fwd,walk,sprint,yaw} of inputs) {
    const length = mode === 'emm' ? Math.max(1, Math.hypot(right, fwd)) : 1
    // Unity Carousel consumes camera-relative keys. EMM and the O3DE
    // native graph take world-plane input. O3DE starts facing +Y, so
    // express its flat test world relative to the requested spawn yaw.
    const [x, z] = mode === 'carousel' ? [right, fwd] :
      rotate(right / length, fwd / length, yaw - (mode === 'o3de' ? spawnYaw : 0))
    const input = { right, fwd, walk, sprint, cameraYaw: yaw }
    frames.push(input)
    const values = mode === 'carousel'
      ? { right: x, fwd: z, setCameraYaw: true, cameraYaw: yaw }
      : { right: x, fwd: z, ...(mode === 'emm' && {walk}) }
    const fingerprint = JSON.stringify(values)
    if (fingerprint !== last) events.push({t, ...values})
    last = fingerprint
  }
  return {frames, spawnYaw, settle, count,
    scenario: {id: scenario.id, fps, settle:settle / fps, duration:count / fps,
      camera_yaw:mode === 'carousel' ? spawnYaw : 0, ...(flat && {emptyPlane:true}), events}}
}

async function playerFactory(mode, flat) {
  const bank = join(local, {carousel:'carousel-data', emm:'emm-port-data', o3de:'o3de-port-data'}[mode])
  const [meta, features, poses] = await Promise.all([
    json(join(bank, 'meta.json')), readFile(join(bank, 'features.bin')), readFile(join(bank, 'poses.bin')),
  ])
  const code = await build({entryPoints:[join(root,'references',mode+'.ts')],
    bundle:true, platform:'node', format:'esm', write:false,
    // This workspace's pnpm node_modules may be a junction. Node resolves
    // the SDK math package even when esbuild cannot enumerate the junction.
    plugins:[{name:'sdk-math',setup(b){
      b.onResolve({filter:/^@dcl\/(?:sdk\/math|ecs-math)$/},()=>({path:require.resolve('@dcl/ecs-math')}))
    }}]})
  const native = await import('data:text/javascript;base64,' + Buffer.from(code.outputFiles[0].contents).toString('base64'))
  if (mode === 'carousel') return [50, () => native.carouselPlayer(meta,floatArray(features),poses)]
  if (mode === 'o3de') return [60, () => native.o3dePlayer(meta,floatArray(features),poses)]
  const database = native.emmDatabase(flat ? {...meta,circles:[]} : meta,poses,features)
  return [60, () => native.emmPlayer(database)]
}

function syntheticSamples(mode, player, tape) {
  const { fps } = tape.scenario
  if (mode === 'emm') player.reset()
  else player.reset(tape.spawnYaw / deg)
  const step = input => {
    if (mode === 'emm') {
      const length = Math.max(1,Math.hypot(input.right,input.fwd))
      const [x,z] = rotate(input.right / length,input.fwd / length,input.cameraYaw)
      player.step(x,z,input.walk)
    } else player.step(input.right,input.fwd,input.cameraYaw / deg)
  }
  for (let tick = 0; tick < tape.settle; tick++) step({right:0,fwd:0,walk:false,cameraYaw:tape.spawnYaw})
  return tape.frames.map((input,tick) => {
    // EMM records its source late-frame transform before the matching
    // step for the next input (the original EmmReplay regression uses the
    // recorded input one row before the transform).
    if (mode === 'emm' && tick) step(tape.frames[tick - 1])
    else if (mode !== 'emm') step(input)
    const [x,z,yaw,vx,vz] = player.state
    return {tick,t:tick / fps,x,z,vx,vz,yaw:wrap(yaw * deg),input}
  })
}

function rowsCSV(bytes) {
  const [header,...rows] = bytes.toString().trim().split(/\r?\n/)
  const fields = header.split(',')
  return rows.map(row => Object.fromEntries(row.split(',').map((value,i) => [fields[i],Number(value)])))
}

function normalizeNative(mode, bytes, tape) {
  const { fps } = tape.scenario
  let rows
  if (mode === 'carousel') {
    rows = bytes.toString().trim().split(/\r?\n/).map(JSON.parse).slice(tape.settle)
    // Older Carousel captures used float seconds/delta and can include
    // the exclusive end tick. Require its exact recorded tick number.
    if (rows.length===tape.count+1 && rows.at(-1).tick===tape.settle+tape.count) rows.pop()
    assert(rows.every((r,i)=>r.tick===tape.settle+i),'Native Carousel replay tick discontinuity')
  }
  if (mode === 'emm') {
    const trace = JSON.parse(bytes)
    rows = trace.frames
    assert(Boolean(trace.disabledObstacles) === Boolean(tape.scenario.emptyPlane), 'Unity replay used the wrong obstacle setup')
    if (tape.scenario.emptyPlane) assert(rows.every(row => row.nearbyPenalties === 0), 'Unity empty plane reported obstacle penalties')
    // Unity's single-precision stop check can include a final sample at
    // the exclusive endpoint. Assert its time before removing it.
    if (rows.length === tape.count + 1 && Math.abs(rows.at(-1).t - tape.scenario.duration) < .0001) rows.pop()
    assert(rows.every((r,i)=>Math.abs(r.t-i/fps)<.0001),'Native Unity recorder changed its fixed input clock')
  }
  if (mode === 'o3de') rows = rowsCSV(bytes).filter(row => row.tick >= 0)
  assert.equal(rows.length, tape.count, 'Native replay did not cover every tick')
  const result = rows.map((row,tick) => {
    const input = tape.frames[tick]
    if (mode === 'carousel') return {tick,t:tick / fps,x:row.x,z:row.z,vx:row.vx,vz:row.vz,yaw:wrap(row.yaw),input}
    if (mode === 'emm') return {tick,t:tick / fps,x:row.avatar.x,z:row.avatar.z,yaw:wrap(row.avatarYaw),input,
      controllerX:row.simulation.x,controllerZ:row.simulation.z}
    const [x,z] = rotate(row.rootX,row.rootY,tape.spawnYaw)
    return {tick,t:tick / fps,x,z,yaw:wrap(Math.atan2(row.rootFacingX,row.rootFacingY) * deg + tape.spawnYaw),input}
  })
  if (mode !== 'carousel') for (const frame of result) {
    const prior = result[frame.tick - 1] ?? frame
    frame.vx = (frame.x - prior.x) * fps
    frame.vz = (frame.z - prior.z) * fps
  }
  return result
}

function report(native, synthetic) {
  const dx = synthetic[0].x - native[0].x, dz = synthetic[0].z - native[0].z
  let rootMax = 0, rootSquared = 0, relativeRootMax = 0, velocityMax = 0, headingMaxDeg = 0
  let firstMismatch
  for (const [i,p] of synthetic.entries()) {
    const n = native[i]
    const error = Math.hypot(p.x - n.x,p.z - n.z)
    const velocityError = Math.hypot(p.vx - n.vx,p.vz - n.vz)
    const headingError = Math.abs(wrap(p.yaw - n.yaw))
    if (!firstMismatch && (error>.005 || velocityError>.05 || headingError>.5))
      firstMismatch={t:p.t,error,velocityError,headingError}
    rootMax = Math.max(rootMax,error)
    rootSquared += error ** 2
    relativeRootMax = Math.max(relativeRootMax,Math.hypot(p.x-n.x-dx,p.z-n.z-dz))
    velocityMax = Math.max(velocityMax,velocityError)
    headingMaxDeg = Math.max(headingMaxDeg,headingError)
  }
  return {ticks:native.length,rootMax,relativeRootMax,rootRms:Math.sqrt(rootSquared/native.length),velocityMax,headingMaxDeg,firstMismatch}
}

async function acceptTape(file,scenario,reuse) {
  const encoded = JSON.stringify(scenario)
  if (!reuse) {
    await writeFile(file,encoded)
    return
  }
  if (JSON.stringify(await json(file))!==encoded) throw Error('Native tape differs from this scenario: '+file)
}

async function runNative(mode,cases,out,reuse) {
  const options = {stdio:'inherit',windowsHide:true,timeout:300000}
  if (mode === 'carousel') {
    const recordings = join(out,'carousel-unity'), fixtureDir = join(out,'carousel-input')
    await mkdir(fixtureDir,{recursive:true})
    // The stock batch command enumerates the directory. Only expose the
    // cases passed to this run, even when reusing an output directory.
    const run = join(fixtureDir,createHash('sha256').update(JSON.stringify(cases.map(c=>c.scenario))).digest('hex').slice(0,16))
    await mkdir(run,{recursive:true})
    for (const {scenario} of cases) await acceptTape(join(run,scenario.id+'.json'),scenario,reuse)
    if (!reuse) execFileSync('pwsh',['-NoProfile','-File',join(import.meta.dirname,'carousel-record.ps1'),
      '-GroundMotion','-TimeoutSeconds','270','-ScenarioDir',run,'-OutputFolder',recordings],options)
    return cases.map(({scenario})=>join(recordings,scenario.id+'.jsonl'))
  }
  const paths = []
  for (const {scenario} of cases) {
    const folder = join(out,mode+'-native',scenario.id)
    await mkdir(folder,{recursive:true})
    const input = join(folder,'input.json')
    await acceptTape(input,scenario,reuse)
    if (mode === 'o3de') {
      if (!reuse) execFileSync('pwsh',['-NoProfile','-File',join(import.meta.dirname,'o3de-record.ps1'),
        '-GraphInput','-GroundMotion','-Scenario',input,'-OutputFolder',folder],options)
      paths.push(join(folder,scenario.id+'.csv'))
    } else {
      const project = join(local,'emm-capture/Unity')
      const editor = join(process.env.ProgramFiles,'Unity/Hub/Editor/6000.3.9f1/Editor/Unity.exe')
      if (!reuse) {
        const source = join(import.meta.dirname,'emm-replay.cs')
        const installed = join(project,'Assets/EmmReplay.cs')
        if (!(await readFile(source)).equals(await readFile(installed))) await copyFile(source,installed)
        execFileSync(editor,['-batchmode','-nographics','-job-worker-count','2','-projectPath',project,
          '-parityScenario',input,'-parityOutput',folder,'-logFile',join(folder,'unity.log'),
          '-executeMethod','EmmExport.Replay'],{...options,cwd:project})
      }
      paths.push(join(folder,'trace.json'))
    }
  }
  return paths
}

const [mode,outPath,...args] = process.argv.slice(2)
const reuse = args.includes('--reuse-native')
const flat = args.includes('--flat')
const deliveredFile = args.find(arg=>arg.startsWith('--delivered='))?.slice(12)
const files = args.filter(arg=>arg!=='--reuse-native' && arg!=='--flat' && !arg.startsWith('--delivered='))
assert(['carousel','emm','o3de'].includes(mode) && outPath && files.length,
  'Usage: ground-native-motion.mjs carousel|emm|o3de OUTPUT CASE... [--reuse-native] [--delivered=WORKER.json] [--flat (EMM only)]')
assert(!flat || mode==='emm','--flat applies to EMM only')
assert(!deliveredFile || files.length===1,'Use exactly one case with delivered capture')
const out = resolve(outPath)
await mkdir(out,{recursive:true})
const [fps,makePlayer] = await playerFactory(mode,flat)
const delivered = deliveredFile && await json(deliveredFile)
const cases = (await Promise.all(files.map(json))).map(scenario => inputTape(scenario,fps,mode,delivered,flat))
assert.equal(new Set(cases.map(c=>c.scenario.id)).size, cases.length, 'Duplicate scenario id')
const nativePaths = await runNative(mode,cases,out,reuse)
const player = makePlayer()
for (const [i,tape] of cases.entries()) {
  try {
    const bytes = await readFile(nativePaths[i]), native = normalizeNative(mode,bytes,tape)
    const synthetic = syntheticSamples(mode,player,tape)
    const metrics = report(native,synthetic)
    const data = {mode,scenario:tape.scenario.id,clockHz:fps,
      ...(flat && {environment:'empty-plane'}),
      unsupportedControls:mode==='emm'?['sprint']:['walk','sprint'],nativePath:nativePaths[i],
      inputSource:deliveredFile ? {file:resolve(deliveredFile),sha256:createHash('sha256').update(await readFile(deliveredFile)).digest('hex')} : 'historical and generated cases',
      nativeSha256:createHash('sha256').update(bytes).digest('hex'),native,synthetic,metrics}
    await writeFile(join(out,tape.scenario.id+'.json'),JSON.stringify(data))
    console.log(JSON.stringify({mode,scenario:data.scenario,...(flat && {environment:data.environment}),...metrics}))
    if (metrics.firstMismatch) process.exitCode = 1
  } catch(error) {
    console.error(JSON.stringify({mode,scenario:tape.scenario.id,error:error.message}))
    process.exitCode = 1
  }
}
