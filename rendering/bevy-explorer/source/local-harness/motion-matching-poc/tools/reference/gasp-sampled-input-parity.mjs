import assert from 'node:assert/strict'
import {readFile, writeFile} from 'node:fs/promises'
import {measureGround} from './ground-motion-report.mjs'
import {groundFootSupport} from './ground-foot-support.mjs'

const args = process.argv.slice(2)
const verify = args.includes('--verify')
const tiers = [6.5, 3, 1]
const target = Number(args.find(arg=>arg.startsWith('--target-cm='))?.split('=')[1] ?? tiers[0])
const positionedFixture=args.find(arg=>arg.startsWith('--fixture='))?.slice('--fixture='.length)
assert(tiers.includes(target), 'Choose --target-cm=6.5, 3, or 1')
const [tracePath, outputPath, nativePath] = args.filter(arg=>arg!=='--verify'&&!arg.startsWith('--target-cm=')&&!arg.startsWith('--fixture='))
assert(tracePath?.endsWith('.jsonl') && outputPath,
  'Pass the stamped Bevy trace, an output JSON path, and optionally an Unreal trace of the generated tape')
assert(!verify || nativePath,'Verification requires a matching Unreal trace')
const json = async path => JSON.parse(await readFile(path, 'utf8'))
const lines = async path => (await readFile(path, 'utf8')).trim().split(/\r?\n/).map(JSON.parse)
const sidecar = name => tracePath.replace(/\.jsonl$/, `.${name}.json`)
async function optional(path) {
  try {
    return await json(path)
  } catch (error) {
    if(error.code==='ENOENT') return null
    throw error
  }
}

function nativeToe(row, bone, origin) {
  const joint=row.joints[bone]
  return {x:(joint[1]-origin[1])*.01,y:joint[2]*.01,z:(joint[0]-origin[0])*.01}
}

function steadySupport(expected, displayed, bones, origin) {
  const native=[...expected.values()].map(({row,t,vx,vz})=>({
    t,vx,vz,floor:(row.actor[2]-row.capsuleHalfHeight)*.01,
    ...Object.fromEntries(bones.map(bone=>[bone,nativeToe(row,bone,origin)])),
  }))
  const selected=groundFootSupport(native,native,bones)
  const intervals=[]
  for(const window of selected.intervals){
    const poses=displayed.filter(({ref})=>ref.t>=window.from && ref.t<=window.to)
    if(poses.length<2)continue
    const {joint}=window, first=poses[0]
    let error=0,nativeDrift=0,measuredDrift=0
    for(const pose of poses.slice(1)){
      const a=pose.native[joint],a0=first.native[joint],b=pose.actual[joint],b0=first.actual[joint]
      const dx=a.x-a0.x,dz=a.z-a0.z,mx=b.x-b0.x,mz=b.z-b0.z
      error=Math.max(error,Math.hypot(dx-mx,dz-mz))
      nativeDrift=Math.max(nativeDrift,Math.hypot(dx,dz))
      measuredDrift=Math.max(measuredDrift,Math.hypot(mx,mz))
    }
    intervals.push({...window,nativeSamples:window.samples,samples:poses.length,
      measuredFrom:poses[0].ref.t,measuredTo:poses.at(-1).ref.t,nativeDrift,measuredDrift,error})
  }
  const worst=intervals.reduce((max,row)=>!max||row.error>max.error?row:max,null)
  return {nativeWindows:selected.intervals.length,observedWindows:intervals.length,worst,intervals}
}

