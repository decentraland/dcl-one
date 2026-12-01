import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { cameraYawAt } from './camera-circle.mjs'
import { groundInputs } from './ground-cases.mjs'

const wrap = degrees => ((degrees % 360) + 540) % 360 - 180
const oracleLimits = {positionRms:.015, positionMax:.035, endDisplacement:.025, velocityRms:.15, headingRms:1.25, headingMax:4}
const fixedLimits = {positionRms:.035, positionMax:.075, endDisplacement:.045, velocityRms:.22, headingRms:2.5, headingMax:8}
const realLimits = {positionRms:.05, positionMax:.12, endDisplacement:.05, velocityRms:.32, headingRms:4, headingMax:12}

function validate(track) {
  assert(track.length>10, 'No usable motion samples')
  for (const [i,row] of track.entries()) {
    assert(['t','x','z','vx','vz','yaw'].every(key=>Number.isFinite(row[key])), 'Non-finite motion sample '+i)
    assert(i===0 || row.t>track[i-1].t, 'Non-monotonic time at row '+i)
  }
}

export function measureGround(expected, observed) {
  validate(expected)
  validate(observed)
  let cursor=0, squaredPosition=0, squaredSpeed=0, squaredYaw=0, path=0, samples=0
  let positionMax=0, headingMax=0, peakAt=0, firstError, endError
  let before
  let firstSample
  for(const row of observed) {
    if(row.t<expected[0].t-1e-6 || row.t>expected.at(-1).t+1e-6)continue
    while(cursor+1<expected.length && expected[cursor+1].t<row.t)cursor++
    const a=expected[cursor], b=expected[Math.min(cursor+1,expected.length-1)]
    const f=b.t>a.t ? (row.t-a.t)/(b.t-a.t) : 0
    const sample=key=>a[key]+(b[key]-a[key])*f
    const dx=row.x-sample('x'), dz=row.z-sample('z')
    const error=Math.hypot(dx,dz)
    firstError??=[dx,dz]
    endError=[dx,dz]
    if(error>positionMax){positionMax=error;peakAt=row.t}
    squaredPosition+=error**2
    squaredSpeed+=(row.vx-sample('vx'))**2+(row.vz-sample('vz'))**2
    const yaw=Math.abs(wrap(row.yaw-a.yaw-f*wrap(b.yaw-a.yaw)))
    squaredYaw+=yaw**2
    headingMax=Math.max(headingMax,yaw)
    if(before)path+=Math.hypot(row.x-before.x,row.z-before.z)
    before=row
    firstSample??=row.t
    samples++
  }
  assert(samples>=observed.length*.9,'Too little overlapping time; re-export matching clocks')
  const span=(before.t-firstSample)/(expected.at(-1).t-expected[0].t)
  const startOffset=Math.hypot(...firstError)
  return {samples, coverage:samples/observed.length,span,path,startOffset,
    positionRms:Math.sqrt(squaredPosition/samples),positionMax,peakAt,
    endDisplacement:Math.hypot(endError[0]-firstError[0],endError[1]-firstError[1]),
    velocityRms:Math.sqrt(squaredSpeed/samples),headingRms:Math.sqrt(squaredYaw/samples),headingMax}
}

const failures = (summary, limits) => [
  ...(summary.span<.97 ? [{metric:'span',value:summary.span,minimum:.97}] : []),
  ...Object.entries(limits).flatMap(([key,limit])=>summary[key]>limit ? [{metric:key,value:summary[key],limit}] : []),
]
export const oracleFailures = summary => failures(summary,oracleLimits)

export function engineTrack(header, rows, expectedCase) {
  assert.equal(header.scenario,expectedCase.id)
  assert.deepEqual(header.extra.scene_base_parcel,[20,40])
  assert.equal(header.extra.input_seam,'keyboard')
  const [x,y,z]=header.extra.spawn
  const checked = {
    airborne:rows.filter(row=>!row.grounded || Math.abs(row.pos[1]-y)>.075).length,
    lateralPush:rows.filter(row=>Math.hypot(row.extra?.vel_external?.[0]??0,row.extra?.vel_external?.[2]??0)>.01).length,
  }
  let cursor=0, mismatches=0, cameraMax=0
  for(const row of rows) {
    while(cursor+1<expectedCase.events.length && expectedCase.events[cursor+1].t<=row.t+1e-6)cursor++
    const input=expectedCase.events[cursor]
    const moving=input.fwd!==0||input.right!==0
    if(Math.sign(row.in.fwd)!==input.fwd || Math.sign(row.in.right)!==input.right ||
        (moving && (!!row.in.walk!==input.walk || !!row.in.sprint!==input.sprint)))mismatches++
    const yaw=row.extra?.cam?.yaw??row.yaw_camera
    cameraMax=Math.max(cameraMax,Math.abs(wrap(yaw-cameraYawAt(expectedCase,row.t))))
  }
  return {checked:{...checked,keyMismatches:mismatches,cameraMax},track:rows.map(row=>({
    tick:row.i,t:row.t,x:row.pos[0]-x,z:row.pos[2]-z,vx:row.vel[0],vz:row.vel[2],yaw:row.yaw_avatar,
  }))}
}

