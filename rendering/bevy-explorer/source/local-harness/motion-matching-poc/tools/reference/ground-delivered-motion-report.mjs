import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { measureGround } from './ground-motion-report.mjs'

const [oracleFile, traceFile, workerFile, outputFile] = process.argv.slice(2)
assert(oracleFile && traceFile && workerFile,
  'Usage: ground-delivered-motion-report.mjs DELIVERED_ORACLE.json PLAYER.jsonl WORKER.json [REPORT.json]')
const oracle = JSON.parse(await readFile(oracleFile,'utf8'))
const firstNativeSample = {emm:'before-first-step', carousel:'after-first-step', o3de:'after-first-step'}[oracle.mode]
assert(firstNativeSample === 'before-first-step' || firstNativeSample === 'after-first-step',
  'Unsupported native movement recorder')
const workerBytes = await readFile(workerFile)
assert.equal(createHash('sha256').update(workerBytes).digest('hex'),oracle.inputSource.sha256,
  'Oracle was recorded from a different worker input tape')
const samples = JSON.parse(workerBytes)
const [header,...rows] = (await readFile(traceFile,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
assert.equal(header.scenario,oracle.scenario)
const wrap = degrees => ((degrees % 360) + 540) % 360 - 180
const [x,,z] = header.extra.spawn
const readySamples = samples.filter(row=>row[1]>0)
const workerSamples = readySamples.filter((row,i)=>!i || row[1]>readySamples[i-1][1])
const finalStep = samples.at(-1)?.[1]

function nativeAfterSteps(steps) {
  // The worker counter counts completed steps. Unity EMM includes the state
  // before the first step, while Carousel and O3DE start after that step.
  const index = steps - Number(firstNativeSample === 'after-first-step')
  const native = oracle.native[index]
  if (native) return native
  // The EMM recorder excludes the endpoint of the input tape.
  assert(firstNativeSample === 'before-first-step' && steps === finalStep &&
    index === oracle.native.length && index === oracle.synthetic.length,
  'Native capture is missing the state after step '+steps)
}

const worker = workerSamples.flatMap(row=>{
  const native = nativeAfterSteps(row[1])
  return native ? [{t:native.t,x:row[9],z:row[10],vx:row[11],vz:row[12],yaw:wrap(-row[13])}] : []
})
const playerFrames = rows.filter(row=>row.type==='frame')
let cursor=-1
let positionSquared=0,velocitySquared=0,yawSquared=0,positionMax=0,headingMax=0,count=0
let terminalCapsuleFrames=0
for (const frame of playerFrames) {
  const put = frame.extra?.stage?.reply?.relay?.b_put
  if (put!==undefined) while(cursor+1<samples.length && samples[cursor+1][0]<put+1) cursor++
  const delivered = samples[cursor]
  if (!delivered || !delivered[1]) continue
  const native = nativeAfterSteps(delivered[1])
  if (!native) {
    terminalCapsuleFrames++
    continue
  }
  // Anchor the capsule at the recorder's known spawn. Relay timestamps
  // identify which native solver tick was applied without fitting time.
  const position = Math.hypot(frame.pos[0]-x-native.x,frame.pos[2]-z-native.z)
  const speed = Math.hypot(frame.vel[0]-native.vx,frame.vel[2]-native.vz)
  const yaw = Math.abs(wrap(frame.yaw_avatar-native.yaw))
  positionSquared+=position**2;velocitySquared+=speed**2;yawSquared+=yaw**2
  positionMax=Math.max(positionMax,position);headingMax=Math.max(headingMax,yaw);count++
}
assert(count>10,'No usable relay/capsule frame pairs')
const report = {
  mode:oracle.mode,scenario:oracle.scenario,dt:header.extra.dt_mode,
  alignment:{firstNativeSample,nativeSamples:oracle.native.length,deliveredSteps:finalStep,
    worker:{samples:workerSamples.length,matched:worker.length,missingTerminal:workerSamples.length-worker.length},
    capsule:{frames:playerFrames.length,matched:count,missingTerminal:terminalCapsuleFrames,
      beforeFirstDelivery:playerFrames.length-count-terminalCapsuleFrames}},
  nativeVsSynthetic:measureGround(oracle.native,oracle.synthetic),
  syntheticVsWorker:measureGround(oracle.synthetic,worker),
  nativeVsCapsule:{samples:count,positionRms:Math.sqrt(positionSquared/count),positionMax,
    velocityRms:Math.sqrt(velocitySquared/count),headingRms:Math.sqrt(yawSquared/count),headingMax},
}
console.log(JSON.stringify(report))
if (outputFile) await writeFile(outputFile,JSON.stringify(report,null,2)+'\n')