function releaseEdges(rows, seen, bones, origin) {
  const edges=[], rendered=[]
  let candidates=0
  for(const bone of bones){
    const toe=rows.map(row=>nativeToe(row,bone,origin))
    const displayed=rows.map(row=>seen.get(row.input.engineFrame))
    const mps=(i)=>Math.hypot(toe[i].x-toe[i-1].x,toe[i].z-toe[i-1].z)/rows[i].dt
    const planted=i=>Math.hypot(...rows[i].velocity.slice(0,2))>20 && mps(i)<.18 &&
      Math.abs(toe[i].y-(rows[i].actor[2]-rows[i].capsuleHalfHeight)*.01)<.07
    function measure(before, end, release) {
      const current=displayed[end], previous=displayed[before]
      const a=current?.actual[bone], b=previous?.actual[bone]
      if(!a||!b) return
      const error=Math.hypot(a.x-b.x-(toe[end].x-toe[before].x),a.z-b.z-(toe[end].z-toe[before].z))
      const elapsed=current.ref.t-previous.ref.t
      return {joint:bone,frame:rows[end].input.engineFrame,priorFrame:rows[before].input.engineFrame,
        releaseFrame:rows[release+1].input.engineFrame,t:current.ref.t,nativeMps:mps(end),
        nativeReleaseMps:mps(release+1),sdkMps:Math.hypot(a.x-b.x,a.z-b.z)/elapsed,error}
    }
    for(let i=2;i<rows.length-1;i++){
      if(!planted(i-1)||!planted(i)||mps(i+1)<.45) continue
      candidates++
      const direct=measure(i-1,i,i)
      if(direct) edges.push(direct)
      // The visible pose updates once per drain. Find its last two samples
      // in native stance without inventing motion between display updates.
      let end=i
      while(end>0&&planted(end)&&!displayed[end]) end--
      if(end<2||!planted(end)) continue
      let before=end-1
      while(before>0&&planted(before)&&!displayed[before]) before--
      if(!displayed[before]) continue
      const measurement=measure(before,end,i)
      if(measurement) rendered.push(measurement)
    }
  }
  edges.sort((a,b)=>b.error-a.error)
  rendered.sort((a,b)=>b.error-a.error)
  return {candidates,observed:edges.length,worst:edges[0],top:edges.slice(0,8),
    displayed:{observed:rendered.length,worst:rendered[0],top:rendered.slice(0,8)}}
}

function actuationTiming(frames, expected, capsule, worker) {
  const solverByFrame=new Map(worker.map(row=>[row[16],row]))
  const delays=[], errors=[]
  let previousReply
  for(const row of frames){
    const {engine_frame:frame,stage,vel_requested:requested}=row.extra
    if(stage?.reply){
      const {seq,sent_frame:dispatchFrame,sent_at:sentAt,at}=stage.reply
      previousReply={seq,dispatchFrame,atFrame:frame,roundTripMs:at-sentAt,delayFrames:frame-dispatchFrame}
      delays.push(previousReply)
    }
    const ref=expected.get(frame), point=capsule.get(frame)
    const solve=solverByFrame.get(frame)
    const nativeToCapsule=Math.hypot(ref.x-point.x,ref.z-point.z)
    const nativeToSolver=solve&&Math.hypot(ref.x-solve[10],ref.z-solve[11])
    const solverToCapsule=solve&&Math.hypot(point.x-solve[10],point.z-solve[11])
    errors.push({frame,t:row.t,dtMs:row.dt*1000,requested,nativeToCapsule,nativeToSolver,solverToCapsule,
      reply:previousReply,heldFrames:previousReply&&frame-previousReply.atFrame,batchSize:solve?.[2]})
  }
  const worstBy=key=>errors.filter(row=>Number.isFinite(row[key])).sort((a,b)=>b[key]-a[key]).slice(0,5)
  const sorted=delays.map(row=>row.roundTripMs).sort((a,b)=>a-b)
  return {replies:delays.length,delayedReplies:delays.filter(row=>row.delayFrames>0).length,
    heldFrames:errors.filter(row=>row.heldFrames>0).length,unattributedFrames:errors.filter(row=>!row.reply).length,
    roundTripMs:{p50:sorted[Math.floor(sorted.length*.5)],p95:sorted[Math.floor(sorted.length*.95)],max:sorted.at(-1)},
    peaks:{nativeToCapsule:worstBy('nativeToCapsule'),nativeToSolver:worstBy('nativeToSolver'),solverToCapsule:worstBy('solverToCapsule')}}
}
function observedUpdates(expected, solverByFrame, rigByFrame, frames) {
  const missingSolver=expected.filter(frame=>!solverByFrame.has(frame))
  const missingRig=expected.filter(frame=>!rigByFrame.has(frame))
  const times=frames.filter(row=>solverByFrame.has(row.extra.engine_frame)).map(row=>row.t)
  const maxFrames=Math.max(...expected.slice(1).map((frame,i)=>frame-expected[i]),0)
  const maxMilliseconds=1000*Math.max(...times.slice(1).map((time,i)=>time-times[i]),0)
  return {expected:expected.length,solver:solverByFrame.size,rightRig:rigByFrame.size,engine:frames.length,
    missingSolver:missingSolver.slice(0,8),missingRig:missingRig.slice(0,8),maxFrames,maxMilliseconds}
}
const engine = await lines(tracePath)
const engineFrames = engine.filter(row => row.type === 'frame')
const packets = await json(sidecar('input-frames'))
assert(packets.length && packets.every(packet => packet.dropped === 0))
const observed = new Map()
for (const packet of packets) for (const [id, dt, buttons, cameraYawDegrees, jump, strafe, aim] of packet.samples) {
  assert(!observed.has(id), 'SDK sampled the same engine frame twice')
  assert(jump===undefined||jump===0||jump===1,'Invalid scene jump input')
  assert(strafe===undefined||strafe===0||strafe===1,'Invalid scene strafe mode')
  assert(aim===undefined||aim===1,'Invalid scene aim mode')
  observed.set(id, {id, dt, buttons, cameraYawDegrees, jump:Boolean(jump),strafe:Boolean(strafe),aim:Boolean(aim)})
}
const capturedWarmup = await optional(sidecar('warmup'))
const frozenPrefix = engineFrames.findIndex(row=>observed.has(row.extra.engine_frame))
assert(frozenPrefix>=0 && frozenPrefix<=(capturedWarmup?.frozenCount??0) &&
  engineFrames.slice(0,frozenPrefix).every(row=>row.extra.input_buttons===0 && !row.in?.jump),
  'Missing SDK samples outside the recorded frozen idle prefix')
