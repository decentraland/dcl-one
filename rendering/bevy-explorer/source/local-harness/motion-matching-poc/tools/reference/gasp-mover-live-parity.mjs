import assert from 'node:assert/strict'
import {mkdir,readFile,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {createGaspMoverLive} from '../../references/gasp-mover/live.ts'
import {gaspSpawnMeshHeightCm} from '../../references/gasp-mover/foot-placement.ts'
import {groundFootSupport} from './ground-foot-support.mjs'

const [folder,...args]=process.argv.slice(2)
const paths=args.filter(arg=>!arg.startsWith('--'))
const bootFrames=Number(args.find(arg=>arg.startsWith('--boot-frames='))?.slice(14)??1)
const dump=args.find(arg=>arg.startsWith('--dump-frames='))?.slice(14)
const verifyFacing=args.includes('--verify-facing')
assert(folder&&paths.length,'Pass the prepared live asset directory and independent native GASP traces')
assert(Number.isInteger(bootFrames)&&bootFrames>0,'Expected positive native boot frame count')
const read=path=>readFile(join(folder,path))
const meta=JSON.parse(await read('manifest.json'))
const toFloat=bytes=>new Float32Array(bytes.buffer,bytes.byteOffset,bytes.byteLength/4)
const [clips,roots,banks]=await Promise.all([
  read('clips.bin'),read('root-tracks.bin'),Promise.all(meta.banks.map(async (index,i)=>({
    index,data:toFloat(await read('bank-'+i+'.f32')),
    pca:index.pca?toFloat(await read('bank-'+i+'.pca.f32')):undefined,
  }))),
])
const toes=['ball_l','ball_r']
const joints=new Set(['root','pelvis','spine_05','neck_02','head',...toes,'hand_l','hand_r'])
const degrees=180/Math.PI
const tiltError=(a,b)=>Math.acos(Math.max(-1,Math.min(1,
  (a[0]*b[0]+a[1]*b[1]+a[2]*b[2])/(Math.hypot(...a)*Math.hypot(...b)))))*degrees
let fail=false, facingFailed=false
if(dump)await mkdir(dump,{recursive:true})
for(const path of paths){
  const [header,...frames]=(await readFile(path,'utf8')).trim().split(/\r?\n/).map(JSON.parse)
  const complete=frames.pop()
  assert.equal(header.movement,'Mover')
  assert.equal(complete.frames,frames.length)
  const first=frames[0],origin=first.actor
  const floorHeight=first.meshWorld[2]-(meta.footPlacement?gaspSpawnMeshHeightCm:0)
  // The literal diagnostic tapes reuse the non-movement key channel. Confirm
  // its stock Enhanced Input action before interpreting it as facing input.
  const sampledStrafe=frames.some(({input})=>typeof input.strafe==='boolean')
  const sampledAim=frames.some(({input})=>typeof input.aim==='boolean')
  const alternateKey=header.tape.keys.jump
  const literalStrafe=!sampledStrafe&&!sampledAim&&alternateKey==='MiddleMouseButton'
  const literalAim=!sampledStrafe&&!sampledAim&&alternateKey==='RightMouseButton'
  const facingBindings=[]
  if(sampledStrafe||literalStrafe)facingBindings.push(['MiddleMouseButton','IA_Strafe'])
  if(sampledAim||literalAim)facingBindings.push(['RightMouseButton','IA_Aim'])
  for(const [button,name] of facingBindings)assert(header.mappings.some(({key,action})=>key===button&&action===`/Game/Input/${name}.${name}`),
    'Facing tape key is missing the expected native Enhanced Input action')
  if(verifyFacing)assert(facingBindings.length,'Use a stock strafe or aim tape with its captured mouse binding')
  if(verifyFacing)assert(meta.aimOffset,'Include the authored Aim Offset bank for a full-body facing comparison')
  let priorAlternate=false, strafe=false, rotationFrames=0, moverYawMaxDegrees=0
  const walkControl=header.tape.keys.walkToggle?'requested-gait':'physical-key'
  const live=createGaspMoverLive(meta,clips,roots,banks,()=>.5,walkControl)
  const hip=live.joints.findIndex(joint=>joint.name==='pelvis')*3+7
  const chest=live.joints.findIndex(joint=>joint.name==='spine_05')*3+7
  // Recorded warmup is part of the tape. Its one unpublished stock frame
  // ticks Network Prediction before the observed animation starts.
  const clockBootFrames=header.tape.warmup?.nativeBootFrames??0
  live.reset(2*Math.atan2(origin[5],origin[6]),first.cameraYawDegrees/degrees,
    {animationBootFrames:bootFrames-1,clockBootFrames})
  let motorMax=0,matches=0,chances=0,frameCount=0,phaseMax=0,nonIdlePhaseMax=0,firstSelectionMismatch,failed
  let trunkMax=0,trunkAt=0
  const metrics = new Map()
  const decisions = []
  const expectedFloor=[],observedFloor=[]
  let priorToes, worstToeVelocity
  const diagnostics=[]
  for(const row of frames){
    const {forward,right,walk,sprint,cameraYawDegrees}=row.input
    try {
      const alternate=Boolean(row.input.jump)
      if(sampledStrafe)strafe=Boolean(row.input.strafe)
      else if(literalStrafe&&alternate&&!priorAlternate)strafe=!strafe
      priorAlternate=alternate
      const aim=sampledAim?Boolean(row.input.aim):literalAim&&alternate
      const rotationMode=aim?'aim':strafe?'strafe':'movement'
      if(rotationMode!=='movement')rotationFrames++
      const {selection,state}=live.step({forward,right,walk,sprint,cameraYaw:cameraYawDegrees/degrees,rotationMode,
        jump:(sampledStrafe||sampledAim)&&alternate},row.dt)
      if(selection)decisions.push({tick:row.tick,state,path:selection.path,phase:selection.phaseSeconds})
    }catch(error){
      failed={tick:row.tick,message:error.message}
      break
    }
    frameCount++
    motorMax=Math.max(motorMax,Math.hypot(live.state[0]-(row.actor[1]-origin[1])/100,
      live.state[1]-(row.actor[0]-origin[0])/100))
    const yawDelta=live.state[2]-2*Math.atan2(row.actor[5],row.actor[6])
    moverYawMaxDegrees=Math.max(moverYawMaxDegrees,Math.abs(Math.atan2(Math.sin(yawDelta),Math.cos(yawDelta))*degrees))
    const native=row.blendStackSources?.find(s=>s.role==='main')?.nodes.find(n=>n.kind==='AnimNode_BlendStack')?.players[0]
    if(native){
      chances++
      const match=native.asset.split('.').at(-1)===live.clip
      if(match){
        matches++
        const phaseDelta=Math.abs(native.phaseSec-live.phase)
        const phaseError=native.loop ? Math.min(phaseDelta,Math.abs(native.durationSec-phaseDelta)) : phaseDelta
        phaseMax=Math.max(phaseMax,phaseError)
        if(!live.clip.includes('Idle'))nonIdlePhaseMax=Math.max(nonIdlePhaseMax,phaseError)
      }else firstSelectionMismatch??={tick:row.tick,native:native.asset.split('.').at(-1),live:live.clip}
    }
    const activeFrame=!header.tape.warmup||Number.isInteger(row.input.engineFrame)
    const expected={t:row.time,vx:row.velocity[1]/100,vz:row.velocity[0]/100,floor:floorHeight/100}
    const observed={t:row.time,vx:live.state[3],vz:live.state[4],floor:floorHeight/100}
    const nativeHip=row.joints.pelvis,nativeChest=row.joints.spine_05
    const nativeRoot=row.joints.root
    const trunk=tiltError([nativeChest[1]-nativeHip[1],nativeChest[2]-nativeHip[2],nativeChest[0]-nativeHip[0]],
      [live.state[chest]-live.state[hip],live.state[chest+1]-live.state[hip+1],live.state[chest+2]-live.state[hip+2]])
    if(trunk>trunkMax){trunkMax=trunk;trunkAt=row.tick}
    for (const [i,{name}] of live.joints.entries()) {
      const native=row.joints[name],p=7+i*3
      assert(native,'Missing native joint '+name)
      const dx=native[1]-origin[1]-100*live.state[p],dz=native[0]-origin[0]-100*live.state[p+2]
      const dy=native[2]-floorHeight-100*live.state[p+1]
      const error=Math.hypot(dx,dy,dz)
      const joint=i*4, o=live.orientations
      const rotationDot=native[4]*o[joint]+native[5]*o[joint+1]+native[3]*o[joint+2]+native[6]*o[joint+3]
      const rotationError=2*Math.acos(Math.min(1,Math.abs(rotationDot)))*degrees
      const sum=metrics.get(name)??{name,max:0,squared:0,floorMax:0,verticalMax:0,rotationMaxDeg:0,activeMax:0,activeRootRelativeMax:0}
      sum.max=Math.max(sum.max,error)
      sum.squared+=error**2
      sum.floorMax=Math.max(sum.floorMax,Math.hypot(dx,dz))
      sum.verticalMax=Math.max(sum.verticalMax,Math.abs(dy))
      sum.rotationMaxDeg=Math.max(sum.rotationMaxDeg,rotationError)
      if(activeFrame){
        const relative=Math.hypot(dx+origin[1]-nativeRoot[1]+100*live.state[7],
          dy+floorHeight-nativeRoot[2]+100*live.state[8],dz+origin[0]-nativeRoot[0]+100*live.state[9])
        sum.activeMax=Math.max(sum.activeMax,error)
        sum.activeRootRelativeMax=Math.max(sum.activeRootRelativeMax,relative)
      }
      metrics.set(name,sum)
      if(toes.includes(name)){
        expected[name]={x:(native[1]-origin[1])/100,y:native[2]/100,z:(native[0]-origin[0])/100}
        observed[name]={x:live.state[p],y:floorHeight/100+live.state[p+1],z:live.state[p+2]}
        if(activeFrame&&priorToes){
          const difference=['x','y','z'].map(axis=>(observed[name][axis]-priorToes.observed[name][axis])-
            (expected[name][axis]-priorToes.expected[name][axis]))
          const error=Math.hypot(...difference)/row.dt
          if(!worstToeVelocity||error>worstToeVelocity.error)worstToeVelocity={name,tick:row.tick,error}
        }
      }
    }
    priorToes=activeFrame?{expected,observed}:undefined
    expectedFloor.push(expected)
    observedFloor.push(observed)
    if(dump)diagnostics.push({tick:row.tick,time:row.time,actor:[live.state[0],live.state[1],live.state[2]],
      clip:live.clip,phase:live.phase,nativePhase:native?.phaseSec,
      layers:live.layers.map(item=>({asset:item.asset,phase:item.phase,elapsed:item.elapsed,rate:item.rate})),
      phaseCurve:live.sampleCurve('Phase'),footSignals:live.footSignals,
      toes:Object.fromEntries(toes.map(toe=>[toe,observed[toe]]))})
  }
  if(dump)await writeFile(join(dump,header.tape.name+'.json'),JSON.stringify(diagnostics))
  const bones=[...metrics.values()].map(({squared,...item})=>({...item,rms:Math.sqrt(squared/frameCount)}))
  const support=expectedFloor.length>10?groundFootSupport(expectedFloor,observedFloor,toes):undefined
  const matchesPlayback=!failed&&frameCount===frames.length&&matches===chances&&chances>0&&phaseMax<=1/60&&motorMax<.001
  const pass=matchesPlayback&&trunkMax<=5&&bones.filter(bone=>joints.has(bone.name)).every(bone=>bone.max<=3.5)&&
    support?.worst?.error<=.035
  const maxJointErrorCm=bones.reduce((max,bone)=>Math.max(max,bone.max),0)
  const maxActiveJointErrorCm=bones.reduce((max,bone)=>Math.max(max,bone.activeMax),0)
  const facingPass=Boolean(facingBindings.length&&rotationFrames&&matchesPlayback&&phaseMax<=.001&&moverYawMaxDegrees<=.25&&
    maxJointErrorCm<=1&&support?.worst?.error<=.035)
  fail||=!pass
  facingFailed||=!facingPass
  console.log(JSON.stringify({scenario:header.tape.name,walkControl,bootFrames,frameCount,motorMaxM:motorMax,clipMatches:[matches,chances],
    phaseMaxSeconds:phaseMax,nonIdlePhaseMaxSeconds:nonIdlePhaseMax,firstSelectionMismatch,
    trunkTilt:{maxDegrees:trunkMax,tick:trunkAt},
    boneErrorsCm:bones.filter(bone=>joints.has(bone.name)),allBones:bones,
    supportWindows:support?.intervals.length,worstSupport:support?.worst,worstToeVelocity,decisions,failed,pass,
    ...(facingBindings.length&&{facing:{action:facingBindings.map(([,action])=>action).join('+'),frames:rotationFrames,
      moverYawMaxDegrees,maxJointErrorCm,maxActiveJointErrorCm,pass:facingPass}})}))
}
if(fail&&args.includes('--verify')||facingFailed&&verifyFacing)process.exitCode=1