export function workerInputs(rows, expectedCase, hz) {
  const expected=groundInputs(expectedCase,hz,0)
  const exact=rows.every(row=>Array.isArray(row[16]))
  const origin=expected.findIndex(row=>row.right!==0||row.fwd!==0)
  assert(origin>=0,'Expected case has no directional input')
  let advanced=0,keyMismatches=0,cameraMax=0,cameraSum=0,previous=0
  let firstKeyMismatch
  for(const row of rows) {
    const [,endsAt,count,right,fwd,walk,sprint,yaw]=row
    assert.equal(endsAt,previous+count,'Discontinuous worker sample count')
    previous=endsAt
    const steps=row[16]??Array.from({length:count},()=>[right,fwd,walk,sprint,yaw])
    assert.equal(steps.length,count,'Missing per-step worker inputs')
    for(const [j,[x,z,crouch,run,camera]] of steps.entries()) {
      const tick=origin+endsAt-count+j
      const wanted=expected[tick]
      if(!wanted)continue
      const yawError=Math.abs(wrap(camera-wanted.yaw))
      cameraMax=Math.max(cameraMax,yawError)
      cameraSum+=yawError**2
      if(x!==wanted.right||z!==wanted.fwd||!!crouch!==wanted.walk||!!run!==wanted.sprint) {
        keyMismatches++
        firstKeyMismatch??={tick,t:tick/hz,observed:[x,z,crouch,run,camera],expected:wanted}
      }
      advanced++
    }
  }
  assert(advanced>10,'Worker did not capture enough motion steps')
  return {exact,advanced,expected:expected.length,updates:rows.length,firstKeyMismatch,keyMismatches,
    cameraMax,cameraRms:Math.sqrt(cameraSum/advanced),maxBatch:Math.max(...rows.map(row=>row[2]))}
}

const readJson = async path=>JSON.parse(await readFile(path,'utf8'))
async function main() {
  const args=process.argv.slice(2)
  const [caseFile,oracleFile,...rest]=args.filter(arg=>!arg.startsWith('--'))
  const output=args.find(arg=>arg.startsWith('--out='))?.slice(6)
  const coreOnly=args.includes('--core-only')
  assert(caseFile && oracleFile,'Use <case.json> <oracle.json> [engine.jsonl ...] [--out=report.json]')
  const scenario=await readJson(caseFile), oracle=await readJson(oracleFile)
  assert.equal(oracle.scenario,scenario.id)
  const core=measureGround(oracle.native,oracle.synthetic)
  const result={mode:oracle.mode,scenario:scenario.id,core,coreFailures:oracleFailures(core),captures:[]}
  for(const file of rest) {
    const rows=(await readFile(file,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
    const [header]=rows
    const {checked,track}=engineTrack(header,rows.filter(row=>row.type==='frame'),scenario)
    const metrics=measureGround(oracle.synthetic,track)
    const {dt_mode}=header.extra
    const gate=failures(metrics,dt_mode==='fixed'?fixedLimits:realLimits)
    const footer=rows.at(-1)
    const invalid=checked.airborne>0 || checked.lateralPush>0 || checked.keyMismatches>Math.max(2,track.length*.01) ||
      checked.cameraMax>(dt_mode==='fixed'?.2:12) || footer.extra?.input_mismatch_frames>0
    const worker=await readJson(file.replace(/\.jsonl$/,'.ground.json')).catch(error=>{
      if(error.code==='ENOENT')return undefined
      throw error
    })
    const clockHz=oracle.clockHz??(oracle.mode==='carousel'?50:60)
    assert(Number.isFinite(clockHz) && clockHz>0,'Invalid controller step rate')
    const inputDelivery=worker&&workerInputs(worker,scenario,clockHz)
    const deliveryFailed=!inputDelivery?.exact || inputDelivery.advanced<inputDelivery.expected*.97 ||
      inputDelivery.keyMismatches>0 || inputDelivery.cameraMax>(dt_mode==='fixed'?.2:2)
    const capture=header.extra.ground_capture
    result.captures.push({file,dt_mode,headed:capture?.headed,engine:capture?.engine,bundle:capture?.bundle,metrics,checked,
      inputDelivery,deliveryFailed,invalid,failures:gate})
  }
  result.corePass=result.coreFailures.length===0
  result.fullEvidence=result.captures.some(fixed=>fixed.dt_mode==='fixed' && fixed.headed===false &&
    fixed.engine && fixed.bundle && result.captures.some(real=>real.dt_mode==='real' && real.headed===true &&
      fixed.engine===real.engine && fixed.bundle===real.bundle))
  result.pass=result.corePass && result.fullEvidence &&
    result.captures.every(row=>!row.invalid && !row.deliveryFailed && !row.failures.length)
  if(output)await writeFile(output,JSON.stringify(result,null,2)+'\n')
  console.log(JSON.stringify(result))
  if(!(coreOnly?result.corePass:result.pass))process.exitCode=1
}

if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await main()