const frames=engineFrames.slice(frozenPrefix)
const byFrame = new Map()
const samples = frames.map(row => {
  const {engine_frame: id, input_buttons: buttons, input_camera_yaw: yaw} = row.extra
  const sample = observed.get(id)
  assert(sample && sample.dt > 0 && sample.dt <= .25 && sample.buttons === buttons && Math.abs(sample.dt - row.dt) < .000001 &&
    Math.abs(sample.cameraYawDegrees - yaw) < .00005, 'SDK and Explorer input differ')
  byFrame.set(id, row)
  return sample
})
assert(samples.length > 10 && byFrame.size === samples.length)
const idle = {forward: 0, right: 0, walk: false, sprint: false, jump: false,
  cameraYawDegrees: samples[0].cameraYawDegrees}
const degrees = 180 / Math.PI
let warmup = Array.from({length:60},()=>idle)
let warmupInfo
if (capturedWarmup) {
  const {run,initialYaw,initialCameraYaw,frozenCount}=capturedWarmup
  assert(Number.isInteger(run) && packets.every(packet=>packet.run===run),'Warmup and sampled frames belong to different runs')
  assert(Number.isFinite(initialYaw) && Math.abs(initialYaw)<1e-6 && Number.isFinite(initialCameraYaw) &&
    Number.isInteger(frozenCount) && frozenCount>=0,'Recorded warmup does not start at the native zero-yaw spawn')
  assert(capturedWarmup.warmup.length>0, 'Captured warmup is empty')
  warmup=capturedWarmup.warmup.map(([frame,dt,cameraYaw])=>{
    assert((frame===null || Number.isInteger(frame)) && dt>0 && dt<=.25 && Number.isFinite(cameraYaw),'Invalid warmup sample')
    return {...idle,deltaSeconds:dt,cameraYawDegrees:cameraYaw*degrees}
  })
  warmupInfo={recorded:true,frozenCount,initialCameraYawDegrees:initialCameraYaw*degrees,nativeBootFrames:1}
}
const boot = warmup.length
const fixture=positionedFixture ? await json(positionedFixture) : undefined
if(fixture){
  assert(fixture.spawn&&fixture.bevySpawn,'The fixture must pair the Unreal and SDK spawn')
  const capturedSpawn=engine[0].extra.spawn
  assert(capturedSpawn?.length===3&&capturedSpawn.every((value,axis)=>Math.abs(value-fixture.bevySpawn[axis])<1e-5),
    'Captured SDK spawn differs from the fixture')
}
const btn = (mask, bit) => Number(Boolean(mask & bit))
const tape = {name: engine[0].scenario + '-sampled', settle: boot, hz: 60,
  keys: {walk: 'LeftControl', sprint: 'LeftShift', jump: 'SpaceBar', walkToggle: true}, captureTicks: [],
  ...(warmupInfo?{warmup: warmupInfo}:{}),
  ...(fixture?{spawn:fixture.spawn}:{}),
  frames: [...warmup, ...samples.map(({id, dt, buttons, cameraYawDegrees, jump,strafe,aim}) => ({
    engineFrame: id, deltaSeconds: dt, forward: btn(buttons, 1) - btn(buttons, 2),
    right: btn(buttons, 8) - btn(buttons, 4), walk: Boolean(buttons & 16), sprint: Boolean(buttons & 32),
    jump, cameraYawDegrees,...(strafe?{strafe}:{}),...(aim?{aim}:{}),
  }))]}
if (!nativePath) {
  await writeFile(outputPath, JSON.stringify(tape) + '\n')
  console.log(JSON.stringify({scenario: tape.name, frames: samples.length, frozenPrefix, warmup: warmupInfo,
    deltaMilliseconds: [Math.min(...samples.map(s => s.dt)), Math.max(...samples.map(s => s.dt))].map(dt => dt * 1000)}))
} else {
  const rows = await lines(nativePath)
  assert.equal(rows[0].sampledTime, true, 'Expected an Unreal replay with the observed deltas')
  assert.deepEqual(rows[0].tape, tape, 'Unreal ran a different tape')
  const native = rows.filter(row => row.type === 'frame' && Number.isInteger(row.input.engineFrame))
  assert.equal(native.length, frames.length)
  const lastIdle = rows[boot]
  assert(lastIdle?.type === 'frame' && lastIdle.tick === boot - 1)
  const origin = lastIdle.actor
  const [spawnX,spawnY,spawnZ] = engine[0].extra.spawn
  const expected = new Map(native.map(row => {
    const capture = byFrame.get(row.input.engineFrame)
    assert(Math.abs(row.dt - observed.get(row.input.engineFrame).dt) < .000001, 'Native replay did not use the frame delta')
    return [row.input.engineFrame, {t: capture.t, x: (row.actor[1]-origin[1])*.01, y: (row.actor[2]-origin[2])*.01,
      z: (row.actor[0]-origin[0])*.01,
      vx: row.velocity[1]*.01, vz: row.velocity[0]*.01, yaw: 2*Math.atan2(row.actor[5],row.actor[6])*degrees, row}]
  }))
  const physical = frames.map(row => ({t: row.t, x: row.pos[0]-spawnX, z: row.pos[2]-spawnZ,
    y: row.pos[1]-spawnY,vx: row.vel[0], vz: row.vel[2], yaw: row.yaw_avatar}))
  const capsuleByFrame = new Map(frames.map((row, i) => [row.extra.engine_frame, physical[i]]))
  const jumpRequested=samples.some(row=>row.jump)
  let airCapsule
  if(jumpRequested){
    const errors=[...expected].map(([frame,native])=>{
      const actual=capsuleByFrame.get(frame)
      const vertical=actual.y-native.y
      return {frame,t:native.t,vertical,error:Math.hypot(actual.x-native.x,vertical,actual.z-native.z)}
    })
    const worst=errors.reduce((a,b)=>a.error>=b.error?a:b)
    const rms=Math.sqrt(errors.reduce((sum,row)=>sum+row.error**2,0)/errors.length)
    airCapsule={samples:errors.length,worst,rms,
      verticalMax:Math.max(...errors.map(row=>Math.abs(row.vertical))),
      nativeAirborne:native.filter(row=>row.grounded===false).length,
      bevyAirborne:frames.filter(row=>row.grounded===false).length}
  }
  const worker = await json(sidecar('worker'))
  const workerByTick = new Map(worker.filter(row => expected.has(row[16])).map(row => [row[1], row]))
  const solverByFrame = new Map([...workerByTick.values()].map(row=>[row[16],row]))
  const updateFrames = packets.map(packet=>packet.samples.at(-1)?.[0]).filter(frame=>expected.has(frame))
  const solver = [], paired = [], clipTimes = []
  for (const row of workerByTick.values()) {
    const ref = expected.get(row[16])
    solver.push({t: ref.t, x: row[10], z: row[11], vx: row[12], vz: row[13], yaw: row[9]*degrees})
    paired.push(capsuleByFrame.get(row[16]))
    const stack = ref.row.blendStackSources.find(source => source.role === 'main')?.nodes
      .find(node => node.kind === 'AnimNode_BlendStack')?.players[0]
    if (stack) clipTimes.push({t:ref.t, frame:row[16], native:stack.asset.split('.').at(-1), sdk:row[14],
      nativePhase:stack.phaseSec, sdkPhase:row[8], nativeLoop:stack.loop, nativeDuration:stack.durationSec})
  }
  const right = await json(sidecar('right-rig'))
  const seen = new Map()
  const toeNames = ['ball_l','ball_r']
  for (const packet of right) {
    const row = workerByTick.get(packet.tick)
    if (!row) continue
    const ref = expected.get(row[16])
    const sample=seen.get(row[16])??{ref,total:packet.total,offsets:new Map(),actual:{t:ref.t},native:{t:ref.t,vx:ref.vx,vz:ref.vz,
      floor:(ref.row.actor[2]-ref.row.capsuleHalfHeight)*.01}}
    assert.equal(sample.total,packet.total,'Inconsistent right-rig joint inventory')
    for (const [bone,x,y,z] of packet.joints) {
      sample.offsets.set(bone,{x,y,z})
      if(toeNames.includes(bone)){
        sample.native[bone]=nativeToe(ref.row,bone,origin)
        sample.actual[bone]={x:row[10]+x,y,z:row[11]+z}
      }
    }
    seen.set(row[16],sample)
  }
  const fullSamples=[...seen.values()].filter(sample=>sample.total===93 && sample.offsets.size===sample.total &&
    toeNames.every(name=>sample.native[name])).sort((a,b)=>a.ref.t-b.ref.t)
  const completeByFrame=new Map(fullSamples.map(sample=>[sample.ref.row.input.engineFrame,sample]))
  const toeErrors=fullSamples.flatMap(({ref,native,actual})=>toeNames.map(bone=>{
    const a=actual[bone],b=native[bone]
    return {t:ref.t,frame:ref.row.input.engineFrame,bone,nativeToe:b,sdkToe:a,
      error:Math.hypot(b.x-a.x,b.z-a.z),heightError:Math.abs(b.y-a.y)}
  }))
  const toes = toeErrors.sort((a,b) => b.error-a.error).slice(0,8)
  // Both takes use a level floor at zero, including the native Mover's
  // mesh-height adjustment above its collision surface.
  const worldToes=toeErrors.map(({error,heightError,...point})=>({...point,error:Math.hypot(error,heightError),heightError}))
    .sort((a,b)=>b.error-a.error).slice(0,8)
  const different = clipTimes.filter(row => row.native !== row.sdk)
  const matchedPhase=clipTimes.filter(row=>row.native===row.sdk&&!row.native.includes('Idle')).map(row=>{
    const difference=Math.abs(row.nativePhase-row.sdkPhase)
    return {...row,error:row.nativeLoop?Math.min(difference,Math.abs(row.nativeDuration-difference)):difference}
  }).sort((a,b)=>b.error-a.error)
  const support=steadySupport(expected,fullSamples,toeNames,origin)
  const release=releaseEdges(native,completeByFrame,toeNames,origin)
  const shapeErrors=[], rigRootErrors=[]
  for(const {ref,offsets} of fullSamples){
    const nativeRoot=ref.row.joints.root, sdkRoot=offsets.get('root'), frame=ref.row.input.engineFrame
    assert(nativeRoot&&sdkRoot,'Right rig and Unreal must record the root joint')
    const solver=solverByFrame.get(frame)
    const x=solver[10]+sdkRoot.x-(nativeRoot[1]-origin[1])*.01
    const z=solver[11]+sdkRoot.z-(nativeRoot[0]-origin[0])*.01
    const nativeRootHeight=nativeRoot[2]*.01
    rigRootErrors.push({frame,t:ref.t,x,y:sdkRoot.y-nativeRootHeight,z,error:Math.hypot(x,z)})
    for(const [bone,point] of offsets){
      const native=ref.row.joints[bone]
      assert(native,'Right rig joint is missing in Unreal: '+bone)
      const dx=point.x-sdkRoot.x-(native[1]-nativeRoot[1])*.01
      const dy=point.y-sdkRoot.y-(native[2]-nativeRoot[2])*.01
      const dz=point.z-sdkRoot.z-(native[0]-nativeRoot[0])*.01
      shapeErrors.push({bone,frame,t:ref.t,x:dx,y:dy,z:dz,error:Math.hypot(dx,dy,dz)})
    }
  }
  const rigRoot={worst:rigRootErrors.sort((a,b)=>b.error-a.error).slice(0,8),
    heightMax:Math.max(...rigRootErrors.map(row=>Math.abs(row.y)),0)}
  const rootRelativePose={frames:fullSamples.length,joints:shapeErrors.length,
    worst:shapeErrors.sort((a,b)=>b.error-a.error).slice(0,8)}
  const nativeToCapsule=measureGround([...expected.values()],physical)
  const nativeToSolver=measureGround([...expected.values()],solver)
  const solverToCapsule=measureGround(solver,paired)
  const updates=observedUpdates(updateFrames,solverByFrame,completeByFrame,frames)
  const capsuleCoverage=nativeToCapsule.samples===frames.length
  const solverCoverage=updates.solver===updates.expected && !updates.missingSolver.length && nativeToSolver.span>=.97
  const movementCoverage=capsuleCoverage && solverCoverage
  const rigCoverage=updates.rightRig===updates.expected && !updates.missingRig.length && solverCoverage
  const phase=rigCoverage && clipTimes.length===updates.expected && different.length===0 &&
    Boolean(matchedPhase[0]?.error<=1/60+1e-6)
  const thresholdChecks=Object.fromEntries(tiers.map(cm=>{
    const limit=cm*.01
    const capsule=capsuleCoverage && nativeToCapsule.positionMax<=limit
    const solver=solverCoverage && nativeToSolver.positionMax<=limit
    return [cm,{capsule,solver,movement:capsule && solver,
      ...(airCapsule?{airCapsule:capsuleCoverage && airCapsule.nativeAirborne>0 &&
        airCapsule.bevyAirborne>0 && airCapsule.worst.error<=limit}:{}),
      actuation:solverCoverage && solverToCapsule.positionMax<=limit,
      support:rigCoverage && support.observedWindows>=support.nativeWindows*.8 &&
        Boolean(support.worst?.error<=limit),
      release:rigCoverage && release.candidates>0 && release.displayed.observed>=release.candidates*.8 &&
        Boolean(release.displayed.worst?.error<=limit),
      pose:rigCoverage && phase && Boolean(worldToes[0]?.error<=limit && rootRelativePose.worst[0]?.error<=limit)}]
  }))
  const checks=thresholdChecks[target]
  const result = {scenario: tape.name, inputFrames: samples.length, sdkSnapshots: solver.length,
    nativeToCapsule,nativeToSolver,solverToCapsule,airCapsule,frozenPrefix,targetCm:target,checks,thresholdChecks,
    coverage:{movement:movementCoverage,capsule:capsuleCoverage,solver:solverCoverage,rightRig:rigCoverage,phase,updates},warmup:warmupInfo,
    clipMatches: [clipTimes.length-different.length,clipTimes.length], firstClipDifferences: different.slice(0,8),
    worstNonIdlePhase:matchedPhase[0],toeSamples:toeErrors.length,toes,worldToes,rigRoot,rootRelativePose,
    supportWindows:support.observedWindows,nativeSupportWindows:support.nativeWindows,worstSupport:support.worst,release,
    actuationTiming:actuationTiming(frames,expected,capsuleByFrame,worker)}
  await writeFile(outputPath, JSON.stringify(result, null, 2) + '\n')
  console.log(JSON.stringify(result))
  if(verify&&!Object.values(checks).every(Boolean))process.exitCode=1
}
